'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  formatSrtTimestamp,
  parseSrtContent,
  splitSrtContentAcrossEpisodes,
} = require('../utils/subtitleParser');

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
