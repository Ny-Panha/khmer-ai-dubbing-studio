const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { finalizeStages6To10AndPersist } = require('../services/pipeline/pipelineTailRunner');
const { applyFastVoiceEvidence, restoreScriptCorrections } = require('../services/pipeline/fastScriptVoice');
const { alignSubtitleSpeech } = require('../services/pipeline/subtitleSpeechTiming');
const { deduplicateFastOcrCues } = require('../services/pipeline/stages/stage3VisionBatchRunner');
const episodeService = require('../services/episodeService');

test('Script Fast through translation, validation and registry preserves manual corrections and flags weak evidence', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const raw = ['你好吗', '跟我走', '再见', '马上回来'].map((originalChineseText, i) => ({
    originalChineseText, sourceCueId: 'cue-' + i, startSec: i * 3, endSec: i * 3 + 2,
    acousticGender: i === 2 ? 'male' : 'female', acousticConfidence: i === 2 ? 0.3 : 0.94,
  }));
  const cues = alignSubtitleSpeech(deduplicateFastOcrCues(raw), raw.map(c => ({
    startSec: c.startSec + 0.1, endSec: c.endSec - 0.2, spokenChineseText: '额外的字',
  })));
  const manual = { ...raw[1], manualCharacterOverridden: true, voiceGender: 'male',
    voiceId: 'km-KH-PisethNeural', manualTextOverridden: true, khmerText: 'តាមខ្ញុំមក។' };
  let saved;
  t.mock.method(episodeService, 'persistEpisodeScriptData', async data => {
    saved = data.scriptData.segments;
    return { savedCount: saved.length, episodeId: data.episodeId };
  });
  const result = await finalizeStages6To10AndPersist({
    mode: 'fast_ocr', seriesId: 'test_voice', episodeId: 'ep_1', durationSec: 12,
    ingestResult: { episodeDir: dir, videoPath: path.join(dir, 'test.mp4'), seriesId: 'test_voice', episodeId: 'ep_1' },
    existingSegmentsOverride: [manual], reconciledSegments: cues,
    translationProvider: 'gemini', modelName: 'gemini-3.5-flash-lite',
    aiClient: { models: { generateContent: async () => ({ text: JSON.stringify({
      segments: raw.map((s, i) => ({ index: i + 1, segmentId: i + 1, sourceCueId: s.sourceCueId,
        speaker: 'តួអង្គ', gender: 'male', khmerText: ['សុខសប្បាយទេ', 'ឃ្លាថ្មី', 'លាហើយ', 'ឆាប់មកវិញ'][i] })),
    }) }) } },
    report() {}, checkAbort() {},
  });
  assert.equal(result.segments.length, 4);
  assert.equal(saved[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(saved[0].endSec, 1.8);
  assert.equal(saved[1].voiceId, 'km-KH-PisethNeural');
  assert.equal(saved[1].khmerText, manual.khmerText);
  assert.equal(saved[1].manualCharacterOverridden, true);
  assert.equal(saved[2].speakerReviewNeeded, true);
  assert.equal(saved[3].voiceAssignmentSource, 'pitch_scan');
});

test('conflict, background noise and manual lock never silently switch the voice', () => {
  const cue = { voiceId: 'km-KH-PisethNeural', acousticGender: 'female', acousticConfidence: 0.95 };
  for (const evidence of [{ visualGender: 'male' }, { bgmSuspected: true }, { hasMultipleSpeakers: true }]) {
    const result = applyFastVoiceEvidence({ ...cue, ...evidence });
    assert.equal(result.voiceId, cue.voiceId);
    assert.equal(result.speakerReviewNeeded, true);
  }
  const locked = { ...cue, genderSource: 'manual', chineseText: '你好', startSec: 10 };
  assert.deepEqual(applyFastVoiceEvidence(locked), locked);
  assert.equal(restoreScriptCorrections([{ chineseText: '你好', startSec: 80 }], [locked])[0].voiceId, undefined);
});
test('Script Fast skips pitch and speaker progress without changing aligned cues', async () => {
  const { enrichAndIdentifySpeakers } = require('../services/pipeline/pipelineTailRunner');
  const cues = [{ startSec: 1, endSec: 2, voiceGender: 'female', genderSource: 'manual' }];
  const logs = [];
  const result = await enrichAndIdentifySpeakers({
    cues, videoPath: 'unused.mp4', effectiveMode: 'fast_ocr', onSpeakerLog: msg => logs.push(msg),
  });
  assert.equal(result.cues, cues);
  assert.equal(result.f0DurationMs, 0);
  assert.equal(result.speakerIdentificationCalls, 0);
  assert.deepEqual(logs, []);
});
