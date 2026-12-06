'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isSingleCharOcrFlickerMatch,
  deduplicateFastOcrCues,
} = require('../services/pipeline/stages/stage3VisionBatchRunner');
const { corroborateOcrCuesWithAsr } = require('../services/pipeline/stages/stage5_reconcileTimelineEvidence');
const {
  validateKhmerTranslationQuality,
  isSuspiciouslyShortKhmerTranslation,
} = require('../utils/translationQuality');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { chineseNameToPinyin } = require('../utils/pinyinSpeakerUtils');
const { syncSegmentsWithSpeakerRegistry } = require('../models/speakerRegistry');
const {
  findSuspectCuesForFocusedRecheck,
  identifySpeakersForCues,
} = require('../services/pipeline/speakerIdentificationService');

test('isSingleCharOcrFlickerMatch merges 1-char visual OCR flickers (including 20方/20万) and protects semantic pairs', () => {
  assert.equal(isSingleCharOcrFlickerMatch('姐怪不得林川管你要20方', '姐怪不得林川管你要20万'), true);
  assert.equal(isSingleCharOcrFlickerMatch('大小姐你是不是又憨了什么坏', '大小姐你是不是又憋了什么坏'), true);
  assert.equal(isSingleCharOcrFlickerMatch('过生目也没什么好处', '过生日也没什么好处'), true);
  // Protect negations, paired pronouns, paired numbers, and short lines
  assert.equal(isSingleCharOcrFlickerMatch('我相信你', '我不相信你'), false);
  assert.equal(isSingleCharOcrFlickerMatch('我真的非常喜欢你', '他真的非常喜欢你'), false);
  assert.equal(isSingleCharOcrFlickerMatch('我们第一天见面了', '我们第二天见面了'), false);
  assert.equal(isSingleCharOcrFlickerMatch('你是谁', '你走吧'), false);
});

test('deduplicateFastOcrCues collapses 20方/20万 overlapping split and prefers 20万', () => {
  const deduped = deduplicateFastOcrCues([
    { startSec: 15.0, endSec: 15.6, originalChineseText: '姐怪不得林川管你要20方' },
    { startSec: 15.4, endSec: 17.2, originalChineseText: '姐怪不得林川管你要20万' },
    { startSec: 43.2, endSec: 43.95, originalChineseText: '大小姐你是不是又憨了什么坏' },
    { startSec: 43.95, endSec: 44.55, originalChineseText: '大小姐你是不是又憋了什么坏' },
    { startSec: 44.4, endSec: 45.4, originalChineseText: '大小姐你是不是又憨了什么坏' },
    { startSec: 90.6, endSec: 91.2, originalChineseText: '过生目也没什么好处' },
    { startSec: 91.2, endSec: 94.7, originalChineseText: '过生日也没什么好处' },
  ], 'male');
  assert.equal(deduped.length, 3);
  assert.equal(deduped[0].originalChineseText, '姐怪不得林川管你要20万');
  assert.equal(deduped[0].startSec, 15.0);
  assert.equal(deduped[0].endSec, 17.2);
  assert.equal(deduped[1].startSec, 43.2);
  assert.equal(deduped[1].endSec, 45.4);
  assert.equal(deduped[2].originalChineseText, '过生日也没什么好处');
});

