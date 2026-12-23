const test = require('node:test');
const assert = require('node:assert/strict');
const { alignSubtitleSpeech } = require('../services/pipeline/subtitleSpeechTiming');
const { contextualizePitch, applyFastVoiceEvidence } = require('../services/pipeline/fastScriptVoice');

test('Opening energy and a confirmed repeated syllable precede the first token', () => {
  const first = { startSec: 0, endSec: 1, chineseText: '你好吗' };
  const audio = { startSec: 0.13, endSec: 1, openingOnset: 0.14, tokenTimes: [['你',0.19],['好',0.5],['吗',0.8]] };
  assert.equal(alignSubtitleSpeech([first], [audio])[0].startSec, 0.14);
  const cue = { startSec: 30.8, endSec: 32.8, chineseText: '你你这个变态' };
  const repeated = { startSec: 31.4, endSec: 34, leadingRepeat: ['你',31.01],
    tokenTimes: [['你',31.46],['这',31.58],['个',31.7],['变',31.82],['态',32],['主',32.78]] };
  const [result] = alignSubtitleSpeech([cue], [repeated]);
  assert.equal(result.startSec, 31.01);
  assert.equal(result.timingSource, 'asr');
  assert.equal(result.chineseText, cue.chineseText);
  assert.equal(alignSubtitleSpeech([{...cue, chineseText:'你这个变态'}], [repeated])[0].startSec, 31.46);
});

test('A rising shout can continue the low voice, but a new speaker after a pause is independent', () => {
  const cues = Array.from({ length: 16 }, (_, i) => ({ startSec:i, endSec:i+1,
    pitchHz:260, levelDb:-20, voicedRatio:0.8, acousticGender:'female', acousticConfidence:0.85 }));
  Object.assign(cues[3], { pitchHz:183, pitchP25:170, pitchP75:195, levelDb:-19, asrSpanStart:3, endSec:3.7 });
  Object.assign(cues[4], { pitchHz:213, pitchP25:196, pitchP75:332, levelDb:-11, asrSpanStart:3,
    acousticGender:'unknown', bgmSuspected:true, pitchIqr:136 });
  Object.assign(cues[5], { startSec:5.6, pitchHz:275, pitchP25:264, asrSpanStart:3 });
  contextualizePitch(cues);
  assert.equal(applyFastVoiceEvidence(cues[3]).voiceGender, 'male');
  assert.equal(applyFastVoiceEvidence(cues[4]).voiceGender, 'male');
  assert.equal(applyFastVoiceEvidence(cues[4]).speakerReviewNeeded, true);
  assert.equal(applyFastVoiceEvidence(cues[5]).voiceGender, 'female');
  const locked = { ...cues[4], userOverridden:true, voiceId:'custom' };
  assert.equal(applyFastVoiceEvidence(locked).voiceId, 'custom');
});

test('A close supporting voice can follow the uncertain cue, but cannot cross a pause', () => {
  const lowCert = { timingSource:'asr', asrSpanStart:1, startSec:1, endSec:2, pitchHz:250, pitchP25:219,
    pitchIqr:105, voicedRatio:0.8, acousticGender:'unknown', bgmSuspected:true, voiceGender:'male' };
  const next = { ...lowCert, pitchHz:264, pitchP25:238, pitchIqr:42, startSec:2.05, endSec:3,
    acousticGender:'female', acousticConfidence:0.83, bgmSuspected:false };
  const cues = [{...lowCert}, next];
  contextualizePitch(cues);
  assert.equal(applyFastVoiceEvidence(cues[0]).voiceGender, 'female');
  assert.equal(applyFastVoiceEvidence(cues[0]).speakerReviewNeeded, true);
  contextualizePitch([lowCert, {...next, startSec:2.8}]);
  assert.equal(applyFastVoiceEvidence(lowCert).voiceGender, 'male');
});

test('Spoken particle variant affects timing only and unrelated words stay uncertain', () => {
  const cue = { chineseText:'谁啊你有孩子了', startSec:1, endSec:2 };
  const span = text => ({startSec:0, endSec:3, tokenTimes:[...text].map((ch,i)=>[ch,1+i*0.1])});
  const [out] = alignSubtitleSpeech([cue], [span('谁呀你有孩子了')]);
  assert.equal(out.chineseText, cue.chineseText);
  assert.equal(out.timingSource, 'asr');
  assert.equal(alignSubtitleSpeech([cue], [span('谁呀你没孩子了')])[0].uncertainTiming, true);
});

test('Spoken Khmer flags missing meaning and broken spelling while preserving manual translations', async () => {
  const { spokenKhmerIssue } = require('../services/pipeline/spokenKhmer');
  const { translateAndValidateKhmer } = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');
  const examples = [
    ['非说我偷了他的荷包','ប្រកែកគ្នាតិច ក៏វាចង់លើកដៃដែរ។','វាចេះតែចោទថាខ្ញុំលួចថង់លុយវា។'],
    ['你这个变态','ឯងជាមនុស្សឃោរឃៅម្ល៉េះ!','ឯង អាមនុស្សខិលខូច!'],
    ['扒我的裤子','ហ៊ានមកបាតខោអាវខ្ញុំទៀត!','ហ៊ានមកទាញខោខ្ញុំចុះទៀត!'],
    ['抢了我的荷包','មកដំអបថង់លុយខ្ញុំ!','ឆក់ថង់លុយខ្ញុំ!'],
    ['我已经制裁他了','ខ្ញុំចាត់ការវាួរួចហើយ។','ខ្ញុំចាត់ការវារួចហើយ។'],
  ];
  for (const [source, bad, good] of examples) {
    assert.equal(spokenKhmerIssue(source,bad).code,'SPOKEN_KHMER');
    assert.equal(spokenKhmerIssue(source,good),null);
  }
  const cue = { chineseText:examples[0][0], khmerText:examples[0][1], startSec:0, endSec:2 };
  const { validatedSegments: rows } = await translateAndValidateKhmer({fastOcr:true,
    scriptSegments:[cue, {...cue,startSec:2,endSec:4,manualTextOverridden:true}]});
  assert.equal(rows[0].translationStatus,'review_needed');
  assert.equal(rows[1].khmerText,cue.khmerText);
  assert.notEqual(rows[1].translationStatus,'review_needed');
});

test('Fast translation retries a fluent but unrelated action with source-specific feedback', async () => {
  const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
  const attempts = [];
  const good = 'វាចោទថាខ្ញុំលួចថង់លុយវា។';
  const result = await generateModeSpecificScript({
    generationMode:'fast_ocr', mode:'dialogue', useTranslationCache:false,
    reconciledSegments:[{sourceCueId:'test', startSec:0, endSec:3, originalChineseText:'非说我偷了他的荷包'}],
    durationSec:3, aiClient:{models:{generateContent:async request => {
      attempts.push(JSON.stringify(request));
      return {text:JSON.stringify({segments:[{sourceCueId:'test',index:1,segmentId:1,gender:'female',
        khmerText:attempts.length===1?'ប្រកែកគ្នាតិច ក៏វាចង់លើកដៃដែរ។':good}]})};
    }}},
  });
  assert.equal(attempts.length,2);
  assert.match(attempts[1],/SPOKEN_KHMER/);
  assert.match(result.scriptSegments[0].khmerText,/លួចថង់លុយ/);
});
