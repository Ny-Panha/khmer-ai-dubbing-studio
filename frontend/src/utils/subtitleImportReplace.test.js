import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveCanonicalKhmerText,
  normalizeReplacedSegment,
  applyExplicitImportReplacementToSegments,
  normalizeImportReportSummary,
  summarizeUnmatchedReasons,
  buildHonestImportBannerMessage,
  resolveGenderCsvImportTarget,
} from './subtitleImportReplace.js';
import { sanitizeScriptData } from './timelineUtils.js';
import { cancelPendingSeriesSync } from './projectStorage.js';

const EP58_CHINESE = '没事啊都是学长的心意';
const EP58_OLD_KHMER = 'មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង';
const EP58_NEW_KHMER = 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង';

test('EP58 regression: explicit SRT/CSV upload replaces old Khmer text across all aliases with zero stale survival', () => {
  const prevSegments = [
    {
      id: 1,
      segmentId: 1,
      _uid: 'ep58_seg_1',
      startSec: 1.0,
      endSec: 3.5,
      chineseText: EP58_CHINESE,
      originalChineseText: EP58_CHINESE,
      khmer: EP58_OLD_KHMER,
      khmerText: EP58_OLD_KHMER,
      khmerTranslatedText: EP58_OLD_KHMER,
      textKh: EP58_OLD_KHMER,
      compactReviewedText: EP58_OLD_KHMER,
      originalKhmerText: EP58_OLD_KHMER,
      gender: 'female',
      voiceGender: 'female',
      voiceId: 'km-KH-SreymomNeural',
      audioUrl: '/uploads/projects/s1/episodes/ep_58/audio/seg_1.mp3',
      audioPath: 'audio/seg_1.mp3',
      audioFile: 'seg_1.mp3',
      audioGenerated: true,
      audioOutdated: false,
    },
    {
      id: 2,
      segmentId: 2,
      _uid: 'ep58_seg_2',
      startSec: 4.0,
      endSec: 6.0,
      chineseText: '谢谢你',
      khmer: 'អរគុណអ្នក',
      khmerText: 'អរគុណអ្នក',
      khmerTranslatedText: 'អរគុណអ្នក',
      textKh: 'អរគុណអ្នក',
      gender: 'male',
      voiceGender: 'male',
      voiceId: 'km-KH-PisethNeural',
      audioUrl: '/uploads/projects/s1/episodes/ep_58/audio/seg_2.mp3',
      audioPath: 'audio/seg_2.mp3',
      audioFile: 'seg_2.mp3',
      audioGenerated: true,
      audioOutdated: false,
    },
  ];

  // Simulate backend response after uploading Khmer SRT + boy/girl CSV:
  // Clip 1 has new Khmer text + updated male/female voice; Clip 2 is unchanged.
  const incomingSegments = [
    {
      id: 1,
      segmentId: 1,
      _uid: 'ep58_seg_1',
      startSec: 1.0,
      endSec: 3.5,
      chineseText: EP58_CHINESE,
      khmerText: EP58_NEW_KHMER,
      // Simulate a stale alias accidentally present on incoming payload
      khmerTranslatedText: EP58_OLD_KHMER,
      gender: 'male',
      voiceGender: 'male',
      voiceId: 'km-KH-PisethNeural',
      voiceAssignmentSource: 'csv_gender_import',
    },
    {
      id: 2,
      segmentId: 2,
      _uid: 'ep58_seg_2',
      startSec: 4.0,
      endSec: 6.0,
      chineseText: '谢谢你',
      khmerText: 'អរគុណអ្នក',
      khmerTranslatedText: 'អរគុណអ្នក',
      khmer: 'អរគុណអ្នក',
      textKh: 'អរគុណអ្នក',
      gender: 'male',
      voiceGender: 'male',
      voiceId: 'km-KH-PisethNeural',
      audioUrl: '/uploads/projects/s1/episodes/ep_58/audio/seg_2.mp3',
      audioPath: 'audio/seg_2.mp3',
      audioFile: 'seg_2.mp3',
      audioGenerated: true,
      audioOutdated: false,
    },
  ];

  const result = applyExplicitImportReplacementToSegments(prevSegments, incomingSegments);

  assert.equal(result.matchedCount, 2);
  assert.equal(result.replacedCount, 1);
  assert.equal(result.voiceChangedCount, 1);
  assert.equal(result.audioInvalidatedCount, 1);
  assert.equal(result.hasAnyAudioInvalidated, true);

  const clip1 = result.segments[0];
  assert.equal(resolveCanonicalKhmerText(clip1), EP58_NEW_KHMER);
  assert.equal(clip1.khmer, EP58_NEW_KHMER);
  assert.equal(clip1.khmerText, EP58_NEW_KHMER);
  assert.equal(clip1.khmerTranslatedText, EP58_NEW_KHMER);
  assert.equal(clip1.textKh, EP58_NEW_KHMER);
  assert.equal(clip1.compactReviewedText, null);
  assert.equal(clip1.originalKhmerText, null);
  // Boy/girl + voice applied together
  assert.equal(clip1.voiceGender, 'male');
  assert.equal(clip1.voiceId, 'km-KH-PisethNeural');
  // Changed clip's old voice is invalidated
  assert.equal(clip1.audioOutdated, true);
  assert.equal(clip1.audioGenerated, false);
  assert.equal(clip1.audioUrl, null);
  assert.equal(clip1.audioPath, null);
  assert.equal(clip1.audioFile, null);

  // Unchanged clip keeps its existing generated voice
  const clip2 = result.segments[1];
  assert.equal(resolveCanonicalKhmerText(clip2), 'អរគុណអ្នក');
  assert.equal(clip2.audioOutdated, false);
  assert.equal(clip2.audioGenerated, true);
  assert.equal(clip2.audioUrl, '/uploads/projects/s1/episodes/ep_58/audio/seg_2.mp3');
  assert.equal(clip2.audioPath, 'audio/seg_2.mp3');

  // Re-sanitizing through sanitizeScriptData (as done on reload/reopen) preserves new text across all aliases
  const sanitized = sanitizeScriptData({ segments: result.segments, updatedAt: Date.now() });
  assert.equal(sanitized.segments[0].khmer, EP58_NEW_KHMER);
  assert.equal(sanitized.segments[0].khmerText, EP58_NEW_KHMER);
  assert.equal(sanitized.segments[0].khmerTranslatedText, EP58_NEW_KHMER);
  assert.equal(sanitized.segments[0].textKh, EP58_NEW_KHMER);
});