test('deduplicateFastOcrCues merges a full OCR line around a truncated flicker before translation', () => {
  const fullText = '寻找舍弟，若有寻得送归者，重谢灵石二百万整!';
  const deduped = deduplicateFastOcrCues([
    { startSec: 46, endSec: 47.8, originalChineseText: fullText },
    { startSec: 47.8, endSec: 48.8, originalChineseText: '寻找舍弟，若有寻得，重谢灵石二百' },
    { startSec: 49.2, endSec: 51, originalChineseText: fullText },
  ]);

  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].originalChineseText, fullText);
  assert.equal(deduped[0].startSec, 46);
  assert.equal(deduped[0].endSec, 51);

  const windowed = deduplicateFastOcrCues([
    { startSec: 0, endSec: 0.5, originalChineseText: fullText },
    { startSec: 2.2, endSec: 2.5, originalChineseText: '寻找舍弟，若有寻得，重谢灵石二百' },
    { startSec: 2.4, endSec: 3.2, originalChineseText: fullText },
  ]);
  assert.equal(windowed.length, 1, 'The i-to-i+2 window should collapse a brief partial read between repeated full reads');
  assert.equal(windowed[0].originalChineseText, fullText);
  assert.equal(windowed[0].startSec, 0);
  assert.equal(windowed[0].endSec, 3.2);
});

test('corroborateOcrCuesWithAsr heals 20方->20万, attaches spokenAudioText & gender, and never adds phantom ASR cues', () => {
  const res = corroborateOcrCuesWithAsr(
    [
      { startSec: 15.0, endSec: 17.2, originalChineseText: '姐怪不得林川管你要20方', acousticGender: 'unknown' },
    ],
    [
      { startSec: 15.1, endSec: 17.1, spokenChineseText: '姐怪不得林川管你要20万', acousticGender: 'male', pitchHz: 132 },
      { startSec: 25.0, endSec: 27.0, spokenChineseText: '这里没有字幕', acousticGender: 'female', pitchHz: 225 },
    ]
  );
  assert.equal(res.cues.length, 1);
  assert.equal(res.cues[0].originalChineseText, '姐怪不得林川管你要20万');
  assert.equal(res.cues[0].spokenAudioText, '姐怪不得林川管你要20万');
  assert.equal(res.cues[0].acousticGender, 'male');
  assert.equal(res.healedCount, 1);
  assert.equal(res.corroboratedCount, 1);
});

test('chineseNameToPinyin converts any Chinese character name universally and syncSegmentsWithSpeakerRegistry cleans unnamed hex IDs', () => {
  assert.equal(chineseNameToPinyin('林川'), 'Lín Chuān');
  assert.equal(chineseNameToPinyin('章菁菁'), 'Zhāng Jīngjīng');
  assert.equal(chineseNameToPinyin('姜薇'), 'Jiāng Wēi');
  assert.equal(chineseNameToPinyin('អ្នករៀបរាប់'), 'អ្នករៀបរាប់');

  const synced = syncSegmentsWithSpeakerRegistry([
    { id: 1, speaker: '林川', speakerId: 'spk_林川', voiceGender: 'male', acousticGender: 'male', originalChineseText: '你好', khmerText: 'សួស្ដី' },
    { id: 2, speaker: '章菁菁', speakerId: 'spk_章菁菁', voiceGender: 'female', acousticGender: 'female', originalChineseText: '嗯', khmerText: 'ចាស' },
    { id: 3, speaker: 'តួអង្គ', speakerId: 'spk_unnamed_male_850ae634', voiceGender: 'male', acousticGender: 'male', originalChineseText: '他有新女朋友了', khmerText: 'គេមានសង្សារថ្មីហើយ' },
  ]);
  assert.equal(synced.segments[0].speaker, 'Lín Chuān');
  assert.equal(synced.segments[0].voiceId, 'km-KH-PisethNeural');
  assert.equal(synced.segments[1].speaker, 'Zhāng Jīngjīng');
  assert.equal(synced.segments[1].voiceId, 'km-KH-SreymomNeural');
  assert.equal(synced.segments[2].speaker, 'តួប្រុស 1');
  assert.equal(synced.segments[2].voiceId, 'km-KH-PisethNeural');
});

test('validateKhmerTranslationQuality rejects Greek script leak inside Khmer translation', () => {
  const res = validateKhmerTranslationQuality('កុំមក δελεាខ្ញុំអី។', '你别诱惑我了');
  assert.equal(res.valid, false);
  assert.equal(res.code, 'FOREIGN_SCRIPT_LEAK');

  const clean = validateKhmerTranslationQuality('កុំមកល្បួងខ្ញុំអី។', '你别诱惑我了');
  assert.equal(clean.valid, true);
});

