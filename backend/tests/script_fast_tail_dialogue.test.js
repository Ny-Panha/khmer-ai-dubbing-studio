const test = require('node:test');
const assert = require('node:assert/strict');
const { alignSubtitleSpeech } = require('../services/pipeline/subtitleSpeechTiming');
const { contextualizePitch, applyFastVoiceEvidence } = require('../services/pipeline/fastScriptVoice');
const { spokenKhmerIssue } = require('../services/pipeline/spokenKhmer');

test('A measured final syllable can exceed 320 ms but cannot cross the next token', () => {
  const cue = { chineseText:'你先走', startSec:10, endSec:11.6 };
  const span = { startSec:10, endSec:13, tokenTimes:[['你',10],['先',10.3],['走',11],['我',11.5]] };
  for (const [tail, expected] of [[undefined,11.32],[11.45,11.45],[11.58,11.5],[130,11.32]]) {
    const [out] = alignSubtitleSpeech([cue], [{ ...span, voicedEnds:{11:tail} }]);
    assert.equal(out.endSec, expected);
  }
});

test('A collapsed internal syllable needs exact unique surrounding words and keeps the subtitle', () => {
  const cue = { chineseText:'回去看看我家的逆子', startSec:17, endSec:17.8 };
  const speech = text => [{startSec:14,endSec:23,tokenTimes:[...text].map((ch,i)=>[ch,17+i*0.09])}];
  const [out] = alignSubtitleSpeech([cue],speech('回去看我家的逆子'));
  assert.equal(out.timingSource, 'asr');
  assert.equal(out.chineseText,cue.chineseText);
  assert.equal(alignSubtitleSpeech([cue],speech('回去看你家的逆子'))[0].uncertainTiming,true);
});

test('An ambiguous reply to a two-person question gets a specific review badge, respecting manual voice', async () => {
  const { resolveSegmentGenderBadgeState } = await import('../../frontend/src/utils/speakerGenderUtils.js');
  const question = { chineseText:'你们两个到底是谁做的', startSec:5, endSec:6 };
  const answer = { chineseText:'他！', startSec:6.1, endSec:6.7, voiceGender:'female', acousticAmbiguous:true,
    pitchHz:202, pitchP25:145, pitchP75:202, voicedRatio:0.3, acousticGender:'unknown' };
  const cues = [question, {...answer}];
  contextualizePitch(cues);
  const suggestion = applyFastVoiceEvidence(cues[1]);
  assert.equal(suggestion.speakerReviewNeeded,true);
  assert.match(resolveSegmentGenderBadgeState(suggestion).label,/រួម/);
  const locked = {...suggestion,voiceOverride:'custom',voiceId:'custom',genderSource:'manual'};
  assert.equal(applyFastVoiceEvidence(locked).voiceId,'custom');
  assert.equal(resolveSegmentGenderBadgeState(locked).isUncertain,false);
  const other = [{...question,chineseText:'谁来了'},answer];
  contextualizePitch(other);
  assert.notEqual(answer.pitchContext,'possible_joint_reply');
});

test('Khmer feedback checks actions, food, ownership and intent without rejecting valid alternatives', () => {
  for (const [zh, bad, good] of [
    ['非说我偷了他的荷包','ប្រតាកថាខ្ញុំលួចថង់លុយវា','វាចេះតែចោទថាខ្ញុំលួចថង់លុយវា។'],
    ['今晚我们吃火锅','យប់នេះយើងញ៉ាំបាយហ្វឺរ!','យប់នេះយើងញ៉ាំស៊ុបឆ្នាំងក្តៅ!'],
    ['你俩到底谁偷了谁的荷包','ពួកនាក់ពីរនាក់អ្នកណាលួចអ្នកណា?','ឯងទាំងពីរនាក់ អ្នកណាលួចថង់លុយអ្នកណា?'],
    ['专门扒我裤子','ហ៊ានបម្រុងដោះខោអាវខ្ញុំទៀត!','ចូលចិត្តតែទាញខោខ្ញុំចុះ!'],
    ['指不定现在憋着坏怎么骂我呢','មិនដឹងពេលនេះកំពុងលួចដាំកំហករកជេរអីខ្ញុំទេ','មិនដឹងពេលនេះកំពុងលួចគិតអាក្រក់ចង់ជេរអីខ្ញុំទេ!'],
    ['主动送上门来了','រត់មករកកន្លែងស្លាប់ដល់ទីនេះសោះ!','មករកដល់កន្លែងដោយខ្លួនឯងសោះ!'],
  ]) {
    assert.equal(spokenKhmerIssue(zh,bad)?.code,'SPOKEN_KHMER');
    assert.equal(spokenKhmerIssue(zh,good),null);
  }
  assert.equal(spokenKhmerIssue('想扒我的裤子','បម្រុងដោះខោខ្ញុំ'),null);
  assert.equal(spokenKhmerIssue('吃荷包蛋','ញ៉ាំស៊ុតចៀន'),null);
  assert.equal(spokenKhmerIssue('主动送死上门','រត់មករកកន្លែងស្លាប់'),null);
});