test('normalizeReplacedSegment explicitly clears old Khmer text when overwritten with new text', () => {
  const seg = {
    id: 1,
    khmer: EP58_OLD_KHMER,
    khmerText: EP58_OLD_KHMER,
    khmerTranslatedText: EP58_OLD_KHMER,
    textKh: EP58_OLD_KHMER,
  };
  const replaced = normalizeReplacedSegment(seg, EP58_NEW_KHMER);
  assert.equal(replaced.khmer, EP58_NEW_KHMER);
  assert.equal(replaced.khmerText, EP58_NEW_KHMER);
  assert.equal(replaced.khmerTranslatedText, EP58_NEW_KHMER);
  assert.equal(replaced.textKh, EP58_NEW_KHMER);
});

test('honest partial-match reporting surfaces matched/replaced counts and unmatched reasons (never silent 24/150)', () => {
  const apiRes = {
    success: true,
    totalEpisodes: 150,
    updatedCount: 24,
    matchedEpisodesCount: 24,
    unmatchedCount: 126,
    replacedCount: 312,
    totalReplacedClips: 312,
    audioInvalidatedCount: 140,
    genderCsvSummary: {
      femaleCount: 180,
      maleCount: 132,
      lowConfidenceCount: 5,
    },
    unmatchedEpisodes: [
      { episodeId: 'ep_25', episodeNumber: 25, title: 'EP25', reasonCode: 'OUT_OF_CSV_RANGE', reason: 'CSV timestamps end at 01:58:00 before EP25 starts' },
      { episodeId: 'ep_26', episodeNumber: 26, title: 'EP26', reasonCode: 'OUT_OF_CSV_RANGE', reason: 'CSV timestamps end at 01:58:00 before EP25 starts' },
      { episodeId: 'ep_58', episodeNumber: 58, title: 'EP58', reasonCode: 'NO_PART_MATCH', reason: 'No rows with part=EP58 in CSV' },
    ],
  };

  const report = normalizeImportReportSummary(apiRes, 150);
  assert.equal(report.matchedEpisodes, 24);
  assert.equal(report.totalEpisodes, 150);
  assert.equal(report.unmatchedEpisodesCount, 126);
  assert.equal(report.replacedClips, 312);
  assert.equal(report.audioInvalidatedClips, 140);
  assert.equal(report.unmatchedEpisodes.length, 3);
  assert.equal(report.unmatchedEpisodes[0].reasonCode, 'OUT_OF_CSV_RANGE');

  const grouped = summarizeUnmatchedReasons(report.unmatchedEpisodes);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].count, 2);
  assert.deepEqual(grouped[0].sampleLabels, ['EP25', 'EP26']);
  assert.equal(grouped[1].count, 1);
  assert.deepEqual(grouped[1].sampleLabels, ['EP58']);

  const banner = buildHonestImportBannerMessage(report, 'gender_csv');
  assert.ok(banner.includes('24/150'), `Expected matched/total in banner, got: ${banner}`);
  assert.ok(banner.includes('312'), `Expected replaced clips count in banner, got: ${banner}`);
  assert.ok(banner.includes('126'), `Expected unmatched count in banner, got: ${banner}`);
  assert.ok(banner.includes('CSV timestamps end at 01:58:00'), `Expected exact unmatched reason in banner, got: ${banner}`);
});

