'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  extractLeadingGenderTag,
  formatSrtTimestamp,
  parseSrtContent,
  parseJsonContent,
  splitSrtContentAcrossEpisodes,
} = require('../utils/subtitleParser');
const {
  parseCsvRows,
  parseGenderCsvContent,
  isMultiEpisodeGenderCsv,
  splitCsvCuesAcrossEpisodes,
  applyGenderCsvSliceToSegments,
} = require('../utils/csvSubtitleParser');
const { deduplicateFastOcrCues } = require('../services/pipeline/stages/stage3VisionBatchRunner');
const { cleanTextForTts } = require('../services/ttsService');
const { reconcileCharacterVoices } = require('../models/speakerRegistry');

test('formatSrtTimestamp formats seconds with millisecond precision', () => {
  assert.equal(formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(formatSrtTimestamp(65.432), '00:01:05,432');
  assert.equal(formatSrtTimestamp(3661.5), '01:01:01,500');
  assert.equal(formatSrtTimestamp(-5), '00:00:00,000');
});

test('splitSrtContentAcrossEpisodes splits full Chinese SRT with keyframe overlap and shifts timestamps to 00:00:00', () => {
  const fullSrt = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '你好，第一集',
    '',
    '2',
    '00:04:59,500 --> 00:05:01,500',
    '跨集台词',
    '',
    '3',
    '00:05:02,000 --> 00:05:04,500',
    '第二集开始',
    '',
    '4',
    '00:09:56,500 --> 00:09:58,500',
    '第三集关键帧提前',
  ].join('\n');

  const ranges = [
    { episodeId: 'ep_1', episodeNumber: 1, startSec: 0, endSec: 300.04, durationSec: 300.04 },
    { episodeId: 'ep_2', episodeNumber: 2, startSec: 299.13, endSec: 600.07, durationSec: 300.94 },
    { episodeId: 'ep_3', episodeNumber: 3, startSec: 596.07, endSec: 900.07, durationSec: 304.0 },
  ];

  const result = splitSrtContentAcrossEpisodes(fullSrt, ranges);
  assert.equal(result.success, true);
  assert.equal(result.totalCues, 4);
  assert.equal(result.isKhmer, false);
  assert.equal(result.slices.length, 3);

  // ep_1 gets cue 1 and cue 2 (clamped to endSec 300.04)
  assert.equal(result.slices[0].cueCount, 2);
  const parsed1 = parseSrtContent(result.slices[0].srtContent, 'fast_ocr', { skipTranslation: true });
  assert.equal(parsed1.segments[0].startSec, 1);
  assert.equal(parsed1.segments[0].originalChineseText, '你好，第一集');
  assert.equal(parsed1.segments[1].startSec, 299.5);
  assert.equal(parsed1.segments[1].endSec, 300.04);

  // ep_2 starts at keyframe 299.13 -> cue 2 shifted to 0.37s, cue 3 to 2.87s, cue 4 included at 297.37s
  assert.equal(result.slices[1].cueCount, 3);
  const parsed2 = parseSrtContent(result.slices[1].srtContent, 'fast_ocr', { skipTranslation: true });
  assert.ok(Math.abs(parsed2.segments[0].startSec - 0.37) < 0.02);
  assert.ok(Math.abs(parsed2.segments[1].startSec - 2.87) < 0.02);
  assert.equal(parsed2.segments[1].originalChineseText, '第二集开始');

  // ep_3 starts at keyframe 596.07 -> cue 4 (596.5..598.5) shifted to 0.43s..2.43s
  assert.equal(result.slices[2].cueCount, 1);
  const parsed3 = parseSrtContent(result.slices[2].srtContent, 'fast_ocr', { skipTranslation: true });
  assert.ok(Math.abs(parsed3.segments[0].startSec - 0.43) < 0.02);
  assert.equal(parsed3.segments[0].originalChineseText, '第三集关键帧提前');
});

test('splitSrtContentAcrossEpisodes detects Khmer direct SRT and rejects empty inputs', () => {
  const khmerSrt = [
    '1',
    '00:00:02,000 --> 00:00:04,000',
    'សួស្តីអ្នកទាំងអស់គ្នា',
    '',
    '2',
    '00:05:10,000 --> 00:05:12,000',
    'ភាគទីពីរ',
  ].join('\n');

  const res = splitSrtContentAcrossEpisodes(khmerSrt, [
    { episodeId: 'ep_1', startSec: 0, endSec: 300 },
    { episodeId: 'ep_2', startSec: 300, endSec: 600 },
  ]);
  assert.equal(res.success, true);
  assert.equal(res.isKhmer, true);
  assert.equal(res.slices[0].cueCount, 1);
  assert.equal(res.slices[1].cueCount, 1);

  const emptyRes = splitSrtContentAcrossEpisodes('', [{ episodeId: 'ep_1', startSec: 0, endSec: 300 }]);
  assert.equal(emptyRes.success, false);
});

