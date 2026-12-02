const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

async function loadMergeEngine() {
  const modPath = path.resolve(__dirname, '../../frontend/src/utils/batchSrtMerge.js');
  return await import(pathToFileURL(modPath).href);
}

function makeMockEpisode(epNum, cues) {
  return {
    id: `ep_${epNum}`,
    episodeNumber: epNum,
    title: `ភាគទី ${epNum}`,
    generationMode: 'ocr_only',
    status: 'ocr_ready',
    scriptData: {
      ocrOnly: true,
      source: 'ocr_only_srt',
      segments: cues.map((c, idx) => ({
        id: idx + 1,
        segmentId: idx + 1,
        startSec: c.startSec,
        endSec: c.endSec,
        originalChineseText: c.zh,
        chineseText: c.zh,
        khmerTranslatedText: '',
        khmerText: '',
        voiceGender: c.gender || 'male',
        gender: c.gender || 'male',
        voiceId: (c.gender || 'male') === 'female' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural',
        khmerVoiceId: (c.gender || 'male') === 'female' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural',
        speaker: (c.gender || 'male') === 'female' ? 'តួស្រី 1' : 'តួប្រុស 1',
      })),
    },
  };
}

test('buildMergedEpisodeGroups merges 24 episodes into 1 single All group or chunks of 5', async () => {
  const m = await loadMergeEngine();
  const eps = [];
  for (let n = 6; n <= 29; n++) {
    eps.push(makeMockEpisode(n, [
      { startSec: 1.0, endSec: 2.5, zh: `第${n}集第一句`, gender: 'male' },
      { startSec: 3.0, endSec: 5.0, zh: `第${n}集第二句`, gender: 'female' },
    ]));
  }

  const allGroups = m.buildMergedEpisodeGroups(eps, 'all');
  assert.equal(allGroups.length, 1);
  assert.equal(allGroups[0].episodeCount, 24);
  assert.equal(allGroups[0].totalCues, 48);
  assert.equal(allGroups[0].rangeLabel, 'EP6–EP29');
  assert.match(allGroups[0].mergedSrt, /=== EP6 ===/);
  assert.match(allGroups[0].mergedSrt, /=== EP29 ===/);

  const groupsOf5 = m.buildMergedEpisodeGroups(eps, 5);
  assert.equal(groupsOf5.length, 5);
  assert.equal(groupsOf5[0].rangeLabel, 'EP6–EP10');
  assert.equal(groupsOf5[4].rangeLabel, 'EP26–EP29');
});

test('buildBatchMergePrompt supports full Copy All body and short Upload-File prompt', async () => {
  const m = await loadMergeEngine();
  const eps = [
    makeMockEpisode(6, [{ startSec: 1.4, endSec: 2.9, zh: '你们两派私斗内讧', gender: 'male' }]),
    makeMockEpisode(7, [{ startSec: 0.8, endSec: 2.2, zh: '我一定会保护妹妹', gender: 'female' }]),
  ];
  const [group] = m.buildMergedEpisodeGroups(eps, 'all');

  const fullPrompt = m.buildBatchMergePrompt(group, {
    seriesTitle: 'ឆ្លងភពដើម្បីការពារប្អូនស្រី',
    includeSrtBody: true,
  });
  assert.match(fullPrompt, /=== EP6 ===/);
  assert.match(fullPrompt, /=== EP7 ===/);
  assert.match(fullPrompt, /你们两派私斗内讧/);

  const uploadPrompt = m.buildBatchMergePrompt(group, {
    seriesTitle: 'ឆ្លងភពដើម្បីការពារប្អូនស្រី',
    includeSrtBody: false,
  });
  assert.match(uploadPrompt, /Upload File \.srt/);
  assert.doesNotMatch(uploadPrompt, /你们两派私斗内讧/);
});

