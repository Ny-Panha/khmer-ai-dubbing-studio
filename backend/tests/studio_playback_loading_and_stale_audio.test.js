const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { persistEpisodeScriptData } = require('../services/episode/episodeScriptPersist');
const { hydrateEpisodeSegmentAudio } = require('../services/episode/episodeAudioRelink');
const { applySafeDiskHydration } = require('../services/episode/episodeHydration');
const {
  computeSegmentTextSha256,
  preserveSegmentAudioFromDisk,
} = require('../services/episode/episodeAudioPreserve');
const { syncSeriesMetadataSafely } = require('../services/episode/episodeSync');
const { saveSeriesMetadata, getSeriesMetadata } = require('../services/episode/episodeStorage');

function makeTempProjectsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kads_playback_stale_test_'));
}

function seedVoicedEpisode(projectsDir, seriesId, episodeId, opts = {}) {
  const seriesDir = path.join(projectsDir, seriesId);
  const audioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });

  const oldText1 = 'សួស្តី បងប្រុស';
  const oldText2 = 'តើបងទៅណា?';
  const hash1 = computeSegmentTextSha256(oldText1);
  const hash2 = computeSegmentTextSha256(oldText2);

  const mp3File1 = `ep_${episodeId}_seg_1_km-KH-SreymomNeural_voice_11111111.mp3`;
  const mp3File2 = `ep_${episodeId}_seg_2_km-KH-PisethNeural_voice_22222222.mp3`;
  const masterFile = `${episodeId}_narration_khmer.mp3`;

  const mp3Path1 = path.join(audioDir, mp3File1);
  const mp3Path2 = path.join(audioDir, mp3File2);
  const masterPath = path.join(audioDir, masterFile);

  fs.writeFileSync(mp3Path1, Buffer.from('FAKE_MP3_OLD_1'));
  fs.writeFileSync(mp3Path2, Buffer.from('FAKE_MP3_OLD_2'));
  fs.writeFileSync(masterPath, Buffer.from('FAKE_MASTER_NARRATION'));

  fs.writeFileSync(
    mp3Path1.replace(/\.mp3$/i, '.json'),
    JSON.stringify({
      textHash: hash1,
      text: oldText1,
      voiceId: 'km-KH-SreymomNeural',
      actualVoiceId: 'km-KH-SreymomNeural',
      audioDurationSec: 1.4,
      appliedSpeed: 1,
      timestamp: 1000,
    })
  );
  fs.writeFileSync(
    mp3Path2.replace(/\.mp3$/i, '.json'),
    JSON.stringify({
      textHash: hash2,
      text: oldText2,
      voiceId: 'km-KH-PisethNeural',
      actualVoiceId: 'km-KH-PisethNeural',
      audioDurationSec: 1.2,
      appliedSpeed: 1,
      timestamp: 1000,
    })
  );

  const segments = [
    {
      id: 1,
      segmentId: 1,
      startSec: 1.0,
      endSec: 2.5,
      khmer: oldText1,
      khmerText: oldText1,
      khmerTranslatedText: oldText1,
      voiceId: 'km-KH-SreymomNeural',
      audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${mp3File1}`,
      audioPath: mp3Path1,
      audioFile: mp3File1,
      textHash: hash1,
      ttsStatus: 'ready',
      audioGenerated: true,
      audioOutdated: false,
      audioDurationSec: 1.4,
      finalAudioDuration: 1.4,
    },
    {
      id: 2,
      segmentId: 2,
      startSec: 3.0,
      endSec: 4.5,
      khmer: oldText2,
      khmerText: oldText2,
      khmerTranslatedText: oldText2,
      voiceId: 'km-KH-PisethNeural',
      audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${mp3File2}`,
      audioPath: mp3Path2,
      audioFile: mp3File2,
      textHash: hash2,
      ttsStatus: 'ready',
      audioGenerated: true,
      audioOutdated: false,
      audioDurationSec: 1.2,
      finalAudioDuration: 1.2,
    },
  ];

  saveSeriesMetadata(
    {
      id: seriesId,
      title: seriesId,
      episodes: [
        {
          id: episodeId,
          episodeNumber: 2,
          title: 'EP2',
          duration: 129.43,
          status: opts.status ?? 'voicing',
          audioGenerated: opts.audioGenerated ?? true,
          hasAudio: opts.hasAudio ?? true,
          audioOutdated: opts.audioOutdated ?? false,
          isAudioOutdated: opts.isAudioOutdated ?? false,
          fullAudioUrl: opts.clearFullAudio ? null : `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${masterFile}`,
          fullAudioPath: opts.clearFullAudio ? null : masterPath,
          scriptData: {
            mode: 'dialogue',
            generationMode: 'fast_ocr',
            updatedAt: 1000,
            segments: opts.clearSegments ? [] : segments,
          },
        },
      ],
    },
    { projectsDir }
  );

  return { seriesDir, audioDir, mp3File1, mp3File2, mp3Path1, mp3Path2, masterPath, hash1, hash2, oldText1, oldText2 };
}

