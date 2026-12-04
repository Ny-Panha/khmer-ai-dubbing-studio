const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSeriesSummary } = require('../services/episodeService');

function makeEpisode(episodeNumber) {
  const segments = Array.from({ length: 140 }, (_, index) => ({
    id: index + 1,
    startSec: index * 2,
    endSec: index * 2 + 1.5,
    chineseText: `source_${index}`,
    khmerText: `translation_${index}`,
    waveformPeaks: Array(32).fill(index),
  }));
  return {
    id: `ep_${episodeNumber}`,
    episodeNumber,
    title: `Episode ${episodeNumber}`,
    status: 'translated',
    video: { width: 1920, height: 1080, videoPath: `episodes/ep_${episodeNumber}/video.mp4` },
    speakerRegistry: { speaker_1: { name: 'Speaker', voiceId: 'voice_1' } },
    videoClips: [{ id: 'clip_1', start: 0, end: 100 }],
    scriptData: { segments, updatedAt: episodeNumber },
  };
}

test('series summary drops heavy episode fields and stays below 30 KB for 55 episodes', () => {
  const series = {
    id: 'summary_test',
    title: 'Summary Test',
    glossary: { characters: Array.from({ length: 46 }, (_, index) => ({ id: `speaker_${index}`, name: `Speaker ${index}` })) },
    episodes: Array.from({ length: 55 }, (_, index) => makeEpisode(index + 1)),
  };

  const summary = buildSeriesSummary(series, { includeGlossary: false });
  const payload = JSON.stringify({ success: true, series: summary });

  assert.equal(summary.episodes.length, 55);
  assert.ok(Buffer.byteLength(payload) < 30_000);
  for (const episode of summary.episodes) {
    assert.equal(episode.isSummary, true);
    assert.equal(episode.summaryStats.n, 140);
    assert.equal(episode.scriptData.totalSegments, 140);
    assert.equal('segments' in episode.scriptData, false);
    assert.equal('speakerRegistry' in episode, false);
    assert.equal('videoClips' in episode, false);
  }
});
