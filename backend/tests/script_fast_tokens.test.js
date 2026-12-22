const test = require('node:test');
const assert = require('node:assert/strict');
const { alignSubtitleSpeech } = require('../services/pipeline/subtitleSpeechTiming');
const { restoreScriptCorrections, applyFastVoiceEvidence } = require('../services/pipeline/fastScriptVoice');

function span(text, startSec) {
  return { startSec, endSec: startSec + text.length * 0.15,
    tokenTimes: [...text].map((ch, i) => [ch, startSec + i * 0.15]) };
}

test('Chinese timestamps split shared speech at actual token boundaries in later chunks', () => {
  const cues = ['不要走', '等等我', '你回来'].map((chineseText, i) =>
    ({ chineseText, startSec: 7100 + i * 0.5, endSec: 7100.5 + i * 0.5 }));
  const out = alignSubtitleSpeech(cues, [span('不要走等等我你回来', 7100.1)]);
  assert.deepEqual(out.map(c => [c.startSec, c.endSec]), [[7100.1,7100.55],[7100.55,7101],[7101,7101.45]]);
  assert.ok(out.every(c => c.timingSource === 'asr' && !c.uncertainTiming));
});

test('An isolated OCR mismatch with strong context keeps the original and manual corrections', () => {
  const prev = { startSec: 2, endSec: 4, chineseText: '指不定现在戀着坏怎么骂我呢', manualTextOverridden: true,
    khmerText: 'កែដោយដៃ', voiceOverride: 'custom', voiceGender: 'male' };
  const [cue] = alignSubtitleSpeech([{ startSec: 2, endSec: 4, chineseText: prev.chineseText }],
    [span('指不定现在憋着坏怎么骂我呢', 2)]);
  assert.equal(cue.chineseText, '指不定现在憋着坏怎么骂我呢');
  assert.equal(cue.ocrOriginalText, prev.chineseText);
  const [saved] = restoreScriptCorrections([cue], [prev]);
  assert.equal(saved.khmerText, prev.khmerText);
  assert.equal(applyFastVoiceEvidence(saved).voiceId, 'custom');
});

test('Uncertain ASR never inserts content, rewrites short names, or chooses a repeated phrase', () => {
  const [cue] = alignSubtitleSpeech([{ chineseText: '等等我', startSec: 0, endSec: 0.85 },
    { chineseText: '小明', startSec: 0.85, endSec: 1.2 }], [span('等等我等等我小名', 0)]);
  assert.equal(cue.uncertainTiming, true);
  for (const text of ['小明', '明天不会有大雨', '一二三四五六七八九']) {
    const [result] = alignSubtitleSpeech([{ chineseText: text, startSec: 0, endSec: 2 }], [span('小名明天会有雨', 0)]);
    assert.equal(result.chineseText, text);
  }
});

const { contextualizePitch } = require('../services/pipeline/fastScriptVoice');

test('Loud overlapping pitch range stays provisional, ordinary pitch and manual choices stay intact', () => {
  const ordinary = { acousticGender: 'female', pitchHz: 206, levelDb: -22, acousticConfidence: 0.81 };
  const cues = Array.from({ length: 6 }, () => ({ ...ordinary }));
  cues[2].levelDb = -13;
  Object.assign(cues[3], { levelDb: -13, genderSource: 'manual', voiceGender: 'male', voiceId: 'chosen' });
  contextualizePitch(cues);
  assert.equal(applyFastVoiceEvidence(cues[0]).voiceGender, 'female');
  assert.equal(applyFastVoiceEvidence(cues[2]).speakerReviewNeeded, true);
  assert.equal(cues[2].acousticGender, 'unknown');
  assert.equal(applyFastVoiceEvidence(cues[3]).voiceId, 'chosen');
});

test('A high register continuation cannot cross an ASR turn or a manual lock', () => {
  const cues = Array.from({ length: 5 }, (_, i) => ({
    startSec: i, endSec: i + 1, asrSpanStart: i < 2 ? 0 : 2, timingSource: 'asr',
    pitchHz: 260, pitchP25: 205, voicedRatio: 0.8, pitchIqr: 92, bgmSuspected: true,
    acousticGender: 'unknown', voiceGender: 'male',
  }));
  Object.assign(cues[0], { acousticGender: 'female', acousticConfidence: 0.8, bgmSuspected: false });
  Object.assign(cues[3], { userOverridden: true, voiceId: 'locked' });
  contextualizePitch(cues);
  assert.equal(applyFastVoiceEvidence(cues[1]).voiceGender, 'female');
  assert.equal(applyFastVoiceEvidence(cues[1]).speakerReviewNeeded, true);
  assert.equal(applyFastVoiceEvidence(cues[2]).voiceGender, 'male');
  assert.equal(applyFastVoiceEvidence(cues[3]).voiceId, 'locked');
  assert.equal(applyFastVoiceEvidence(cues[4]).voiceGender, 'male');
});