describe('Studio EP2 Playback Smoothness, Fast Video Load & Step 1 Stale Audio Fixes', () => {
  test('hydration clears stale voice-switch state once segment audio is ready', () => {
    const projectsDir = makeTempProjectsDir();
    try {
      seedVoicedEpisode(projectsDir, 'series_stale_voice_switch', 'ep_3');
      const episodePath = path.join(
        projectsDir,
        'series_stale_voice_switch',
        'episodes',
        'ep_3',
        'episode-data.json'
      );
      const episodeData = JSON.parse(fs.readFileSync(episodePath, 'utf8'));
      const segment = episodeData.scriptData.segments[0];
      Object.assign(segment, {
        isVoiceSwitching: true,
        textStatus: 'generating',
        voiceSwitchRetryCount: 3,
        voiceSwitchNextRetryAt: Date.now() + 1000,
      });
      fs.writeFileSync(episodePath, JSON.stringify(episodeData));

      const loaded = getSeriesMetadata('series_stale_voice_switch', { forceDisk: true, projectsDir });
      const hydratedSegment = loaded.episodes[0].scriptData.segments[0];
      assert.equal(hydratedSegment.isVoiceSwitching, false);
      assert.equal(hydratedSegment.textStatus, 'ready');
      assert.equal(hydratedSegment.voiceSwitchRetryCount, 0);
      assert.equal(hydratedSegment.voiceSwitchNextRetryAt, null);

      const persisted = JSON.parse(fs.readFileSync(episodePath, 'utf8'));
      assert.equal(persisted.scriptData.segments[0].isVoiceSwitching, false);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('hydration relinks voice-mismatched audio or clears it when no matching voice file exists', () => {
    const projectsDir = makeTempProjectsDir();
    const seriesId = 'series_voice_hydration';
    const episodeId = 'ep_3';
    const seriesDir = path.join(projectsDir, seriesId);
    const audioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });

    const maleFile28 = 'ep_ep_3_seg_28_km-KH-PisethNeural_voice_28.mp3';
    const femaleFile28 = 'ep_ep_3_seg_28_km-KH-SreymomNeural_voice_28.mp3';
    const maleFile29 = 'ep_ep_3_seg_29_km-KH-PisethNeural_voice_29.mp3';
    fs.writeFileSync(path.join(audioDir, maleFile28), Buffer.from('male-28'));
    fs.writeFileSync(path.join(audioDir, femaleFile28), Buffer.from('female-28'));
    fs.writeFileSync(path.join(audioDir, maleFile29), Buffer.from('male-29'));

    const makeMismatchSegment = (id, file) => ({
      id,
      segmentId: id,
      khmerText: `អត្ថបទ ${id}`,
      voiceId: 'km-KH-SreymomNeural',
      actualVoiceId: 'km-KH-PisethNeural',
      audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${file}`,
      audioPath: path.join(audioDir, file),
      audioFile: file,
      rawAudioPath: path.join(audioDir, file),
      rawAudioFile: file,
      voiceAudioVariants: {
        'km-KH-SreymomNeural': {
          voiceId: 'km-KH-SreymomNeural',
          actualVoiceId: 'km-KH-SreymomNeural',
          audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${file}`,
          audioPath: path.join(audioDir, file),
          audioFile: file,
        },
      },
      ttsStatus: 'ready',
      audioGenerated: true,
    });

    try {
      const ep = {
        id: episodeId,
        scriptData: {
          segments: [
            makeMismatchSegment(28, maleFile28),
            makeMismatchSegment(29, maleFile29),
          ],
        },
      };

      assert.equal(applySafeDiskHydration(ep, seriesId, seriesDir, projectsDir), true);

      const [relinked, missing] = ep.scriptData.segments;
      assert.equal(relinked.voiceId, 'km-KH-SreymomNeural');
      assert.equal(relinked.audioFile, femaleFile28);
      assert.match(relinked.audioUrl, /SreymomNeural/);
      assert.equal(relinked.actualVoiceId, 'km-KH-SreymomNeural');
      assert.equal(relinked.ttsStatus, 'ready');
      assert.equal(relinked.voiceAudioVariants['km-KH-SreymomNeural'], undefined);

      assert.equal(missing.audioUrl, null);
      assert.equal(missing.audioPath, null);
      assert.equal(missing.audioFile, null);
      assert.equal(missing.rawAudioPath, null);
      assert.equal(missing.ttsStatus, 'outdated');
      assert.equal(missing.audioOutdated, true);
      assert.equal(missing.audioGenerated, false);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('1. Step 1 persistEpisodeScriptData invalidates prior voiced segments & master narration (and detects orphaned disk MP3s)', async () => {
    const projectsDir = makeTempProjectsDir();
    try {
      // Case A: standard episode that had prior voice audio + master narration
      seedVoicedEpisode(projectsDir, 'series_a', 'ep_2');
      await persistEpisodeScriptData({
        seriesId: 'series_a',
        episodeId: 'ep_2',
        projectsDir,
        scriptData: {
          mode: 'dialogue',
          generationMode: 'fast_ocr',
          segments: [
            { id: 1, segmentId: 1, startSec: 1.0, endSec: 2.5, khmerText: 'អត្ថបទបកប្រែថ្មី ទី១', voiceId: 'km-KH-SreymomNeural' },
            { id: 2, segmentId: 2, startSec: 3.0, endSec: 4.5, khmerText: 'អត្ថបទបកប្រែថ្មី ទី២', voiceId: 'km-KH-PisethNeural' },
            { id: 3, segmentId: 3, startSec: 5.0, endSec: 6.0, khmerText: '', ttsStatus: 'empty_text', skipTts: true },
          ],
        },
      });

      const loadedA = getSeriesMetadata('series_a', { forceDisk: true, projectsDir });
      const epA = loadedA.episodes[0];
      assert.equal(epA.audioOutdated, true);
      assert.equal(epA.isAudioOutdated, true);
      assert.equal(epA.audioGenerated, false);
      assert.equal(epA.hasAudio, false);
      assert.equal(epA.fullAudioUrl, null);
      assert.equal(epA.fullAudioPath, null);
      assert.equal(epA.scriptData.segments[0].audioOutdated, true);
      assert.equal(epA.scriptData.segments[0].audioGenerated, false);
      assert.equal(epA.scriptData.segments[0].audioUrl, undefined);
      assert.equal(epA.scriptData.segments[1].audioOutdated, true);
      assert.equal(Boolean(epA.scriptData.segments[2].audioOutdated), false);

      // Case B: manifest lost audio flags, yet old MP3 files still exist on disk
      seedVoicedEpisode(projectsDir, 'series_b', 'ep_2', {
        status: 'uploaded',
        audioGenerated: false,
        hasAudio: false,
        audioOutdated: false,
        clearFullAudio: true,
        clearSegments: true,
      });
      await persistEpisodeScriptData({
        seriesId: 'series_b',
        episodeId: 'ep_2',
        projectsDir,
        scriptData: {
          mode: 'dialogue',
          generationMode: 'fast_ocr',
          segments: [
            { id: 1, segmentId: 1, startSec: 1.0, endSec: 2.5, khmerText: 'ឃ្លាថ្មីខុសពីសំឡេងចាស់លើ disk', voiceId: 'km-KH-SreymomNeural' },
          ],
        },
      });

      const loadedB = getSeriesMetadata('series_b', { forceDisk: true, projectsDir });
      const epB = loadedB.episodes[0];
      assert.equal(epB.audioOutdated, true, 'orphaned disk MP3s must force audioOutdated=true');
      assert.equal(epB.fullAudioUrl, null, 'stale master narration on disk must NOT be re-attached');
      assert.equal(epB.scriptData.segments[0].audioOutdated, true);
      assert.equal(epB.scriptData.segments[0].audioUrl, undefined, 'legacy filename relink must stay blocked');
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('2. persistEpisodeScriptData flags carried-over old audioUrl when khmerText changed (mixed fresh + stale)', async () => {
    const projectsDir = makeTempProjectsDir();
    try {
      const seeded = seedVoicedEpisode(projectsDir, 'series_mixed', 'ep_2');
      await persistEpisodeScriptData({
        seriesId: 'series_mixed',
        episodeId: 'ep_2',
        projectsDir,
        scriptData: {
          mode: 'dialogue',
          generationMode: 'fast_ocr',
          segments: [
            {
              id: 1,
              segmentId: 1,
              startSec: 1.0,
              endSec: 2.5,
              khmerText: seeded.oldText1, // unchanged
              voiceId: 'km-KH-SreymomNeural',
              audioUrl: `/uploads/projects/series_mixed/episodes/ep_2/audio/${seeded.mp3File1}`,
              audioPath: seeded.mp3Path1,
              audioFile: seeded.mp3File1,
              textHash: seeded.hash1,
              ttsStatus: 'ready',
              audioGenerated: true,
              audioOutdated: false,
            },
            {
              id: 2,
              segmentId: 2,
              startSec: 3.0,
              endSec: 4.5,
              khmerText: 'ឃ្លាថ្មីដែលត្រូវបានកែបកប្រែ!', // changed!
              voiceId: 'km-KH-PisethNeural',
              audioUrl: `/uploads/projects/series_mixed/episodes/ep_2/audio/${seeded.mp3File2}`,
              audioPath: seeded.mp3Path2,
              audioFile: seeded.mp3File2,
              textHash: seeded.hash2,
              ttsStatus: 'ready',
              audioGenerated: true,
              audioOutdated: false,
            },
          ],
        },
      });

      const loaded = getSeriesMetadata('series_mixed', { forceDisk: true, projectsDir });
      const ep = loaded.episodes[0];
      assert.equal(ep.audioOutdated, true);
      assert.equal(ep.fullAudioUrl, null, 'stale master narration must be cleared when any spoken line changed');
      assert.equal(ep.scriptData.segments[0].audioOutdated, false, 'unchanged line keeps fresh audio');
      assert.equal(ep.scriptData.segments[1].audioOutdated, true, 'modified line must be flagged audioOutdated');
      assert.equal(ep.scriptData.segments[1].ttsStatus, 'outdated');
      assert.equal(ep.scriptData.segments[1].audioGenerated, false);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('3. hydrateEpisodeSegmentAudio detects pre-existing linked MP3 whose sidecar textHash mismatches new Khmer text', () => {
    const projectsDir = makeTempProjectsDir();
    try {
      const seeded = seedVoicedEpisode(projectsDir, 'series_prov', 'ep_2');
      const ep = {
        id: 'ep_2',
        status: 'voicing',
        audioGenerated: true,
        hasAudio: true,
        audioOutdated: false,
        fullAudioUrl: '/uploads/projects/series_prov/episodes/ep_2/audio/ep_2_narration_khmer.mp3',
        fullAudioPath: seeded.masterPath,
        scriptData: {
          segments: [
            {
              id: 1,
              segmentId: 1,
              khmerText: 'អត្ថបទថ្មីលើ EP2 ត្រង់ឃ្លាទី៥',
              voiceId: 'km-KH-SreymomNeural',
              audioUrl: `/uploads/projects/series_prov/episodes/ep_2/audio/${seeded.mp3File1}`,
              audioPath: seeded.mp3Path1,
              audioFile: seeded.mp3File1,
              ttsStatus: 'ready',
              audioGenerated: true,
              audioOutdated: false,
            },
            {
              id: 2,
              segmentId: 2,
              khmerText: seeded.oldText2, // exact match with sidecar
              voiceId: 'km-KH-PisethNeural',
              audioUrl: `/uploads/projects/series_prov/episodes/ep_2/audio/${seeded.mp3File2}`,
              audioPath: seeded.mp3Path2,
              audioFile: seeded.mp3File2,
              ttsStatus: 'ready',
              audioGenerated: true,
              audioOutdated: false,
            },
          ],
        },
      };

      const mutated = hydrateEpisodeSegmentAudio(ep, 'series_prov', seeded.seriesDir);
      assert.equal(mutated, true);
      assert.equal(ep.audioOutdated, true);
      assert.equal(ep.isAudioOutdated, true);
      assert.equal(ep.fullAudioUrl, null);
      assert.equal(ep.scriptData.segments[0].audioOutdated, true);
      assert.equal(ep.scriptData.segments[0].ttsStatus, 'outdated');
      assert.equal(ep.scriptData.segments[0].audioGenerated, false);
      assert.ok(ep.scriptData.segments[0].audioUrl, 'audioUrl preserved for explicit manual clip preview');
      assert.equal(ep.scriptData.segments[1].audioOutdated, false);
      assert.equal(ep.scriptData.segments[1].ttsStatus, 'ready');

      // Re-running full hydration must NOT re-attach the old master narration
      applySafeDiskHydration(ep, 'series_prov', seeded.seriesDir, projectsDir);
      assert.equal(ep.fullAudioUrl, null);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('4. Client sync honors newer Step 1 invalidation instead of resurrecting stale disk audio flags', async () => {
    const projectsDir = makeTempProjectsDir();
    try {
      const seeded = seedVoicedEpisode(projectsDir, 'series_sync_inv', 'ep_2');

      // preserveSegmentAudioFromDisk marks changed text outdated even when audioUrl carried over or absent
      const preserved = preserveSegmentAudioFromDisk(
        [
          { id: 1, khmerText: 'អត្ថបទថ្មី ១', audioUrl: `/uploads/projects/series_sync_inv/episodes/ep_2/audio/${seeded.mp3File1}` },
          { id: 2, khmerText: 'អត្ថបទថ្មី ២' },
        ],
        [
          { id: 1, khmerText: seeded.oldText1, audioUrl: `/uploads/projects/series_sync_inv/episodes/ep_2/audio/${seeded.mp3File1}`, ttsStatus: 'ready' },
          { id: 2, khmerText: seeded.oldText2, audioUrl: `/uploads/projects/series_sync_inv/episodes/ep_2/audio/${seeded.mp3File2}`, ttsStatus: 'ready' },
        ]
      );
      assert.equal(preserved[0].audioOutdated, true);
      assert.equal(preserved[0].ttsStatus, 'outdated');
      assert.equal(preserved[1].audioOutdated, true);
      assert.equal(preserved[1].audioUrl, undefined);

      // syncSeriesMetadataSafely honors newer client invalidation (audioOutdated=true, audioGenerated=false)
      await syncSeriesMetadataSafely(
        'series_sync_inv',
        {
          id: 'series_sync_inv',
          episodes: [
            {
              id: 'ep_2',
              status: 'translated',
              audioGenerated: false,
              hasAudio: false,
              audioOutdated: true,
              fullAudioUrl: null,
              fullAudioPath: null,
              scriptData: {
                mode: 'dialogue',
                updatedAt: 9999999,
                segments: [
                  { id: 1, segmentId: 1, startSec: 1.0, endSec: 2.5, khmerText: 'អត្ថបទថ្មីទាំងអស់', audioOutdated: true, audioGenerated: false },
                ],
              },
            },
          ],
        },
        { projectsDir }
      );

      const after = getSeriesMetadata('series_sync_inv', { forceDisk: true, projectsDir });
      const ep = after.episodes[0];
      assert.equal(ep.audioOutdated, true);
      assert.equal(ep.audioGenerated, false);
      assert.equal(ep.hasAudio, false);
      assert.equal(ep.fullAudioUrl, null);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('5. Frontend playback plan & WebAudioScheduler block stale audio and avoid float32 playbackRate spam', async () => {
    const audioSyncMod = await import(pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/audioSyncUtils.js')).href);
    const schedulerMod = await import(pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/webAudioScheduler.js')).href);

    const { getEpisodeAudioPlaybackPlan, shouldPreferMasterNarration } = audioSyncMod;
    const { WebAudioScheduler } = schedulerMod;

    const allOutdatedSegs = [
      { id: 1, khmerText: 'ថ្មី ១', audioUrl: '/uploads/old1.mp3', audioOutdated: true },
      { id: 2, khmerText: 'ថ្មី ២', audioUrl: '/uploads/old2.mp3', ttsStatus: 'outdated' },
    ];
    const silentPlan = getEpisodeAudioPlaybackPlan({
      segments: allOutdatedSegs,
      audioGenerated: true,
      audioOutdated: false,
      fullAudioUrl: '/uploads/old_master.mp3',
    });
    assert.equal(silentPlan.mode, 'silent', 'must never fall back to stale master or outdated segment MP3s');
    assert.equal(
      shouldPreferMasterNarration({ fullAudioUrl: '/uploads/old_master.mp3', audioOutdated: false, segments: [{ id: 1, ttsStatus: 'outdated' }] }),
      false,
      'ttsStatus=outdated segment must disable master narration preference'
    );

    const mixedPlan = getEpisodeAudioPlaybackPlan({
      segments: [
        { id: 1, khmerText: 'ដដែល', audioUrl: '/uploads/fresh1.mp3', audioOutdated: false, ttsStatus: 'ready' },
        { id: 2, khmerText: 'កែថ្មី', audioUrl: '/uploads/old2.mp3', audioOutdated: true, ttsStatus: 'outdated' },
      ],
      audioGenerated: true,
      audioOutdated: true,
      fullAudioUrl: '/uploads/old_master.mp3',
    });
    assert.equal(mixedPlan.mode, 'segments');
    assert.equal(mixedPlan.segmentAudioUrls.length, 1);
    assert.equal(mixedPlan.segmentAudioUrls[0].url, '/uploads/fresh1.mp3');

    // WebAudioScheduler: skips outdated segments AND does not spam setValueAtTime for float32 rounding (1.05)
    let rateSetCalls = 0;
    const mockCtx = {
      state: 'running',
      currentTime: 10.0,
      destination: {},
      createGain() {
        return {
          connect() {},
          disconnect() {},
          gain: {
            value: 1,
            cancelScheduledValues() {},
            setValueAtTime(v) { this.value = v; },
            linearRampToValueAtTime(v) { this.value = v; },
          },
        };
      },
      createBufferSource() {
        const rateParam = {
          value: 1,
          setValueAtTime(v) {
            rateSetCalls += 1;
            this.value = Math.fround(v); // Simulate browser Web Audio float32 AudioParam precision
          },
        };
        return {
          buffer: null,
          playbackRate: rateParam,
          connect() {},
          disconnect() {},
          start() {},
          stop() {},
        };
      },
    };

    const scheduler = new WebAudioScheduler();
    scheduler.ctx = mockCtx;
    scheduler.masterGain = mockCtx.createGain();
    scheduler.isSupported = () => true;
    scheduler.lruCache.set('/uploads/fresh_105.mp3', { duration: 2.0 }, 0);
    scheduler.lruCache.set('/uploads/stale_old.mp3', { duration: 2.0 }, 0);

    const segs = [
      { id: 1, audioStartSec: 1.0, finalAudioDuration: 1.9, speed: 1.05, appliedSpeed: 1.05, audioFileSpeed: 1, audioUrl: '/uploads/fresh_105.mp3', audioOutdated: false },
      { id: 2, audioStartSec: 1.2, finalAudioDuration: 1.5, speed: 1, audioUrl: '/uploads/stale_old.mp3', ttsStatus: 'outdated' },
    ];

    scheduler.syncAtTimelineTime({ timelineNow: 1.1, playbackRate: 1.0, segments: segs });
    assert.equal(scheduler.scheduledNodes.has('1'), true);
    assert.equal(scheduler.scheduledNodes.has('2'), false, 'outdated segment must not be scheduled');
    assert.equal(rateSetCalls, 1);

    // Advance 5 consecutive 32ms ticks at 1.0x with float32 Math.fround(1.05) !== 1.05
    for (let i = 1; i <= 5; i++) {
      mockCtx.currentTime += 0.032;
      scheduler.syncAtTimelineTime({ timelineNow: 1.1 + i * 0.032, playbackRate: 1.0, segments: segs });
    }
    assert.equal(rateSetCalls, 1, 'float32 AudioParam rounding must NOT re-trigger setValueAtTime every 32ms');
    scheduler.destroy();
  });

  test('6. Playback smoothness, fast video load, and route invalidation structural invariants hold', () => {
    const audioSyncSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/player/usePlayerAudioSync.js'), 'utf8');
    const playerSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/player/VideoPlayerPreview.jsx'), 'utf8');
    const playbackEngineSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/hooks/usePlaybackEngine.js'), 'utf8');
    const videoPlaybackSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/hooks/useVideoPlayback.js'), 'utf8');
    const canvasSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8');
    const mediaStreamSrc = fs.readFileSync(path.resolve(__dirname, '../middleware/mediaStream.js'), 'utf8');
    const scriptRoutesSrc = fs.readFileSync(path.resolve(__dirname, '../routes/scriptRoutes.js'), 'utf8');

    // Bug 1: no 30Hz playbackRate clobbering, no unconditional WAV re-seek on play/seeked, O(1) clip cursor & mute fast-path
    assert.ok(audioSyncSrc.includes('targetRateChanged'), 'must only reset audio.playbackRate when targetPlaybackRate changed');
    assert.ok(audioSyncSrc.includes('syncLoopClipIdxRef'), 'syncLoop must track O(1) active clip index');
    assert.ok(audioSyncSrc.includes('hasMutedVideoClips'), '60Hz playhead listener must short-circuit when no video clips are muted');
    assert.ok(playbackEngineSrc.includes('lastMappedTlTimeRef.current'), 'usePlaybackEngine must hold timeline position across micro-gaps');
    assert.ok(videoPlaybackSrc.includes('srcNow >= Math.min(sEnd, nextSrcStart) - 0.002'), 'must not pre-advance activeClipIdxRef 30ms early');

    // Bug 2: preload="auto", no aborting active networkState===2 load, deferred WAV attach, preserved Play intent across proxy swap, cached CORS preflight
    assert.ok(playerSrc.includes('preload="auto"'), '<video> must use preload="auto"');
    assert.ok(playerSrc.includes('isAlreadyLoadingSameSrc'), 'Play recovery must not abort an active networkState===2 range request');
    assert.ok(playerSrc.includes('attachBgSrc'), 'cleanBgAudioRef must defer WAV download until <video> first frame or play');
    assert.ok(playerSrc.includes('hadPendingRecoveryForSwap'), 'Play intent must survive sourceProxy hot-swap during recovery');
    assert.ok(canvasSrc.includes('videoReady && !isPlaying'), 'filmstrip thumbnails must defer until videoReady');
    assert.ok(mediaStreamSrc.includes('Access-Control-Max-Age'), 'OPTIONS preflight must advertise Access-Control-Max-Age');

    // Bug 3: visual outdated marker on timeline & accurate backend route invalidation
    assert.ok(canvasSrc.includes('data-audio-outdated'), 'Timeline voice clips must expose data-audio-outdated marker');
    assert.ok(canvasSrc.includes('is-outdated-audio'), 'Timeline voice clips must apply is-outdated-audio styling class');
    assert.ok(playerSrc.includes('outdatedSegmentCount'), 'Player outdated banner must count outdated segments accurately');
    assert.ok(scriptRoutesSrc.includes('epHadPriorAudio'), '/scripts/translate-ocr-episode must invalidate stale segment audio');
    assert.ok(scriptRoutesSrc.includes('persistedAudioOutdated'), '/dubbing/retranslate-all must report persisted audioOutdated accurately');
  });
});