test('speakerIdentificationService overrides hallucinated opposite-gender label when clean acoustic pitch contradicts it (EP20 #7 deep male 123Hz & #2 high female 231Hz)', async () => {
  const deepMaleCue = {
    sourceCueId: 'ep20_seg_7',
    startSec: 16.6,
    endSec: 18.2,
    originalChineseText: '我去切水果',
    chineseText: '我去切水果',
    pitchHz: 123,
    pitchIqr: 18,
    pitchP25: 114,
    pitchP75: 132,
    voicedRatio: 0.72,
    acousticGender: 'male',
    acousticConfidence: 0.71,
    acousticClusterId: 'ac_spk_2',
    bgmSuspected: false,
  };
  const highFemaleCue = {
    sourceCueId: 'ep20_seg_2',
    startSec: 5.1,
    endSec: 6.9,
    originalChineseText: '我刚忙完没安排一起呗',
    chineseText: '我刚忙完没安排一起呗',
    pitchHz: 231,
    pitchIqr: 55,
    pitchP25: 205,
    pitchP75: 260,
    voicedRatio: 0.68,
    acousticGender: 'female',
    acousticConfidence: 0.89,
    acousticClusterId: 'ac_spk_1',
    bgmSuspected: false,
  };

  // 1. Both must trigger Pass 2 focused recheck when Pass 1 Gemini contradicts clean audio
  const suspect = findSuspectCuesForFocusedRecheck(
    [
      { idx: 0, cue: deepMaleCue, needsMm: true, visual: { faceCount: 1 } },
      { idx: 1, cue: highFemaleCue, needsMm: true, visual: { faceCount: 1 } },
    ],
    new Map([
      ['ep20_seg_7', { speakerGender: 'FEMALE', speakerName: '章菁菁', confidence: 0.90 }],
      ['ep20_seg_2', { speakerGender: 'MALE', speakerName: '林川', confidence: 0.88 }],
    ])
  );
  assert.equal(suspect.suspectItems.length, 2);

  // 2. Even if Gemini hallucinates opposite gender on both Pass 1 and Pass 2 (conf < 0.92), clean acoustics win & clear wrong character name
  let geminiCalls = 0;
  const out = await identifySpeakersForCues({
    cues: [deepMaleCue, highFemaleCue],
    mode: 'standard',
    forceSpeakerId: true,
    visualProbeFn: async () => new Map([
      ['ep20_seg_7', { faceCount: 1, visualGender: 'unknown' }],
      ['ep20_seg_2', { faceCount: 1, visualGender: 'unknown' }],
    ]),
    geminiGenerateFn: async ({ batch }) => {
      geminiCalls++;
      return {
        text: JSON.stringify({
          cues: batch.map((b) => (
            b.cue.sourceCueId === 'ep20_seg_7'
              ? {
                  sourceCueId: 'ep20_seg_7',
                  speakerGender: 'FEMALE',
                  speakerName: '章菁菁',
                  confidence: 0.88,
                  voiceGenderConfidence: 0.88,
                  characterIdentityConfidence: 0.88,
                  evidence: 'Scene continuity guess',
                }
              : {
                  sourceCueId: 'ep20_seg_2',
                  speakerGender: 'MALE',
                  speakerName: '林川',
                  confidence: 0.86,
                  voiceGenderConfidence: 0.86,
                  characterIdentityConfidence: 0.86,
                  evidence: 'Scene continuity guess',
                }
          )),
        }),
      };
    },
  });

  assert.ok(geminiCalls >= 2, `Expected Pass 1 + focused Pass 2 recheck, got ${geminiCalls} call(s)`);
  const seg7 = out.cues.find((c) => c.sourceCueId === 'ep20_seg_7');
  const seg2 = out.cues.find((c) => c.sourceCueId === 'ep20_seg_2');

  assert.equal(seg7.speakerGender, 'MALE');
  assert.equal(seg7.voiceId, 'km-KH-PisethNeural');
  assert.notEqual(seg7.speakerName, '章菁菁');
  assert.notEqual(seg7.speakerName, 'Zhāng Jīngjīng');

  assert.equal(seg2.speakerGender, 'FEMALE');
  assert.equal(seg2.voiceId, 'km-KH-SreymomNeural');
  assert.notEqual(seg2.speakerName, '林川');
  assert.notEqual(seg2.speakerName, 'Lín Chuān');
});