test('cancelPendingSeriesSync purges queued sessionStorage and localStorage pending writes for imported episodes', () => {
  const sessionStore = new Map();
  const localStore = new Map();

  const makeStorage = (map) => ({
    get length() { return map.size; },
    key(idx) { return Array.from(map.keys())[idx] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  });

  const prevSession = globalThis.sessionStorage;
  const prevLocal = globalThis.localStorage;
  globalThis.sessionStorage = makeStorage(sessionStore);
  globalThis.localStorage = makeStorage(localStore);

  try {
    const ep58Key = `KHMER_PENDING_EPISODE_SYNC:${JSON.stringify(['series_1', 'ep_58'])}`;
    const ep59Key = `KHMER_PENDING_EPISODE_SYNC:${JSON.stringify(['series_1', 'ep_59'])}`;
    sessionStore.set(ep58Key, JSON.stringify({ id: 'series_1', episodes: [{ id: 'ep_58', scriptData: { segments: [{ khmerText: EP58_OLD_KHMER }] } }] }));
    sessionStore.set(ep59Key, JSON.stringify({ id: 'series_1', episodes: [{ id: 'ep_59' }] }));
    localStore.set('KHMER_AI_PENDING_TIMELINE_WRITES', JSON.stringify({
      'series_1::ep_58': { seriesId: 'series_1', episodeId: 'ep_58', updatedAt: 100 },
      'series_1::ep_59': { seriesId: 'series_1', episodeId: 'ep_59', updatedAt: 100 },
    }));

    cancelPendingSeriesSync('series_1', ['ep_58']);

    assert.equal(sessionStore.has(ep58Key), false, 'ep_58 pending sync should be purged');
    assert.equal(sessionStore.has(ep59Key), true, 'unrelated ep_59 pending sync should remain');
    const remainingPending = JSON.parse(localStore.get('KHMER_AI_PENDING_TIMELINE_WRITES'));
    assert.equal(Boolean(remainingPending['series_1::ep_58']), false);
    assert.equal(Boolean(remainingPending['series_1::ep_59']), true);
  } finally {
    globalThis.sessionStorage = prevSession;
    globalThis.localStorage = prevLocal;
  }
});

test('resolveGenderCsvImportTarget honors selected subset (EP58..EP150) and disables autoExpandFullCsv', () => {
  const episodes = Array.from({ length: 150 }, (_, idx) => ({
    id: `ep_${idx + 1}`,
    episodeNumber: idx + 1,
  }));
  const selectedEp58To150 = new Set(
    episodes.slice(57).map((ep) => ep.id)
  );

  const subsetTarget = resolveGenderCsvImportTarget(episodes, selectedEp58To150);
  assert.equal(subsetTarget.autoExpandFullCsv, false);
  assert.equal(subsetTarget.episodeIds.length, 93);
  assert.equal(subsetTarget.episodeIds[0], 'ep_58');
  assert.equal(subsetTarget.episodeIds[subsetTarget.episodeIds.length - 1], 'ep_150');
  assert.equal(subsetTarget.episodeIds.includes('ep_1'), false);
  assert.equal(subsetTarget.episodeIds.includes('ep_57'), false);

  // All selected -> episodeIds: null
  const allSelected = new Set(episodes.map((ep) => ep.id));
  assert.deepEqual(resolveGenderCsvImportTarget(episodes, allSelected), {
    episodeIds: null,
    autoExpandFullCsv: false,
  });

  // None selected -> episodeIds: null
  assert.deepEqual(resolveGenderCsvImportTarget(episodes, new Set()), {
    episodeIds: null,
    autoExpandFullCsv: false,
  });
});
