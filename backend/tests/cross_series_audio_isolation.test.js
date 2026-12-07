const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isAudioRefForEpisode } = require('../services/episode/episodeAudioPreserve');
const { applySafeDiskHydration } = require('../services/episode/episodeHydration');
const { hydrateEpisodeSegmentAudio } = require('../services/episode/episodeAudioRelink');
const { syncSeriesMetadataSafely } = require('../services/episode/episodeSync');
const { readEpisodeMetadataAsync } = require('../services/episode/episodeStorageAsync');
const { resolveMediaFile, resolveMediaFileAsync, uploadsDir } = require('../utils/pathUtils');
const {
  getSeparationCacheDir,
  getScopedSeparationKey,
  getSeparationProgress,
  killSeparationJob,
} = require('../services/audioSeparationService');

test('Cross-series ep_1 isolation across episode refs, hydration, sync, path lookup, and Demucs cache', async (t) => {
  await t.test('1. isAudioRefForEpisode validates both seriesId (/projects/...) and episodeId (/episodes/...)', () => {
    assert.equal(
      isAudioRefForEpisode('/uploads/projects/series_A/episodes/ep_1/audio/ep_1_narration_khmer.mp3', 'ep_1', 'series_A'),
      true
    );
    assert.equal(
      isAudioRefForEpisode('/uploads/projects/series_A/episodes/ep_1/audio/ep_1_narration_khmer.mp3', 'ep_1', 'series_B'),
      false
    );
    assert.equal(
      isAudioRefForEpisode('E:\\uploads\\projects\\series_A\\episodes\\ep_1\\audio\\ep_1_narration_khmer.mp3', 'ep_1', 'series_B'),
      false
    );
    assert.equal(
      isAudioRefForEpisode('/uploads/projects/%E4%B8%83%E9%9B%B6/episodes/ep_1/audio/ep_1_narration_khmer.mp3', 'ep_1', '七零'),
      true
    );
    assert.equal(
      isAudioRefForEpisode('/uploads/projects/series_A/episodes/ep_2/audio/ep_2_narration_khmer.mp3', 'ep_1', 'series_A'),
      false
    );
  });

  await t.test('2. applySafeDiskHydration & hydrateEpisodeSegmentAudio quarantine cross-series ep_1 audio & variants', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross_series_hyd_'));
    const projectsDir = path.join(tmpRoot, 'projects');
    const seriesBDir = path.join(projectsDir, 'series_B');
    const ep1AudioB = path.join(seriesBDir, 'episodes', 'ep_1', 'audio');
    const ep1AudioA = path.join(projectsDir, 'series_A', 'episodes', 'ep_1', 'audio');
    fs.mkdirSync(ep1AudioB, { recursive: true });
    fs.mkdirSync(ep1AudioA, { recursive: true });

    const leakedMp3 = path.join(ep1AudioA, 'ep_ep_1_seg_1_km-KH-PisethNeural_voice_12345678.mp3');
    fs.writeFileSync(leakedMp3, Buffer.alloc(1500, 0x11));

    try {
      const ep = {
        id: 'ep_1',
        fullAudioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_1_narration_khmer.mp3',
        fullAudioPath: path.join(ep1AudioA, 'ep_1_narration_khmer.mp3'),
        audioGenerated: true,
        bgmAudioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/bgm.wav',
        videoClips: [
          { id: 'c1', videoUrl: '/uploads/projects/series_A/episodes/ep_1/video/S01E01.mp4' },
          { id: 'c2', videoUrl: '/uploads/projects/series_B/episodes/ep_1/video/S01E01.mp4' },
        ],
        scriptData: {
          segments: [
            {
              id: 1,
              khmerText: 'សួស្តី',
              audioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_1_km-KH-PisethNeural_voice_12345678.mp3',
              audioPath: leakedMp3,
              audioFile: 'ep_ep_1_seg_1_km-KH-PisethNeural_voice_12345678.mp3',
              audioGenerated: true,
              ttsStatus: 'ready',
              voiceAudioVariants: {
                'km-KH-PisethNeural': {
                  audioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_1_km-KH-PisethNeural_voice_12345678.mp3',
                  audioPath: leakedMp3,
                },
              },
            },
          ],
        },
      };

      const mutated = applySafeDiskHydration(ep, 'series_B', seriesBDir, projectsDir);
      assert.equal(mutated, true);
      assert.equal(ep.fullAudioUrl, null);
      assert.equal(ep.fullAudioPath, null);
      assert.equal(ep.audioGenerated, false);
      assert.equal(ep.bgmAudioUrl, null);
      assert.equal(ep.videoClips.length, 1);
      assert.equal(ep.videoClips[0].id, 'c2');
      assert.equal(ep.scriptData.segments[0].audioUrl, null);
      assert.equal(ep.scriptData.segments[0].audioPath, null);
      assert.equal(ep.scriptData.segments[0].audioFile, null);
      assert.deepEqual(ep.scriptData.segments[0].voiceAudioVariants, {});
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await t.test('3. syncSeriesMetadataSafely rejects incoming & disk cross-series ep_1 audio pointers', async () => {
    const tmpProjects = fs.mkdtempSync(path.join(os.tmpdir(), 'cross_series_sync_'));
    const seriesBDir = path.join(tmpProjects, 'series_B');
    fs.mkdirSync(seriesBDir, { recursive: true });
    fs.writeFileSync(
      path.join(seriesBDir, 'series.json'),
      JSON.stringify({
        id: 'series_B',
        title: 'Series B',
        episodes: [
          {
            id: 'ep_1',
            fullAudioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_1_narration_khmer.mp3',
            scriptData: { updatedAt: 1000, segments: [] },
          },
        ],
      })
    );
    try {
      const ok = await syncSeriesMetadataSafely(
        'series_B',
        {
          id: 'series_B',
          episodes: [
            {
              id: 'ep_1',
              fullAudioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_1_narration_khmer.mp3',
              bgmAudioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/no_vocals.wav',
              scriptData: {
                updatedAt: 2000,
                segments: [
                  {
                    id: 1,
                    khmerText: 'តេស្ត',
                    audioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_1.mp3',
                    ttsStatus: 'ready',
                  },
                ],
              },
            },
          ],
        },
        { projectsDir: tmpProjects }
      );

      assert.ok(ok);
      const epAfter = await readEpisodeMetadataAsync('series_B', 'ep_1', { projectsDir: tmpProjects });
      assert.ok(epAfter);
      assert.equal(epAfter.fullAudioUrl ?? null, null);
      assert.equal(epAfter.bgmAudioUrl ?? null, null);
      assert.equal(epAfter.scriptData.segments[0].audioUrl ?? null, null);
      assert.equal(epAfter.scriptData.segments[0].ttsStatus, 'pending');
    } finally {
      fs.rmSync(tmpProjects, { recursive: true, force: true });
    }
  });

  await t.test('4. resolveMediaFile/Async never serves series_A ep_1_narration_khmer.mp3 under series_B URL', async () => {
    const sA = `tmp_iso_a_${Date.now()}`;
    const sB = `tmp_iso_b_${Date.now()}`;
    const dirA = path.join(uploadsDir, 'projects', sA, 'episodes', 'ep_1', 'audio');
    const dirB = path.join(uploadsDir, 'projects', sB, 'episodes', 'ep_1', 'audio');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const mp3A = path.join(dirA, 'ep_1_narration_khmer.mp3');
    fs.writeFileSync(mp3A, Buffer.from('series-a-audio'));

    try {
      const missingBUrl = `/uploads/projects/${sB}/episodes/ep_1/audio/ep_1_narration_khmer.mp3`;
      assert.equal(resolveMediaFile(missingBUrl), null);
      assert.equal(await resolveMediaFileAsync(missingBUrl), null);

      const validAUrl = `/uploads/projects/${sA}/episodes/ep_1/audio/ep_1_narration_khmer.mp3`;
      assert.equal(path.resolve(resolveMediaFile(validAUrl)), path.resolve(mp3A));
      assert.equal(path.resolve(await resolveMediaFileAsync(validAUrl)), path.resolve(mp3A));
    } finally {
      fs.rmSync(path.join(uploadsDir, 'projects', sA), { recursive: true, force: true });
      fs.rmSync(path.join(uploadsDir, 'projects', sB), { recursive: true, force: true });
    }
  });

  await t.test('5. Demucs Clean BGM cache dir and keys stay strictly isolated per seriesId even for identical S01E01.mp4 bytes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross_series_sep_'));
    const vidA = path.join(tmpRoot, 'projects', 'series_A', 'episodes', 'ep_1', 'video', 'S01E01.mp4');
    const vidB = path.join(tmpRoot, 'projects', 'series_B', 'episodes', 'ep_1', 'video', 'S01E01.mp4');
    fs.mkdirSync(path.dirname(vidA), { recursive: true });
    fs.mkdirSync(path.dirname(vidB), { recursive: true });
    const identicalBytes = Buffer.alloc(1024 * 70, 0x55);
    fs.writeFileSync(vidA, identicalBytes);
    fs.writeFileSync(vidB, identicalBytes);

    try {
      const cacheA = getSeparationCacheDir(vidA, 'htdemucs_subtitle_hybrid_v3', { seriesId: 'series_A' });
      const cacheB = getSeparationCacheDir(vidB, 'htdemucs_subtitle_hybrid_v3', { seriesId: 'series_B' });
      assert.notEqual(cacheA, cacheB);

      const cacheAFromPath = getSeparationCacheDir(vidA, 'htdemucs_subtitle_hybrid_v3');
      const cacheBFromPath = getSeparationCacheDir(vidB, 'htdemucs_subtitle_hybrid_v3');
      assert.notEqual(cacheAFromPath, cacheBFromPath);

      assert.notEqual(
        getScopedSeparationKey(vidA),
        getScopedSeparationKey(vidB)
      );
      assert.equal(getSeparationProgress('S01E01.mp4', { seriesId: 'series_B', episodeId: 'ep_1' }), null);
      assert.equal(killSeparationJob('').success, false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await t.test('6. hydrateEpisodeSegmentAudio strips cross-series audioPath while keeping module import clean', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross_series_rel_'));
    const seriesBDir = path.join(tmpRoot, 'projects', 'series_B');
    const ep1AudioB = path.join(seriesBDir, 'episodes', 'ep_1', 'audio');
    const ep1AudioA = path.join(tmpRoot, 'projects', 'series_A', 'episodes', 'ep_1', 'audio');
    fs.mkdirSync(ep1AudioB, { recursive: true });
    fs.mkdirSync(ep1AudioA, { recursive: true });
    const mp3A = path.join(ep1AudioA, 'ep_ep_1_seg_2_voice.mp3');
    fs.writeFileSync(mp3A, Buffer.alloc(1000, 0x22));

    try {
      const ep = {
        id: 'ep_1',
        scriptData: {
          segments: [
            {
              id: 2,
              khmerText: 'ចា៎',
              audioPath: mp3A,
              audioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_2_voice.mp3',
              audioFile: 'ep_ep_1_seg_2_voice.mp3',
              ttsStatus: 'ready',
            },
          ],
        },
      };
      const mutated = hydrateEpisodeSegmentAudio(ep, 'series_B', seriesBDir);
      assert.equal(mutated, true);
      assert.equal(ep.scriptData.segments[0].audioUrl, null);
      assert.equal(ep.scriptData.segments[0].audioPath, null);
      assert.equal(ep.scriptData.segments[0].ttsStatus, 'pending');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
