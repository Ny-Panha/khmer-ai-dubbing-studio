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
  assert.equal(windowed.length, 2, 'Do not bridge a 1.7s pause even when the full line repeats');
  assert.equal(windowed[0].originalChineseText, fullText);
  assert.equal(windowed[0].startSec, 0);
  assert.equal(windowed[0].endSec, 0.5);
  assert.equal(windowed[1].startSec, 2.2);
  assert.equal(windowed[1].endSec, 3.2);
  assert.equal(windowed[1].originalChineseText, fullText);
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

test('Step 1 merges consecutive OCR observations before Fast ASR and Full reconciliation', async () => {
  const { alignSubtitleSpeech } = require('../services/pipeline/subtitleSpeechTiming');
  const { reconcileTimelineEvidence } = require('../services/pipeline/stages/stage5_reconcileTimelineEvidence');
  const run = texts => texts.map((originalChineseText, i) => ({
    id: 30 + i, originalChineseText, sourceCueId: 'cue_' + i,
    startSec: 69 + i, endSec: 69.5 + i, duration: 0.5, speakerId: 'A',
  }));
  for (const texts of [
    ['要杀要刷悉听尊便', '要杀要别悉听尊便', '要杀要剐悉听尊便'],
    ['要杀', '要杀要剐', '要杀要剐悉听尊便'],
    ['要杀要剐，悉听尊便！', '要杀 要剐悉听尊便', '要杀要剐悉听尊便'],
  ]) {
    const visualSegments = run(texts);
    const fast = deduplicateFastOcrCues(visualSegments);
    assert.equal(fast.length, 1);
    assert.deepEqual(fast[0].mergedClipNumbers, [30, 31, 32]);
    assert.deepEqual([fast[0].startSec,fast[0].endSec], [69,71.5]);
    const [aligned] = alignSubtitleSpeech(fast, [{ startSec: 68.8, endSec: 71.3 }]);
    assert.deepEqual([aligned.startSec, aligned.endSec], [69,71.3]);
    const full = await reconcileTimelineEvidence({visualSegments, durationSec: 75, requireDualEvidence: false});
    assert.equal(full.reconciledSegments.length, 1);
    assert.deepEqual([full.reconciledSegments[0].startSec,full.reconciledSegments[0].endSec], [69,71.5]);
    assert.equal(visualSegments[0].endSec, 69.5);
  }
});

test('Step 1 protects edited clips, different speakers, scenes, intervening lines and longer gaps', () => {
  const first = { originalChineseText:'我知道了', startSec:0, endSec:1, speakerId:'a', sceneId:1 };
  const second = { ...first, startSec:1.2, endSec:2 };
  for (const boundary of [{speakerId:'b'}, {userEdited:true}, {manualCharacterOverridden:true}, {sceneId:2},
    {startSec:1.501}, {sceneCut:true}, {verifiedEmptyBefore:true}]) {
    assert.equal(deduplicateFastOcrCues([first, {...second,...boundary}]).length, 2);
  }
  assert.equal(deduplicateFastOcrCues([first,{...first,originalChineseText:'别走',startSec:1,endSec:1.1},second]).length,3);
});

test('SRT and CSV imports report original cue numbers and retain one translation', () => {
  const { parseSrtContent } = require('../utils/subtitleParser');
  const { parseGenderCsvContent } = require('../utils/csvSubtitleParser');
  const srt = parseSrtContent('30\n00:01:09,000 --> 00:01:10,000\n你好！\n\n31\n00:01:10,500 --> 00:01:11,000\n你 好');
  const csv = parseGenderCsvContent('cue,start,end,gender,chinese_text,khmer_text\n30,00:01:09.000,00:01:10.000,male,你好,សួស្តី\n31,00:01:10.500,00:01:11.000,male,你好！,សួស្តី');
  for (const result of [srt,csv]) {
    assert.equal(result.mergedCount,1);
    assert.deepEqual(result.mergedClips,[[30,31]]);
    assert.equal((result.segments || result.cues).length,1);
    assert.equal((result.segments || result.cues)[0].endSec,71);
  }
  assert.equal(csv.cues[0].text,'សួស្តី');
});