test('Script Fast preserves corrected source, manual translation and pitch context through finalization', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const episodeService = require('../services/episodeService');
  const { finalizeStages6To10AndPersist } = require('../services/pipeline/pipelineTailRunner');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fast-tokens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const raw = ['指不定现在戀着坏怎么骂我呢', '你回来', '快走吧'].map((chineseText, i) =>
    ({ sourceCueId: 'id-' + i, startSec: i * 2, endSec: i * 2 + (i ? 0.55 : 2), chineseText }));
  const cues = alignSubtitleSpeech(raw, raw.map(c => span(c.chineseText.replace('戀', '憋'), c.startSec)));
  Object.assign(cues[1], { pitchContext: 'high_continuation', acousticGender: 'unknown' });
  Object.assign(cues[2], { pitchContext: 'raised_voice', pitchHz: 208, acousticGender: 'unknown', acousticAmbiguous: true });
  let saved;
  t.mock.method(episodeService, 'persistEpisodeScriptData', async data => {
    saved = data.scriptData.segments;
    return { savedCount: saved.length, episodeId: data.episodeId };
  });
  await finalizeStages6To10AndPersist({
    mode: 'fast_ocr', seriesId: 'fixture', episodeId: 'ep_1', durationSec: 6,
    ingestResult: { episodeDir: dir, videoPath: path.join(dir, 'fake.mp4'), seriesId: 'fixture', episodeId: 'ep_1' },
    existingSegmentsOverride: [{ ...raw[0], manualTextOverridden: true, khmerText: 'ខ្ញុំកែដោយដៃ។',
      voiceOverride: 'km-KH-PisethNeural', voiceGender: 'male' }],
    reconciledSegments: cues, translationProvider: 'gemini', modelName: 'gemini-3.5-flash-lite',
    aiClient: { models: { generateContent: async () => ({ text: JSON.stringify({
      segments: raw.map((s, i) => ({ index: i + 1, segmentId: i + 1, sourceCueId: s.sourceCueId,
        speaker: 'តួអង្គ', gender: 'male', khmerText: ['ខ្ញុំដឹងហើយ។', 'ត្រឡប់មកវិញ។', 'ឆាប់ទៅ។'][i] })),
    }) }) } }, report() {}, checkAbort() {},
  });
  assert.equal(saved[0].chineseText, cues[0].chineseText);
  assert.equal(saved[0].ocrOriginalText, raw[0].chineseText);
  assert.equal(saved[0].voiceId, 'km-KH-PisethNeural');
  assert.equal(saved[0].khmerText, 'ខ្ញុំកែដោយដៃ។');
  assert.equal(saved[1].voiceId, 'km-KH-SreymomNeural');
  assert.equal(saved[1].speakerReviewNeeded, true);
  assert.equal(saved[2].speakerReviewNeeded, true);
  assert.ok(saved.every(c => c.timingSource === 'asr' && !c.uncertainTiming));
});

test('Raised lower register needs a baseline and remains a reviewable suggestion', () => {
  const cues = Array.from({ length: 16 }, (_, i) => ({
    startSec: i, endSec: i + 1, levelDb: -21, pitchHz: 270, pitchP75: 285, voicedRatio: 0.8,
    acousticGender: 'female', voiceGender: 'female', acousticConfidence: 0.83,
  }));
  const raised = { levelDb: -14, pitchHz: 205, pitchP75: 220, asrSpanStart: 5 };
  Object.assign(cues[5], raised);
  Object.assign(cues[6], raised, { acousticGender: 'unknown', pitchIqr: 100, bgmSuspected: true });
  Object.assign(cues[8], raised, { visualGender: 'female' });
  Object.assign(cues[9], raised, { voiceAssignmentSource: 'series_glossary', voiceId: 'fixed' });
  contextualizePitch(cues);
  for (const i of [5, 6]) {
    const suggestion = applyFastVoiceEvidence(cues[i]);
    assert.equal(suggestion.voiceGender, 'male');
    assert.equal(suggestion.speakerReviewNeeded, true);
  }
  assert.equal(applyFastVoiceEvidence(cues[8]).voiceGender, 'female');
  assert.equal(applyFastVoiceEvidence(cues[9]).voiceId, 'fixed');
});

test('Reverting a corrected OCR glyph keeps the manual edit and refuses ambiguous duplicates', () => {
  const old = { startSec: 3, chineseText: '正确文字', ocrOriginalText: '正確文字', voiceOverride: 'chosen' };
  const raw = { startSec: 3, chineseText: old.ocrOriginalText };
  assert.equal(restoreScriptCorrections([raw], [old])[0].voiceId, 'chosen');
  const duplicate = { ...old, voiceOverride: 'other' };
  assert.equal(restoreScriptCorrections([raw], [old, duplicate])[0].voiceId, undefined);
});

test('Two hours of synthetic timestamps stay ordered and use absolute time', () => {
  const cues = [], audio = [];
  for (let startSec = 0; startSec < 7200; startSec += 3) {
    cues.push({ startSec, endSec: startSec + 0.6, chineseText: '不要走' },
      { startSec: startSec + 0.6, endSec: startSec + 1.1, chineseText: '等等我' });
    audio.push(span('不要走等等我', startSec + 0.1));
  }
  const out = alignSubtitleSpeech(cues, audio);
  assert.equal(out.length, 4800);
  assert.equal(out.at(-1).endSec, 7198);
  assert.ok(out.every((c, i) => !c.uncertainTiming && (!i || c.startSec >= out[i - 1].endSec)));
});