test('Homophone ASR matches timing only, keeps OCR text, and unblocks adjacent exact cues', () => {
  const cues = [
    { chineseText:'我今天休沐', startSec:22.4, endSec:22.8 },
    { chineseText:'妈他就是个流氓啊', startSec:40.6, endSec:42.6 },
    { chineseText:'专门扒我裤子', startSec:42.6, endSec:44.0 },
  ];
  const spans = [
    { startSec:22.3, endSec:23.9, tokenTimes:[['我',22.37],['今',22.49],['天',22.55],['修',22.67],['木',22.79],['正',23.15]] },
    { startSec:41.06, endSec:44.0, tokenTimes:[
      ['马',41.18],['他',41.36],['就',41.6],['是',41.66],['个',41.84],['流',41.96],['氓',42.14],['啊',42.32],
      ['专',42.56],['门',42.68],['扒',42.86],['我',42.98],['裤',43.16],['子',43.34],
    ], voicedEnds:{43.34:43.7} },
  ];
  const out = alignSubtitleSpeech(cues, spans);
  assert.deepEqual(out.map(c => [c.startSec, c.endSec, c.timingSource, c.chineseText]), [
    [22.37, 23.11, 'asr', '我今天休沐'],
    [41.18, 42.56, 'asr', '妈他就是个流氓啊'],
    [42.56, 43.7, 'asr', '专门扒我裤子'],
  ]);
  assert.equal(out.every(c => !c.ocrDisagreement && !c.uncertainTiming), true);
  // Non-homophone mismatches inside a wider span must stay uncertain.
  const [miss] = alignSubtitleSpeech(
    [{ chineseText:'快给我说说', startSec:4.6, endSec:5.2 }],
    [{ startSec:3.0, endSec:7.0, tokenTimes:[['快',4.69],['给',4.81],['我',4.87],['缩',4.99],['缩',5.11]] }]
  );
  assert.equal(miss.uncertainTiming, true);
});

test('Opening onset recovery and checkpoint preserve raw OCR baseline across reruns', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { saveVerifiedChineseSrtCheckpoint } = require('../services/pipeline/pipelineTailRunner');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-baseline-'));
  try {
    saveVerifiedChineseSrtCheckpoint(dir, [
      { sourceCueId:'c1', startSec:0.14, endSec:2.19, ocrStartSec:0, ocrEndSec:2.2, chineseText:'估计就是那天' },
    ]);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'verified_chinese_cues.json'), 'utf8'));
    assert.equal(saved.cues[0].ocrStartSec, 0);
    assert.equal(saved.cues[0].ocrEndSec, 2.2);
    // Even without ocrStartSec, a legacy rerun starting at 0.14 keeps openingOnset.
    const [out] = alignSubtitleSpeech(
      [{ chineseText:'估计就是那天', startSec:0.14, endSec:1.0 }],
      [{ startSec:0.13, endSec:2.4, openingOnset:0.14,
        tokenTimes:[['估',0.19],['计',0.25],['就',0.37],['是',0.43],['那',0.55],['天',0.67]] }]
    );
    assert.equal(out.startSec, 0.14);
    assert.equal(out.timingSource, 'asr');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