test('parseMergedEpisodesImport auto-splits === EP# === markers and preserves Male/Female voices 1:1', async () => {
  const m = await loadMergeEngine();
  const eps = [
    makeMockEpisode(6, [
      { startSec: 1.4, endSec: 2.97, zh: '你们两派私斗内讧', gender: 'male' },
      { startSec: 3.0, endSec: 5.4, zh: '在市区造成巨大伤亡', gender: 'female' },
    ]),
    makeMockEpisode(7, [
      { startSec: 0.5, endSec: 2.1, zh: '哥哥我怕', gender: 'female' },
      { startSec: 2.2, endSec: 4.0, zh: '别怕有哥哥在', gender: 'male' },
    ]),
    makeMockEpisode(8, [
      { startSec: 1.0, endSec: 3.0, zh: '准备行动', gender: 'male' },
    ]),
  ];

  const chatGptReply = [
    'នេះជាការបកប្រែ៖',
    '```srt',
    '=== EP6 ===',
    '1',
    '00:00:01,400 --> 00:00:02,970',
    'ពួកអ្នកទាំងពីរបក្សប្រយុទ្ធគ្នាឯង',
    '',
    '2',
    '00:00:03,000 --> 00:00:05,400',
    'បណ្ដាលឱ្យមានអ្នកស្លាប់និងរបួសច្រើន',
    '',
    '### EP 7',
    '1',
    '00:00:00,500 --> 00:00:02,100',
    'បងប្រុស អូនខ្លាចណាស់',
    '',
    '2',
    '00:00:02,200 --> 00:00:04,000',
    'កុំខ្លាច មានបងនៅទីនេះហើយ',
    '',
    '**ភាគទី 8**',
    '1',
    '00:00:01,000 --> 00:00:03,000',
    'ត្រៀមខ្លួនចេញដំណើរ',
    '```',
  ].join('\n');

  const res = m.parseMergedEpisodesImport(chatGptReply, eps);
  assert.equal(res.strategyUsed, 'markers');
  assert.equal(res.totalMatchedEpisodes, 3);
  assert.equal(res.completeEpisodesCount, 3);
  assert.equal(res.totalMatchedCues, 5);

  const [group] = m.buildMergedEpisodeGroups(eps, 'all');
  const ep6Segments = m.buildMergedEpisodeSegmentsForSave(group.episodes[0], res.matchedByEpId.ep_6);
  assert.equal(ep6Segments[0].khmerText, 'ពួកអ្នកទាំងពីរបក្សប្រយុទ្ធគ្នាឯង');
  assert.equal(ep6Segments[0].voiceId, 'km-KH-PisethNeural');
  assert.equal(ep6Segments[1].khmerText, 'បណ្ដាលឱ្យមានអ្នកស្លាប់និងរបួសច្រើន');
  assert.equal(ep6Segments[1].voiceId, 'km-KH-SreymomNeural');

  const ep7Segments = m.buildMergedEpisodeSegmentsForSave(group.episodes[1], res.matchedByEpId.ep_7);
  assert.equal(ep7Segments[0].khmerText, 'បងប្រុស អូនខ្លាចណាស់');
  assert.equal(ep7Segments[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(ep7Segments[1].voiceId, 'km-KH-PisethNeural');
});

test('parseMergedEpisodesImport falls back cleanly via timestamp reset or filename when markers are stripped', async () => {
  const m = await loadMergeEngine();
  const eps = [
    makeMockEpisode(6, [
      { startSec: 1.0, endSec: 2.5, zh: '第一句', gender: 'male' },
      { startSec: 62.0, endSec: 65.0, zh: '第二句', gender: 'male' },
    ]),
    makeMockEpisode(7, [
      { startSec: 1.2, endSec: 3.0, zh: '第七集第一句', gender: 'female' },
    ]),
  ];

  // No === EP# === headers — timestamp resets from 62s back to 1.2s
  const flatNoMarkers = [
    '1',
    '00:00:01,000 --> 00:00:02,500',
    'ឃ្លាទីមួយភាគប្រាំមួយ',
    '',
    '2',
    '00:01:02,000 --> 00:01:05,000',
    'ឃ្លាទីពីរភាគប្រាំមួយ',
    '',
    '1',
    '00:00:01,200 --> 00:00:03,000',
    'ឃ្លាទីមួយភាគប្រាំពីរ',
  ].join('\n');

  const tsRes = m.parseMergedEpisodesImport(flatNoMarkers, eps);
  assert.equal(tsRes.strategyUsed, 'timestamp_resets');
  assert.equal(tsRes.completeEpisodesCount, 2);
  assert.equal(tsRes.matchedByEpId.ep_6[2], 'ឃ្លាទីពីរភាគប្រាំមួយ');
  assert.equal(tsRes.matchedByEpId.ep_7[1], 'ឃ្លាទីមួយភាគប្រាំពីរ');

  // Filename fallback for multi-file upload (e.g. EP7_khmer.srt)
  const singleFile = '1\n00:00:01,200 --> 00:00:03,000\nភាគប្រាំពីរពី File';
  const fileRes = m.parseMergedEpisodesImport(singleFile, eps, { fileName: 'EP7_khmer.srt' });
  assert.equal(fileRes.strategyUsed, 'filename');
  assert.equal(fileRes.matchedByEpId.ep_7[1], 'ភាគប្រាំពីរពី File');
});

test('mergeAccumulatedEpisodeTranslations accumulates multi-turn pastes without losing earlier episodes', async () => {
  const m = await loadMergeEngine();
  const acc1 = m.mergeAccumulatedEpisodeTranslations({}, { ep_6: { 1: 'ឃ្លា ៦' } });
  const acc2 = m.mergeAccumulatedEpisodeTranslations(acc1, { ep_7: { 1: 'ឃ្លា ៧' } });
  assert.equal(acc2.ep_6[1], 'ឃ្លា ៦');
  assert.equal(acc2.ep_7[1], 'ឃ្លា ៧');
});