test('Step 1 detects existing manual edits at save time without relying on shifted indices', () => {
  const { editedMergeConflicts, mergeSummary, mergeSubtitleRuns } = require('../utils/subtitleRuns');
  const old = [30,31,32].map((id,i) => ({id, startSec: 69+i, endSec: 70+i, originalChineseText:'你好'}));
  const { windows } = mergeSummary(mergeSubtitleRuns(old));
  old[1].manualTextOverridden = true;
  assert.deepEqual(editedMergeConflicts(old, windows), [31]);
  assert.equal(mergeSubtitleRuns(old).length,3);
  assert.deepEqual(editedMergeConflicts(old, [{startSec:0,endSec:1}]), []);
});

test('OCR placement preserves text, reports unmatched speech without adding dialogue', () => {
  const { placeOcrSpeech } = require('../services/pipeline/subtitleSpeechTiming');
  const cues = ['你好世界', '你要去哪', '明天见面'].map((chineseText,i) => ({
    chineseText, startSec:i*2, endSec:i*2+1.5,
  }));
  const { segments, report } = placeOcrSpeech(cues, [
    { startSec:0.15, endSec:1.25, spokenChineseText:'你好世介', speakerId:'A' },
    { startSec:2.1, endSec:3.2, spokenChineseText:'明天见面' },
    { startSec:7, endSec:8, spokenChineseText:'另外一句' },
  ]);
  assert.deepEqual(segments.map(s=>s.originalChineseText), cues.map(s=>s.chineseText));
  assert.deepEqual(segments.map(s=>[s.startSec,s.endSec]), [[0.15,1.25],[2,3.5],[4,5.5]]);
  assert.equal(segments[0].asrSpeakerId, 'A');
  assert.equal(report.matched, 1);
  assert.equal(report.reviewCount, 3);
  assert.deepEqual(report.reasons, {text_or_timing_mismatch:1,no_speech:1,speech_without_ocr:1});
  assert.equal(report.unmatchedSpeech[0].startSec, 7);
});

test('translation validation cannot trim a placed slot when review cues overlap', async () => {
  const { validateSubtitleTiming } = require('../services/pipeline/stages/stage8_validateSubtitleTiming');
  const segments = ['你好世界','你要去哪'].map((originalChineseText,i) => ({
    originalChineseText, sourceCueId: String(i+1), timingSource:'ocr', uncertainTiming:true,
    startSec:i, endSec:i+1.2, sourceStartSec:i, sourceEndSec:i+1.2,
  }));
  const { timedSegments } = await validateSubtitleTiming({segments, durationSec:3});
  assert.deepEqual(timedSegments.map(s=>[s.startSec,s.endSec]), [[0,1.2],[1,2.2]]);
});