test('Stage 6 detects & auto-retries severely truncated Khmer hallucinations (EP20 #12 ពិបាក? & EP19 #74) and trims multi-cue ASR audioContext', async () => {
  assert.equal(isSuspiciouslyShortKhmerTranslation('客气啥你想吃啥喝啥', 'ពិបាក?'), true);
  assert.equal(isSuspiciouslyShortKhmerTranslation('我死都不知道怎么死的', 'លីន ឈ័ន!'), true);
  assert.equal(isSuspiciouslyShortKhmerTranslation('客气啥你想吃啥喝啥', 'កុំក្រែងចិត្ត ចង់ញ៉ាំអី ផឹកអី?'), false);

  let callCount = 0;
  let capturedBatchPrompt = '';
  const mockAiClient = {
    models: {
      generateContent: async ({ contents }) => {
        callCount++;
        const prompt = String(contents[0] || '');
        if (callCount === 1) {
          capturedBatchPrompt = prompt;
          return {
            text: JSON.stringify({
              summary: 'test',
              detectedGenre: 'modern',
              segments: [
                { index: 1, segmentId: 1, sourceCueId: 'cue_12', speaker: 'Zhāng Jīngjīng', gender: 'female', khmerText: 'ពិបាក?' },
                { index: 2, segmentId: 2, sourceCueId: 'cue_13', speaker: 'Zhāng Jīngjīng', gender: 'female', khmerText: 'ខ្ញុំយកឱ្យ។' },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            segments: [
              { index: 1, segmentId: 1, sourceCueId: 'cue_12', speaker: 'Zhāng Jīngjīng', gender: 'female', khmerText: 'កុំក្រែងចិត្ត ចង់ញ៉ាំអី ផឹកអី?' },
            ],
          }),
        };
      },
    },
  };

  const result = await generateModeSpecificScript({
    mode: 'dialogue',
    reconciledSegments: [
      {
        id: 1,
        sourceCueId: 'cue_12',
        startSec: 33.8,
        endSec: 35.8,
        originalChineseText: '客气啥你想吃啥喝啥',
        spokenAudioText: '气啥，你想吃啥喝啥，我给你拿，晚上就在我家吃吧。我爸妈这几天不在，不用。',
        speaker: 'Zhāng Jīngjīng',
        voiceGender: 'female',
      },
      {
        id: 2,
        sourceCueId: 'cue_13',
        startSec: 35.8,
        endSec: 37.0,
        originalChineseText: '我给你拿',
        spokenAudioText: '我给你拿',
        speaker: 'Zhāng Jīngjīng',
        voiceGender: 'female',
      },
    ],
    durationSec: 40,
    aiClient: mockAiClient,
    useTranslationCache: false,
    retryDelayMs: 0,
  });

  assert.equal(callCount, 2, 'Expected Stage 6 to auto-retry the truncated ពិបាក? line');
  assert.equal(capturedBatchPrompt.includes('我爸妈这几天不在'), false, 'Multi-cue bloated spokenAudioText must be excluded from surroundingAudioContext');
  assert.equal(result.scriptSegments[0].khmerText, 'កុំក្រែងចិត្ត ចង់ញ៉ាំអី ផឹកអី?');
  assert.equal(result.scriptSegments[1].khmerText, 'ខ្ញុំយកឱ្យ។');
});