test('extractLeadingGenderTag parses [ស្រី]/[ប្រុស] variants while preserving SFX and normal text', () => {
  const f1 = extractLeadingGenderTag('[ស្រី] ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');
  assert.equal(f1.hasTag, true);
  assert.equal(f1.gender, 'female');
  assert.equal(f1.khmerVoiceId, 'km-KH-SreymomNeural');
  assert.equal(f1.speaker, 'តួស្រី');
  assert.equal(f1.speakerId, 'spk_female');
  assert.equal(f1.text, 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');

  const m1 = extractLeadingGenderTag('[ប្រុស] Liu Chunhua យើងសួរឯងជាលើកចុងក្រោយ');
  assert.equal(m1.hasTag, true);
  assert.equal(m1.gender, 'male');
  assert.equal(m1.khmerVoiceId, 'km-KH-PisethNeural');
  assert.equal(m1.speaker, 'តួប្រុស');
  assert.equal(m1.speakerId, 'spk_male');
  assert.equal(m1.text, 'Liu Chunhua យើងសួរឯងជាលើកចុងក្រោយ');

  const numbered = extractLeadingGenderTag('【ស្រី ២】: ចាស ខ្ញុំយល់ហើយ');
  assert.equal(numbered.gender, 'female');
  assert.equal(numbered.speaker, 'តួស្រី 2');
  assert.equal(numbered.speakerId, 'spk_female_2');
  assert.equal(numbered.text, 'ចាស ខ្ញុំយល់ហើយ');

  const mixed = extractLeadingGenderTag('[ប្រុស/ស្រី] ពួកយើងទៅជាមួយគ្នា');
  assert.equal(mixed.hasTag, true);
  assert.equal(mixed.gender, null);
  assert.equal(mixed.isMixed, true);
  assert.equal(mixed.text, 'ពួកយើងទៅជាមួយគ្នា');

  // Non-gender SFX bracket must remain untouched
  const sfx = extractLeadingGenderTag('[សើច]');
  assert.equal(sfx.hasTag, false);
  assert.equal(sfx.text, '[សើច]');

  // Normal Khmer word starting with ស្រី without brackets must remain untouched
  const normal = extractLeadingGenderTag('ស្រីស្អាតណាស់');
  assert.equal(normal.hasTag, false);
  assert.equal(normal.text, 'ស្រីស្អាតណាស់');
});

test('parseSrtContent + deduplicateFastOcrCues + reconcileCharacterVoices assign voices from [ស្រី]/[ប្រុស] and strip tags cleanly', () => {
  const genderTaggedSrt = [
    '1',
    '00:00:00,166 --> 00:00:01,300',
    '[ស្រី] ទុករឿងផ្លូវអូនតាមមួយឡែកសិន',
    '',
    '2',
    '00:00:01,466 --> 00:00:04,000',
    '[ស្រី] មកមើលសិន ថាទ្រព្យអ្វីហ្នឹង អាចកប់ក្បួនទាំងអស់បាន',
    '',
    '3',
    '00:00:04,400 --> 00:00:06,766',
    '[ប្រុស] Liu Chunhua យើងសួរឯងជាលើកចុងក្រោយ',
    '',
    '4',
    '00:00:06,800 --> 00:00:09,266',
    '[ប្រុស] ឯងហ៊ានស្បថទេ ថាហិបទាំង 50 នៅមុខឯងនេះ ជាហិបដដែល?',
    '',
    '5',
    '00:00:09,266 --> 00:00:10,866',
    '[ស្រី] ចាស សុទ្ធតែមាស ប្រាក់ និងគ្រឿងអលង្ការ',
    '',
    '6',
    '00:00:11,000 --> 00:00:12,000',
    '[ស្រី] ទៅ!',
    '',
    '7',
    '00:00:12,100 --> 00:00:13,100',
    '[ប្រុស] ទៅ!',
  ].join('\n');

  const parsed = parseSrtContent(genderTaggedSrt, 'fast_ocr', { importMode: 'auto' });
  assert.equal(parsed.success, true);
  assert.equal(parsed.segments.length, 7);
  assert.deepEqual(parsed.genderTagSummary, { totalTagged: 7, femaleCount: 4, maleCount: 3, mixedCount: 0 });

  const deduped = deduplicateFastOcrCues(parsed.segments, 'male');
  assert.equal(deduped.length, 7, 'Adjacent identical lines from different genders must not merge');

  // Cue 1 ([ស្រី]) -> Sreymom, tag stripped from all text fields
  assert.equal(deduped[0].khmerText, 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');
  assert.equal(deduped[0].khmerTranslatedText, 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');
  assert.equal(deduped[0].textKh, 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');
  assert.equal(deduped[0].voiceGender, 'female');
  assert.equal(deduped[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(deduped[0].khmerVoiceId, 'km-KH-SreymomNeural');
  assert.equal(deduped[0].speaker, 'តួស្រី');
  assert.equal(deduped[0].voiceAssignmentSource, 'srt_gender_tag');
  assert.equal(deduped[0].unverifiedSpeaker, false);

  // Cue 3 ([ប្រុស]) -> Piseth, tag stripped cleanly
  assert.equal(deduped[2].khmerText, 'Liu Chunhua យើងសួរឯងជាលើកចុងក្រោយ');
  assert.equal(deduped[2].voiceGender, 'male');
  assert.equal(deduped[2].voiceId, 'km-KH-PisethNeural');
  assert.equal(deduped[2].speaker, 'តួប្រុស');
  assert.equal(deduped[2].unverifiedSpeaker, false);

  // Cue 6 ([ស្រី]) vs Cue 7 ([ប្រុស]) preserved separately
  assert.equal(deduped[5].voiceId, 'km-KH-SreymomNeural');
  assert.equal(deduped[6].voiceId, 'km-KH-PisethNeural');

  // Reconcile must preserve all assigned voices
  const reconciled = reconcileCharacterVoices(deduped, {}).segments;
  assert.equal(reconciled[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(reconciled[2].voiceId, 'km-KH-PisethNeural');
  assert.equal(reconciled[4].voiceId, 'km-KH-SreymomNeural');
});

test('splitSrtContentAcrossEpisodes preserves [ស្រី]/[ប្រុស] tags per episode and does not misdetect Chinese SRT as Khmer', () => {
  const fullTaggedKhmer = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '[ស្រី] ភាគមួយតួស្រី',
    '',
    '2',
    '00:05:05,000 --> 00:05:08,000',
    '[ប្រុស] ភាគពីរតួប្រុស',
  ].join('\n');

  const splitKh = splitSrtContentAcrossEpisodes(fullTaggedKhmer, [
    { episodeId: 'ep_1', startSec: 0, endSec: 300, durationSec: 300 },
    { episodeId: 'ep_2', startSec: 300, endSec: 600, durationSec: 300 },
  ]);
  assert.equal(splitKh.success, true);
  assert.equal(splitKh.isKhmer, true);

  const ep1 = deduplicateFastOcrCues(parseSrtContent(splitKh.slices[0].srtContent).segments, 'male');
  const ep2 = deduplicateFastOcrCues(parseSrtContent(splitKh.slices[1].srtContent).segments, 'male');
  assert.equal(ep1[0].khmerText, 'ភាគមួយតួស្រី');
  assert.equal(ep1[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(ep2[0].khmerText, 'ភាគពីរតួប្រុស');
  assert.equal(ep2[0].voiceId, 'km-KH-PisethNeural');

  // Chinese SRT tagged with [ស្រី] must NOT be misclassified as Khmer
  const taggedChinese = '1\n00:00:01,000 --> 00:00:03,000\n[ស្រី] 你好世界\n';
  const splitZh = splitSrtContentAcrossEpisodes(taggedChinese, [
    { episodeId: 'ep_1', startSec: 0, endSec: 300, durationSec: 300 },
  ]);
  assert.equal(splitZh.success, true);
  assert.equal(splitZh.isKhmer, false);

  const parsedZh = parseSrtContent(splitZh.slices[0].srtContent);
  assert.equal(parsedZh.segments[0].originalChineseText, '你好世界');
  assert.equal(parsedZh.segments[0].khmerText, '');
  assert.equal(parsedZh.segments[0].voiceGender, 'female');
  assert.equal(parsedZh.segments[0].voiceId, 'km-KH-SreymomNeural');
});

test('parseJsonContent and cleanTextForTts strip leading [ស្រី]/[ប្រុស] tags cleanly', () => {
  const jsonRes = parseJsonContent([
    { startSec: 0.5, endSec: 2.0, khmerText: '[ស្រី] សួស្តីបងប្រុស' },
    { startSec: 2.5, endSec: 4.0, khmerText: '[ប្រុស] សួស្តីអូន' },
  ]);
  assert.equal(jsonRes.success, true);
  assert.equal(jsonRes.segments[0].khmerText, 'សួស្តីបងប្រុស');
  assert.equal(jsonRes.segments[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(jsonRes.segments[1].khmerText, 'សួស្តីអូន');
  assert.equal(jsonRes.segments[1].voiceId, 'km-KH-PisethNeural');

  // TTS safety net strips [ស្រី]/[ប្រុស] so Edge TTS never reads tags aloud
  assert.equal(cleanTextForTts('[ស្រី] ទុករឿងផ្លូវអូនតាមមួយឡែកសិន'), 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');
  assert.equal(cleanTextForTts('[ប្រុស] ក្រាបទូលព្រះអង្គ'), 'ក្រាបទូលព្រះអង្គ');
  assert.equal(cleanTextForTts('ស្រីស្អាតណាស់'), 'ស្រីស្អាតណាស់');
});

test('parseGenderCsvContent parses RFC-4180 CSV with quoted timestamps, gender, voice, confidence, and Khmer text', () => {
  const sampleCsv = [
    '\uFEFFcue,part,start,end,gender,voice,median_f0_hz,voiced_frames,confidence,khmer_text',
    '1,part00,"00:00:00,166","00:00:01,300",female,Sreymom,271.3,22,medium,"ទុករឿងផ្លូវអូនតាមមួយឡែកសិន"',
    '2,part00,"00:00:01,466","00:00:04,000",female,Sreymom,206.4,58,medium,"មកមើលសិន, ថាទ្រព្យអ្វីហ្នឹង"',
    '3,part00,"00:00:04,400","00:00:06,766",male,Piseth,108.1,17,high,"Liu Chunhua យើងសួរឯងជាលើកចុងក្រោយ"',
    '7,part00,"00:00:12,900","00:00:13,700",female,Sreymom,179.0,4,low,"បើកវាទៅ"',
  ].join('\r\n');

  assert.equal(parseCsvRows(sampleCsv).length, 5);
  const parsed = parseGenderCsvContent(sampleCsv);
  assert.equal(parsed.success, true);
  assert.equal(parsed.cues.length, 4);
  assert.equal(parsed.hasKhmerText, true);
  assert.deepEqual(parsed.summary, {
    total: 4,
    femaleCount: 3,
    maleCount: 1,
    mixedCount: 0,
    lowConfidenceCount: 1,
    keepOriginalCount: 0,
    keepOriginalAutoMarkedCount: 0,
    mixedCueCount: 0,
    pronounHintCount: 0,
  });

  assert.equal(parsed.cues[0].gender, 'female');
  assert.equal(parsed.cues[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(parsed.cues[1].text, 'មកមើលសិន, ថាទ្រព្យអ្វីហ្នឹង');
  assert.equal(parsed.cues[2].gender, 'male');
  assert.equal(parsed.cues[2].voiceId, 'km-KH-PisethNeural');
  assert.equal(parsed.cues[2].confidenceLevel, 'high');
  assert.equal(parsed.cues[3].confidenceLevel, 'low');
});

test('splitCsvCuesAcrossEpisodes + applyGenderCsvSliceToSegments updates existing scripts in-place and creates scripts for empty episodes', () => {
  const fullCsv = [
    'cue,part,start,end,gender,voice,median_f0_hz,voiced_frames,confidence,khmer_text',
    '1,part00,"00:00:00,166","00:00:01,300",female,Sreymom,271.3,22,high,"ទុករឿងផ្លូវអូនតាមមួយឡែកសិន"',
    '2,part00,"00:00:04,400","00:00:06,766",male,Piseth,108.1,17,low,"Liu Chunhua យើងសួរឯងជាលើកចុងក្រោយ"',
    '3,part01,"00:05:02,000","00:05:04,500",female,Sreymom,240.0,30,high,"ភាគទីពីរតួស្រី"',
  ].join('\n');

  const parsed = parseGenderCsvContent(fullCsv);
  assert.equal(parsed.success, true);

  const slices = splitCsvCuesAcrossEpisodes(parsed.cues, [
    { episodeId: 'ep_1', episodeNumber: 1, startSec: 0, endSec: 300, durationSec: 300 },
    { episodeId: 'ep_2', episodeNumber: 2, startSec: 300, endSec: 600, durationSec: 300 },
  ]);
  assert.equal(slices[0].cueCount, 2);
  assert.equal(slices[1].cueCount, 1);

  // Episode 1 already has existing script (with default male Piseth voices) -> match & patch in-place
  const existingEp1Segs = [
    { id: 1, startSec: 0.17, endSec: 1.3, khmerText: 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន (កែដៃ)', voiceGender: 'male', voiceId: 'km-KH-PisethNeural', audioUrl: '/old1.mp3' },
    { id: 2, startSec: 4.4, endSec: 6.77, khmerText: 'Liu Chunhua យើងសួរឯងជាលើកចុងក្រោយ', voiceGender: 'male', voiceId: 'km-KH-PisethNeural', audioUrl: '/old2.mp3' },
  ];
  const ep1Applied = applyGenderCsvSliceToSegments(existingEp1Segs, slices[0].cues, 'male');
  assert.equal(ep1Applied.mode, 'matched_existing');
  assert.equal(ep1Applied.matchedCount, 2);
  assert.equal(ep1Applied.voiceChangedCount, 1);
  // Cue 1 switched male -> female (Sreymom), explicitly replaced old Khmer text from CSV, invalidated old Piseth audio
  assert.equal(ep1Applied.segments[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(ep1Applied.segments[0].speaker, 'តួស្រី');
  assert.equal(ep1Applied.segments[0].khmerText, 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');
  assert.equal(ep1Applied.segments[0].textKh, 'ទុករឿងផ្លូវអូនតាមមួយឡែកសិន');
  assert.equal(ep1Applied.segments[0].audioUrl, null);
  assert.equal(ep1Applied.segments[0].unverifiedSpeaker, false);
  assert.equal(ep1Applied.replacedCount, 1);
  assert.equal(ep1Applied.audioInvalidatedCount, 1);
  // Cue 2 stayed male (Piseth) AND Khmer text did not change -> existing audioUrl kept, AND flagged low confidence for review
  assert.equal(ep1Applied.segments[1].voiceId, 'km-KH-PisethNeural');
  assert.equal(ep1Applied.segments[1].audioUrl, '/old2.mp3');
  assert.equal(ep1Applied.segments[1].csvConfidenceLevel, 'low');
  assert.equal(ep1Applied.segments[1].unverifiedSpeaker, true);
  assert.equal(ep1Applied.segments[1].reviewNeeded, true);

  // Episode 2 has NO script yet -> imports full Khmer segments from CSV directly (0 Gemini API)
  const ep2Applied = applyGenderCsvSliceToSegments([], slices[1].cues, 'male');
  assert.equal(ep2Applied.mode, 'imported_full');
  assert.equal(ep2Applied.segments.length, 1);
  assert.equal(ep2Applied.segments[0].startSec, 2);
  assert.equal(ep2Applied.segments[0].khmerText, 'ភាគទីពីរតួស្រី');
  assert.equal(ep2Applied.segments[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(ep2Applied.segments[0].voiceAssignmentSource, 'csv_gender_import');
});

test('parseGenderCsvContent recognizes ep_5min header and detects multi-episode vs single-episode CSV', () => {
  const multiEpCsv = [
    'cue,ep_5min,start,end,gender,voice,median_f0_hz,confidence,khmer_text,english_text',
    '1,EP01,"00:00:00,166","00:00:01,300",female,Sreymom,271.3,medium,ទុករឿងផ្នូរដូនតាមួយឡែកសិន,Leave it aside.',
    '150,EP02,"00:05:02,000","00:05:04,500",male,Piseth,118.2,high,ភាគទីពីរ,Episode two.',
    '3028,EP26,"02:06:54,900","02:06:58,466",female,Sreymom,333.3,medium,ចប់រឿង,The end.',
  ].join('\r\n');

  const multiParsed = parseGenderCsvContent(multiEpCsv);
  assert.equal(multiParsed.success, true);
  assert.equal(multiParsed.distinctPartCount, 3);
  assert.equal(multiParsed.cues[0].part, 'EP01');
  assert.equal(multiParsed.cues[2].part, 'EP26');
  assert.equal(isMultiEpisodeGenderCsv(multiParsed, 300), true);

  const singleEpCsv = [
    'cue,ep_5min,start,end,gender,voice,median_f0_hz,confidence,khmer_text',
    '1,EP01,"00:00:00,166","00:00:01,300",female,Sreymom,271.3,medium,ឃ្លាទីមួយ',
    '2,EP01,"00:04:40,000","00:04:42,500",male,Piseth,118.2,high,ឃ្លាទីពីរ',
  ].join('\n');

  const singleParsed = parseGenderCsvContent(singleEpCsv);
  assert.equal(singleParsed.success, true);
  assert.equal(singleParsed.distinctPartCount, 1);
  assert.equal(isMultiEpisodeGenderCsv(singleParsed, 300), false);
});