test('Step 1 persistEpisodeScriptData preserves edited clips on first run and overwrites on confirmed Again rerun', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { saveSeriesMetadata, getSeriesMetadata } = require('../services/episodeService');
  const { persistEpisodeScriptData } = require('../services/episode/episodeScriptPersist');
  const { mergeSummary, mergeSubtitleRuns } = require('../utils/subtitleRuns');
  const { createPipelineWorkerHandler } = require('../services/pipeline/jobWorker');
  const { finalizeStages6To10AndPersist } = require('../services/pipeline/pipelineTailRunner');
  const episodeService = require('../services/episodeService');

  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step1-rerun-overwrite-'));
  const seriesId = 'series_step1_rerun_guard';
  t.after(() => {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    const ckptDir = path.resolve(__dirname, '../uploads/cache/translation_checkpoints');
    if (fs.existsSync(ckptDir)) {
      for (const f of fs.readdirSync(ckptDir)) {
        if (f.includes(seriesId)) fs.rmSync(path.join(ckptDir, f), { force: true });
      }
    }
  });
  const makeEditedEpisode = (id, epNum) => ({
    id,
    episodeNumber: epNum,
    title: `Episode ${epNum}`,
    status: 'translated',
    hasScript: true,
    scriptData: {
      mode: 'fast_ocr',
      generationMode: 'fast_ocr',
      segments: [
        { id: 30, segmentId: 30, sourceCueId: 'cue_30', startSec: 69, endSec: 70, originalChineseText: '你好', khmerText: 'សួស្តីចាស់១' },
        { id: 31, segmentId: 31, sourceCueId: 'cue_31', startSec: 70, endSec: 71, originalChineseText: '你好', khmerText: 'ឃ្លាកែដោយដៃ', khmerTranslatedText: 'ឃ្លាកែដោយដៃ', manualTextOverridden: true, userEdited: true, voiceOverride: 'km-KH-PisethNeural', voiceGender: 'male' },
        { id: 32, segmentId: 32, sourceCueId: 'cue_32', startSec: 71, endSec: 72, originalChineseText: '你好', khmerText: 'សួស្តីចាស់៣' },
      ],
    },
  });

  saveSeriesMetadata({
    id: seriesId,
    title: 'Step 1 Rerun Guard Test',
    episodes: [makeEditedEpisode('ep_3', 3), makeEditedEpisode('ep_4', 4), makeEditedEpisode('ep_5', 5)],
  }, { projectsDir });

  const mergedRuns = mergeSubtitleRuns([
    { id: 30, startSec: 69, endSec: 70, originalChineseText: '你好' },
    { id: 31, startSec: 70, endSec: 71, originalChineseText: '你好' },
    { id: 32, startSec: 71, endSec: 72, originalChineseText: '你好' },
  ]);
  const subtitleMerge = mergeSummary(mergedRuns);
  assert.equal(subtitleMerge.windows.length, 1);

  const freshMergedSeg = [{
    id: 1,
    segmentId: 1,
    sourceCueId: 'cue_30',
    startSec: 69,
    endSec: 72,
    originalChineseText: '你好',
    khmerText: 'សួស្តីថ្មីក្រោយ Merge',
    khmerTranslatedText: 'សួស្តីថ្មីក្រោយ Merge',
    voiceId: 'km-KH-SreymomNeural',
    voiceGender: 'female',
  }];

  // 1) First run without Again keeps preserve guard and refuses replacing edited clips
  await assert.rejects(
    () => persistEpisodeScriptData({
      seriesId,
      episodeId: 'ep_3',
      generationMode: 'fast_ocr',
      projectsDir,
      scriptData: { step1Timing: { mode: 'fast' }, subtitleMerge, segments: freshMergedSeg },
    }),
    (err) => {
      assert.equal(err.nonRetryable, true);
      assert.match(err.message, /Step 1 merge would replace edited clips #31\. Existing clips were preserved\./);
      return true;
    }
  );
  const ep3AfterBlocked = getSeriesMetadata(seriesId, { forceDisk: true, projectsDir }).episodes.find((e) => e.id === 'ep_3');
  assert.equal(ep3AfterBlocked.scriptData.segments.length, 3);
  assert.equal(ep3AfterBlocked.scriptData.segments[1].khmerText, 'ឃ្លាកែដោយដៃ');

  // 2) Confirmed Again rerun proceeds with merge on selected EP3 & EP4 without throwing or stopping
  for (const epId of ['ep_3', 'ep_4']) {
    const res = await persistEpisodeScriptData({
      seriesId,
      episodeId: epId,
      generationMode: 'fast_ocr',
      overwriteEditedClips: true,
      projectsDir,
      scriptData: { step1Timing: { mode: 'fast' }, subtitleMerge, segments: freshMergedSeg },
    });
    assert.equal(res.savedCount, 1);
  }
  const seriesAfterRerun = getSeriesMetadata(seriesId, { forceDisk: true, projectsDir });
  for (const epId of ['ep_3', 'ep_4']) {
    const ep = seriesAfterRerun.episodes.find((e) => e.id === epId);
    assert.equal(ep.scriptData.segments.length, 1);
    assert.equal(ep.scriptData.segments[0].khmerText, 'សួស្តីថ្មីក្រោយ Merge');
    assert.equal(ep.scriptData.segments[0].manualTextOverridden, undefined);
  }
  // Unselected EP5 stays completely untouched
  const ep5Untouched = seriesAfterRerun.episodes.find((e) => e.id === 'ep_5');
  assert.equal(ep5Untouched.scriptData.segments.length, 3);
  assert.equal(ep5Untouched.scriptData.segments[1].khmerText, 'ឃ្លាកែដោយដៃ');

  // 3) jobWorker preserves overwriteEditedClips=true across auto-retry (retryAttempt > 0) and false on first run
  const dummyVideo = path.join(projectsDir, 'dummy.mp4');
  fs.writeFileSync(dummyVideo, 'fake');
  const seenPipelineCalls = [];
  const worker = createPipelineWorkerHandler({}, {
    extractAllGeminiKeys: () => ['dummy-key'],
    runDubbingPipeline: async (args) => {
      seenPipelineCalls.push(args);
      return { success: true, segments: [] };
    },
  });
  await worker({
    jobId: 'job_first',
    seriesId,
    episodeId: 'ep_3',
    videoPath: dummyVideo,
    mode: 'fast_ocr',
    config: { force: false, confirmed: false, overwriteEditedClips: false, translationProvider: 'gemini' },
  });
  await worker({
    jobId: 'job_again_retry',
    seriesId,
    episodeId: 'ep_3',
    videoPath: dummyVideo,
    mode: 'fast_ocr',
    retryPolicy: { retryCount: 1 },
    config: { force: true, confirmed: true, overwriteEditedClips: true, translationProvider: 'gemini' },
  });
  assert.equal(seenPipelineCalls[0].overwriteEditedClips, false);
  assert.equal(seenPipelineCalls[0].confirmed, false);
  assert.equal(seenPipelineCalls[1].force, false, 'Auto-retry clears force to reuse OCR/ASR checkpoints');
  assert.equal(seenPipelineCalls[1].confirmed, true);
  assert.equal(seenPipelineCalls[1].overwriteEditedClips, true, 'Auto-retry keeps confirmed overwriteEditedClips=true');

  // 4) finalizeStages6To10AndPersist forwards overwriteEditedClips=true on Again and skips stale manual restore
  const epDir = path.join(projectsDir, 'tail_run');
  fs.mkdirSync(epDir, { recursive: true });
  let capturedPersistArgs = null;
  t.mock.method(episodeService, 'persistEpisodeScriptData', async (data) => {
    capturedPersistArgs = data;
    return { savedCount: data.scriptData.segments.length, episodeId: data.episodeId };
  });
  const cue = { sourceCueId: 'cue_30', startSec: 69, endSec: 72, originalChineseText: '你好', acousticGender: 'female', acousticConfidence: 0.95 };
  await finalizeStages6To10AndPersist({
    mode: 'fast_ocr',
    seriesId,
    episodeId: 'ep_3',
    durationSec: 75,
    force: true,
    confirmed: true,
    overwriteEditedClips: true,
    subtitleMerge,
    ingestResult: { episodeDir: epDir, videoPath: dummyVideo, seriesId, episodeId: 'ep_3' },
    existingSegmentsOverride: [{ ...cue, manualTextOverridden: true, khmerText: 'ឃ្លាចាស់មិនគួរត្រឡប់មកវិញ' }],
    reconciledSegments: [cue],
    translationProvider: 'gemini',
    modelName: 'gemini-3.5-flash-lite',
    aiClient: {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            segments: [{ index: 1, segmentId: 1, sourceCueId: 'cue_30', speaker: 'តួអង្គ', gender: 'female', khmerText: 'សួស្តីថ្មី' }],
          }),
        }),
      },
    },
    report() {},
    checkAbort() {},
  });
  assert.equal(capturedPersistArgs.overwriteEditedClips, true);
  assert.equal(capturedPersistArgs.scriptData.segments[0].khmerText, 'សួស្តីថ្មី');
});
