const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldSkipNonSpeechTts, getNonSpeechLabel, scanEpisodeBrokenSegments, validateKhmerTranslationQuality } = require('../utils/translationQuality');
const { generateBatchSegmentsAudio, generateSingleSegmentAudio } = require('../services/ttsService');

test('standalone non-speech skips; real dialogue and mixed cues remain eligible', () => {
  for (const source of ['咳咳咳', '咳，咳！', '【咳嗽声】', '阿嚏', '呼吸声', '哈哈哈']) {
    assert.equal(shouldSkipNonSpeechTts({ originalChineseText: source }), true, source);
    assert.equal(validateKhmerTranslationQuality(getNonSpeechLabel(source), source).valid, true);
  }
  for (const source of ['你怎么咳嗽了', '咳咳，你没事吧', '嗯', '啊', '我很好']) {
    assert.equal(shouldSkipNonSpeechTts({ originalChineseText: source }), false, source);
  }
  assert.equal(shouldSkipNonSpeechTts({ originalChineseText: '咳咳', manualTextOverridden: true }), false);
});

test('intentional sound-only cue is neither text-broken nor voice-broken', () => {
  const cue = { id: 1, sourceCueId: 'c1', originalChineseText: '咳咳', khmer: '', startSec: 1, endSec: 2 };
  assert.equal(scanEpisodeBrokenSegments({ scriptData: { segments: [cue] } }).totalBrokenCount, 0);
});

test('batch and force single skip before invoking any speech provider', async () => {
  const cue = { id: 1, sourceCueId: 'c1', originalChineseText: '嗯咳咳咳', khmer: 'ខក់! ខក់!', startSec: 1, endSec: 2, audioPath: 'old.mp3', audioUrl: '/old.mp3' };
  const dialogue = { id: 2, sourceCueId: 'c2', originalChineseText: '你好', khmer: 'សួស្តី', startSec: 2, endSec: 3 };
  let calls = 0;
  const result = await generateBatchSegmentsAudio([cue, dialogue], '', { forceRegen: true, generateSingleFn: async s => { calls++; return { ...s, audioUrl: '/new.mp3', ttsStatus: 'ready' }; } });
  assert.equal(calls, 1);
  assert.equal(result.length, 2);
  assert.equal(result[0].id, cue.id);
  assert.equal(result[0].sourceCueId, cue.sourceCueId);
  assert.equal(result[0].startSec, cue.startSec);
  assert.equal(result[0].endSec, cue.endSec);
  assert.equal(result[0].audioPath, null);
  assert.equal(result[0].ttsStatus, 'skipped_non_speech');
  assert.equal(result.telemetry.skippedNonSpeechCount, 1);
  const single = await generateSingleSegmentAudio(cue, '', { forceRegen: true });
  assert.equal(single.skipTTS, true);
  assert.equal(single.audioUrl, null);
});


test('episode readiness rejects stale generated effects and accepts cleaned skipped cues', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js'), 'utf8');
  const start = source.indexOf('export function checkEpisodeHasAudioReady(');
  const end = source.indexOf('export function resolveEpisodeBgmForPreset(', start);
  assert.ok(start >= 0 && end > start);
  const check = vm.runInNewContext(source.slice(start, end).replace('export function', 'function') + '\ncheckEpisodeHasAudioReady;', {
    shouldSkipNonSpeechTts,
    scanEpisodeBrokenSegments,
    getStoredEpisodeSegments: ep => ep.scriptData?.segments || [],
  });
  const cue = { id: 1, originalChineseText: '咳咳', khmer: 'ខក់! ខក់!', ttsStatus: 'ready', audioUrl: '/old.mp3' };
  const episode = { audioGenerated: true, scriptData: { segments: [cue] } };
  assert.equal(check(episode), false);
  episode.scriptData.segments[0] = { ...cue, ttsStatus: 'skipped_non_speech', audioUrl: null, audioOutdated: false };
  assert.equal(check(episode), true);
});


test('expanded Chinese sound classifier: full-cue matching and backend/frontend parity', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const frontSource = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js'), 'utf8');
  const front = vm.runInNewContext(frontSource.replace(/^export /gm, '') + '\n({getNonSpeechLabel, shouldSkipNonSpeechTts, validateKhmerTranslationQuality});');
  const skip = ['咳咳咳','嗯咳咳咳','嗯，咳咳','呃咳咳','啊咳咳','【咳嗽声】','[咳嗽 吸鼻涕]','阿嚏','打噴嚏聲','喘氣聲','呼吸声','哈哈哈','嘿嘿嘿','哭声','抽泣','嗚嗚嗚','叹气声','[嘆氣]','吸鼻涕','打呵欠','呻吟声','[敲门]','门铃声','脚步声','[背景音乐]','玻璃碎裂声','[小明的笑聲]','[咳嗽][吸鼻涕]'];
  const keep = ['嗯','啊','哦','哼','喂','嗯好','哎好','咳咳，我没事','你怎么咳嗽了','我想哭','别笑','哈哈哈你真有趣','[咳嗽]我没事','[旁白]这是我家','[男人]你过来','快深呼吸','叹气','别打喷嚏','我听到门铃声','请敲门'];
  for (const source of skip) {
    const seg = { originalChineseText: source };
    const label = getNonSpeechLabel(source);
    assert.ok(label, source);
    assert.equal(shouldSkipNonSpeechTts(seg), true, source);
    assert.equal(front.shouldSkipNonSpeechTts(seg), true, source);
    assert.equal(front.getNonSpeechLabel(source), label, source);
    assert.equal(validateKhmerTranslationQuality(label, source).valid, true, source);
    assert.equal(front.validateKhmerTranslationQuality(label, source).valid, true, source);
  }
  for (const source of keep) {
    const seg = { originalChineseText: source };
    assert.equal(shouldSkipNonSpeechTts(seg), false, source);
    assert.equal(front.shouldSkipNonSpeechTts(seg), false, source);
  }
});
test('sound-only translation and smart compact review never call Gemini', async () => {
  const { retranslateSingleDialogue, retranslateBatchDialogues } = require('../services/geminiService');
  const aiClient = { models: { generateContent: async () => { throw new Error('unexpected Gemini call'); } } };
  const single = await retranslateSingleDialogue('嗯咳咳咳', null, { aiClient });
  assert.equal(single.skipTTS, true);
  assert.equal(single.options[1].text, 'សំឡេងក្អក');
  const cues = [{ id: 1, sourceCueId: 'c1', originalChineseText: '嗯咳咳咳', khmer: 'អឹ ខក់!', startSec: 1, endSec: 2, audioUrl: '/old.mp3' }];
  for (const smartReview of [true, false]) {
    const result = await retranslateBatchDialogues(cues, null, { aiClient, smartReview, style: 'compact' });
    assert.equal(result[0].sourceCueId, 'c1');
    assert.equal(result[0].startSec, 1);
    assert.equal(result[0].endSec, 2);
    assert.equal(result[0].khmer, 'សំឡេងក្អក');
    assert.equal(result[0].skipTTS, true);
    assert.equal(result[0].audioOutdated, true);
  }
});
