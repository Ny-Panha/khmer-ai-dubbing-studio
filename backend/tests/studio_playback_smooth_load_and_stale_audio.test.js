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
const { readEpisodeMetadataAsync, saveSeriesMetadataAsync } = require('../services/episode/episodeStorageAsync');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempProjectsDir(prefix = 'kads-studio-playback-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMp3WithSidecar(audioDir, filename, { text, voiceId = 'km-KH-SreymomNeural', audioDurationSec = 1.4 } = {}) {
  fs.mkdirSync(audioDir, { recursive: true });
  const mp3Path = path.join(audioDir, filename);
  fs.writeFileSync(mp3Path, Buffer.from('ID3-fake-mp3-payload-for-test'));
  if (text !== undefined) {
    const sidecar = {
      provenanceVersion: 2,
      voiceId,
      actualVoiceId: voiceId,
      textHash: computeSegmentTextSha256(text),
      text,
      appliedSpeed: 1,
      speedCacheMode: 'fit',
      audioDurationSec,
      timestamp: Date.now(),
    };
    fs.writeFileSync(mp3Path.replace(/\.mp3$/i, '.json'), JSON.stringify(sidecar), 'utf8');
  }
  return mp3Path;
}

describe('Studio EP2 playback smoothness, fast video loading, and Step 1 stale TTS protection', () => {
  test('1. Step 1 persistEpisodeScriptData marks segments/episode outdated when prior audio or disk MP3s exist', async () => {
    const projectsDir = makeTempProjectsDir();
    const seriesId = 'series_ep2_stale';
    try {
      const seriesDir = path.join(projectsDir, seriesId);
      const epAudioDir = path.join(seriesDir, 'episodes', 'ep_2', 'audio');
      const oldMp3 = writeMp3WithSidecar(epAudioDir, 'ep_ep_2_seg_5_km-KH-SreymomNeural_voice_11111111.mp3', {
        text: 'អត្ថបទចាស់',
      });
      const oldMaster = path.join(epAudioDir, 'ep_2_narration_khmer.mp3');
      fs.writeFileSync(oldMaster, Buffer.from('ID3-old-master-narration'));

      // Seed episode with prior voiced audio
      await saveSeriesMetadataAsync({
        id: seriesId,
        title: 'Test Series',
        episodes: [{
          id: 'ep_2',
          episodeNumber: 2,
          title: 'EP2',
          status: 'voicing',
          audioGenerated: true,
          hasAudio: true,
          audioOutdated: false,
          fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/ep_2_narration_khmer.mp3`,
          fullAudioPath: oldMaster,
          scriptData: {
            mode: 'fast_ocr',
            updatedAt: 1000,
            segments: [{
              id: 5,
              segmentId: 5,
              startSec: 9,
              endSec: 11.5,
              khmerText: 'អត្ថបទចាស់',
              khmer: 'អត្ថបទចាស់',
              voiceId: 'km-KH-SreymomNeural',
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/${path.basename(oldMp3)}`,
              audioPath: oldMp3,
              textHash: computeSegmentTextSha256('អត្ថបទចាស់'),
              audioGenerated: true,
              ttsStatus: 'ready',
              audioOutdated: false,
            }],
          },
        }],
      }, { projectsDir });

      // Case A: Step 1 persists brand-new unvoiced script (Step 2 Voice AI is still 0/N)
      await persistEpisodeScriptData({
        seriesId,
        episodeId: 'ep_2',
        scriptData: {
          mode: 'fast_ocr',
          segments: [{
            id: 5,
            segmentId: 5,
            startSec: 9,
            endSec: 11.5,
            khmerText: 'អត្ថបទបកប្រែថ្មី',
            khmer: 'អត្ថបទបកប្រែថ្មី',
            voiceId: 'km-KH-SreymomNeural',
          }],
        },
        projectsDir,
      });

      const hydrated = await readEpisodeMetadataAsync(seriesId, 'ep_2', { projectsDir });
      assert.equal(hydrated.audioOutdated, true);
      assert.equal(hydrated.audioGenerated, false);
      assert.equal(hydrated.fullAudioUrl, null);
      assert.equal(hydrated.scriptData.segments[0].audioOutdated, true);
      assert.equal(hydrated.scriptData.segments[0].audioGenerated, false);
      assert.ok(!hydrated.scriptData.segments[0].audioUrl, 'old mismatched MP3 must NOT be auto-relinked');

      // Case B: Even if manifest audio flags were cleared, leftover MP3 on disk still forces invalidation
      await saveSeriesMetadataAsync({
        id: seriesId,
        title: 'Test Series',
        episodes: [{
          id: 'ep_2',
          episodeNumber: 2,
          title: 'EP2',
          status: 'uploaded',
          audioGenerated: false,
          hasAudio: false,
          audioOutdated: false,
          isAudioOutdated: false,
          fullAudioUrl: null,
          fullAudioPath: null,
          scriptData: { mode: 'fast_ocr', updatedAt: 2000, segments: [] },
        }],
      }, { projectsDir });

      await persistEpisodeScriptData({
        seriesId,
        episodeId: 'ep_2',
        scriptData: {
          mode: 'fast_ocr',
          segments: [{
            id: 5,
            segmentId: 5,
            startSec: 9,
            endSec: 11.5,
            khmerText: 'អត្ថបទបកប្រែថ្មីទី២',
            khmer: 'អត្ថបទបកប្រែថ្មីទី២',
            voiceId: 'km-KH-SreymomNeural',
          }],
        },
        projectsDir,
      });

      const afterDiskDetect = await readEpisodeMetadataAsync(seriesId, 'ep_2', { projectsDir });
      assert.equal(afterDiskDetect.audioOutdated, true);
      assert.equal(afterDiskDetect.fullAudioUrl, null);
      assert.equal(afterDiskDetect.scriptData.segments[0].audioOutdated, true);
      assert.ok(!afterDiskDetect.scriptData.segments[0].audioUrl);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('2. persistEpisodeScriptData marks only modified lines outdated when incoming segments carry old audio pointers', async () => {
    const projectsDir = makeTempProjectsDir();
    const seriesId = 'series_partial_retranslate';
    try {
      const seriesDir = path.join(projectsDir, seriesId);
      const epAudioDir = path.join(seriesDir, 'episodes', 'ep_2', 'audio');
      const seg1Mp3 = writeMp3WithSidecar(epAudioDir, 'ep_ep_2_seg_1_km-KH-SreymomNeural_voice_aaaaaaaa.mp3', {
        text: 'ឃ្លាទី១ដដែល',
      });
      const seg2Mp3 = writeMp3WithSidecar(epAudioDir, 'ep_ep_2_seg_2_km-KH-PisethNeural_voice_bbbbbbbb.mp3', {
        text: 'ឃ្លាទី២ចាស់',
        voiceId: 'km-KH-PisethNeural',
      });

      await saveSeriesMetadataAsync({
        id: seriesId,
        title: 'Partial Retranslate',
        episodes: [{
          id: 'ep_2',
          episodeNumber: 2,
          status: 'voicing',
          audioGenerated: true,
          hasAudio: true,
          fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/ep_2_narration_khmer.mp3`,
          scriptData: {
            mode: 'fast_ocr',
            updatedAt: 1000,
            segments: [
              { id: 1, khmerText: 'ឃ្លាទី១ដដែល', audioPath: seg1Mp3, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/${path.basename(seg1Mp3)}`, textHash: computeSegmentTextSha256('ឃ្លាទី១ដដែល'), ttsStatus: 'ready', audioGenerated: true },
              { id: 2, khmerText: 'ឃ្លាទី២ចាស់', audioPath: seg2Mp3, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/${path.basename(seg2Mp3)}`, textHash: computeSegmentTextSha256('ឃ្លាទី២ចាស់'), ttsStatus: 'ready', audioGenerated: true },
            ],
          },
        }],
      }, { projectsDir });

      await persistEpisodeScriptData({
        seriesId,
        episodeId: 'ep_2',
        scriptData: {
          mode: 'fast_ocr',
          segments: [
            { id: 1, khmerText: 'ឃ្លាទី១ដដែល', voiceId: 'km-KH-SreymomNeural', audioPath: seg1Mp3, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/${path.basename(seg1Mp3)}`, textHash: computeSegmentTextSha256('ឃ្លាទី១ដដែល'), ttsStatus: 'ready', audioGenerated: true },
            { id: 2, khmerText: 'ឃ្លាទី២ថ្មីហើយ', voiceId: 'km-KH-PisethNeural', audioPath: seg2Mp3, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/${path.basename(seg2Mp3)}`, textHash: computeSegmentTextSha256('ឃ្លាទី២ចាស់'), ttsStatus: 'ready', audioGenerated: true },
          ],
        },
        projectsDir,
      });

      const ep = await readEpisodeMetadataAsync(seriesId, 'ep_2', { projectsDir });
      assert.equal(ep.audioOutdated, true);
      assert.equal(ep.fullAudioUrl, null);
      assert.equal(Boolean(ep.scriptData.segments[0].audioOutdated), false);
      assert.equal(ep.scriptData.segments[1].audioOutdated, true);
      assert.equal(ep.scriptData.segments[1].ttsStatus, 'outdated');
      assert.equal(ep.scriptData.segments[1].audioGenerated, false);
      assert.ok(ep.scriptData.segments[1].audioUrl, 'audioUrl stays preserved for explicit manual clip preview');
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('3. Hydration auto-flags already-linked MP3s whose sidecar textHash mismatches new Khmer text and blocks stale master narration', () => {
    const projectsDir = makeTempProjectsDir();
    const seriesId = 'series_hydration_provenance';
    try {
      const seriesDir = path.join(projectsDir, seriesId);
      const epAudioDir = path.join(seriesDir, 'episodes', 'ep_2', 'audio');
      const staleMp3 = writeMp3WithSidecar(epAudioDir, 'ep_ep_2_seg_6_km-KH-PisethNeural_voice_cccccccc.mp3', {
        text: 'សំឡេងចាស់ខុសអត្ថបទ',
        voiceId: 'km-KH-PisethNeural',
      });
      const legacyNoSidecar = writeMp3WithSidecar(epAudioDir, 'ep_ep_2_seg_7_km-KH-SreymomNeural_voice_dddddddd.mp3');
      const masterMp3 = path.join(epAudioDir, 'ep_2_narration_khmer.mp3');
      fs.writeFileSync(masterMp3, Buffer.from('ID3-stale-master'));

      const ep = {
        id: 'ep_2',
        status: 'voicing',
        audioGenerated: true,
        hasAudio: true,
        audioOutdated: false,
        fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/ep_2_narration_khmer.mp3`,
        fullAudioPath: masterMp3,
        scriptData: {
          segments: [
            {
              id: 6,
              segmentId: 6,
              khmerText: 'អត្ថបទខ្មែរថ្មីស្រឡាង',
              voiceId: 'km-KH-PisethNeural',
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/${path.basename(staleMp3)}`,
              audioPath: staleMp3,
              audioFile: path.basename(staleMp3),
              ttsStatus: 'ready',
              audioGenerated: true,
              audioOutdated: false,
            },
            {
              id: 7,
              segmentId: 7,
              khmerText: 'ឃ្លាទី៧ថ្មី',
              voiceId: 'km-KH-SreymomNeural',
              ttsStatus: 'pending',
              audioOutdated: false,
            },
          ],
        },
      };

      const mutated = hydrateEpisodeSegmentAudio(ep, seriesId, seriesDir);
      assert.equal(mutated, true);
      assert.equal(ep.scriptData.segments[0].audioOutdated, true);
      assert.equal(ep.scriptData.segments[0].ttsStatus, 'outdated');
      assert.equal(ep.scriptData.segments[0].audioGenerated, false);
      assert.ok(ep.scriptData.segments[0].audioUrl, 'manual preview URL retained');
      assert.ok(!ep.scriptData.segments[1].audioUrl, `legacy unverified ${path.basename(legacyNoSidecar)} must not relink when episode is outdated`);
      assert.equal(ep.audioOutdated, true);
      assert.equal(ep.isAudioOutdated, true);
      assert.equal(ep.audioGenerated, false);
      assert.equal(ep.fullAudioUrl, null);

      applySafeDiskHydration(ep, seriesId, seriesDir, projectsDir);
      assert.equal(ep.fullAudioUrl, null, 'stale master narration must NOT be re-attached');
      assert.equal(ep.audioGenerated, false);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('4. preserveSegmentAudioFromDisk & syncSeriesMetadataSafely never resurrect stale audio after newer Step 1 invalidation', async () => {
    const diskSegs = [
      { id: 1, khmerText: 'ឃ្លាចាស់', audioUrl: '/uploads/old1.mp3', audioPath: '/tmp/old1.mp3', ttsStatus: 'ready', audioGenerated: true },
      { id: 2, khmerText: 'ឃ្លា២ចាស់', audioUrl: '/uploads/old2.mp3', audioPath: '/tmp/old2.mp3', ttsStatus: 'ready', audioGenerated: true },
    ];
    const incomingSegs = [
      { id: 1, khmerText: 'ឃ្លាថ្មី', audioUrl: '/uploads/old1.mp3', ttsStatus: 'ready', audioGenerated: true },
      { id: 2, khmerText: 'ឃ្លា២ថ្មី' },
    ];
    const preserved = preserveSegmentAudioFromDisk(incomingSegs, diskSegs);
    assert.equal(preserved[0].audioOutdated, true);
    assert.equal(preserved[0].ttsStatus, 'outdated');
    assert.equal(preserved[0].audioGenerated, false);
    assert.equal(preserved[1].audioUrl, undefined);
    assert.equal(preserved[1].audioOutdated, true);

    const projectsDir = makeTempProjectsDir();
    const seriesId = 'series_sync_invalidation';
    try {
      await saveSeriesMetadataAsync({
        id: seriesId,
        title: 'Sync Invalidation',
        episodes: [{
          id: 'ep_2',
          episodeNumber: 2,
          status: 'voicing',
          audioGenerated: true,
          hasAudio: true,
          audioOutdated: false,
          fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_2/audio/ep_2_narration_khmer.mp3`,
          fullAudioPath: '/tmp/ep_2_narration_khmer.mp3',
          scriptData: { updatedAt: 1000, segments: diskSegs },
        }],
      }, { projectsDir });

      await syncSeriesMetadataSafely(seriesId, {
        id: seriesId,
        episodes: [{
          id: 'ep_2',
          episodeNumber: 2,
          status: 'translated',
          audioGenerated: false,
          hasAudio: false,
          audioOutdated: true,
          fullAudioUrl: null,
          fullAudioPath: null,
          scriptData: { updatedAt: 2000, segments: [{ id: 1, khmerText: 'ឃ្លាថ្មី', audioOutdated: true }] },
        }],
      }, { projectsDir });

      const ep = await readEpisodeMetadataAsync(seriesId, 'ep_2', { projectsDir, skipDiskHydration: true });
      assert.equal(ep.audioOutdated, true);
      assert.equal(ep.audioGenerated, false);
      assert.equal(ep.hasAudio, false);
      assert.equal(ep.fullAudioUrl, null);
    } finally {
      fs.rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  test('5. Frontend audio playback plan & WebAudioScheduler silence outdated TTS and avoid float32 playbackRate spam', async () => {
    const audioSyncMod = await import(pathToFileURL(path.join(REPO_ROOT, 'frontend/src/utils/audioSyncUtils.js')).href);
    const schedulerMod = await import(pathToFileURL(path.join(REPO_ROOT, 'frontend/src/utils/webAudioScheduler.js')).href);

    const allOutdatedPlan = audioSyncMod.getEpisodeAudioPlaybackPlan({
      audioBaked: false,
      audioGenerated: true,
      audioOutdated: false,
      fullAudioUrl: '/uploads/projects/s/episodes/ep_2/audio/ep_2_narration_khmer.mp3',
      segments: [
        { id: 1, khmerText: 'ថ្មី១', audioUrl: '/uploads/old1.mp3', audioOutdated: true },
        { id: 2, khmerText: 'ថ្មី២', audioUrl: '/uploads/old2.mp3', ttsStatus: 'outdated' },
      ],
    });
    assert.equal(allOutdatedPlan.mode, 'silent', 'all outdated lines must play silently (no stale master fallback)');
    assert.equal(allOutdatedPlan.segmentAudioUrls.length, 0);

    const mixedPlan = audioSyncMod.getEpisodeAudioPlaybackPlan({
      audioBaked: false,
      audioGenerated: true,
      audioOutdated: false,
      fullAudioUrl: '/uploads/projects/s/episodes/ep_2/audio/ep_2_narration_khmer.mp3',
      segments: [
        { id: 1, khmerText: 'ថ្មី១', audioUrl: '/uploads/fresh1.mp3', audioOutdated: false, ttsStatus: 'ready' },
        { id: 2, khmerText: 'ថ្មី២', audioUrl: '/uploads/old2.mp3', ttsStatus: 'outdated' },
      ],
    });
    assert.equal(mixedPlan.mode, 'segments');
    assert.equal(mixedPlan.segmentAudioUrls.length, 1);
    assert.equal(mixedPlan.segmentAudioUrls[0].url, '/uploads/fresh1.mp3');

    assert.equal(audioSyncMod.shouldPreferMasterNarration({
      fullAudioUrl: '/uploads/master.mp3',
      audioOutdated: false,
      segments: [{ id: 1, ttsStatus: 'outdated' }],
    }), false, 'ttsStatus=outdated must disable master narration');

    // Float32 playbackRate tolerance check in WebAudioScheduler
    let setRateCalls = 0;
    const f32Rate = Math.fround(1.05);
    const fakeCtx = {
      state: 'running',
      currentTime: 10.0,
      destination: {},
      createGain: () => ({
        connect() {},
        disconnect() {},
        gain: { value: 1, setValueAtTime() {}, cancelScheduledValues() {}, setValueCurveAtTime() {} },
      }),
      createBufferSource: () => ({
        buffer: null,
        connect() {},
        disconnect() {},
        start() {},
        stop() {},
        playbackRate: {
          value: f32Rate,
          setValueAtTime() { setRateCalls += 1; },
        },
      }),
    };
    const scheduler = new schedulerMod.WebAudioScheduler();
    scheduler.ctx = fakeCtx;
    scheduler.masterGain = fakeCtx.createGain();
    scheduler.lruCache.set('/uploads/s1.mp3', { duration: 2.0 }, 0);
    scheduler.lruCache.set('/uploads/stale.mp3', { duration: 2.0 }, 0);

    const segs = [
      { id: 1, audioStartSec: 1.0, finalAudioDuration: 1.8, speed: 1.05, audioFileSpeed: 1.0, audioUrl: '/uploads/s1.mp3' },
      { id: 2, audioStartSec: 1.0, finalAudioDuration: 1.8, audioUrl: '/uploads/stale.mp3', audioOutdated: true },
    ];
    scheduler.syncAtTimelineTime({ timelineNow: 1.0, playbackRate: 1.0, segments: segs });
    assert.equal(scheduler.scheduledNodes.has('1'), true);
    assert.equal(scheduler.scheduledNodes.has('2'), false, 'outdated segment must never be scheduled');
    assert.equal(setRateCalls, 1);

    // Next 32ms tick: float32 1.0499999523 vs float64 1.05 must NOT re-emit setValueAtTime
    fakeCtx.currentTime = 10.032;
    scheduler.syncAtTimelineTime({ timelineNow: 1.032, playbackRate: 1.0, segments: segs });
    assert.equal(setRateCalls, 1, 'float32-equivalent playbackRate must not spam AudioParam automation');
  });

  test('6. Live playback smoothness, fast video load, timeline outdated flag, and backend route guards stay intact', () => {
    const audioSyncSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/player/usePlayerAudioSync.js'), 'utf8');
    const playerSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/player/VideoPlayerPreview.jsx'), 'utf8');
    const engineSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/hooks/usePlaybackEngine.js'), 'utf8');
    const videoPbSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/hooks/useVideoPlayback.js'), 'utf8');
    const canvasSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8');
    const timelineSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/timeline/TimelineEditor.jsx'), 'utf8');
    const mediaStreamSrc = fs.readFileSync(path.join(REPO_ROOT, 'backend/middleware/mediaStream.js'), 'utf8');
    const scriptRoutesSrc = fs.readFileSync(path.join(REPO_ROOT, 'backend/routes/scriptRoutes.js'), 'utf8');

    // Bug 1: Smooth cross-segment playback guards
    assert.ok(audioSyncSrc.includes('targetRateChanged'), 'HTMLAudio Tier-2 hysteresis nudge must not be clobbered every 32ms');
    assert.ok(audioSyncSrc.includes('syncLoopClipIdxRef'), 'syncLoop must track clip cursor for O(1) mapping');
    assert.ok(audioSyncSrc.includes('hasMutedVideoClips'), '60Hz subscribePlayhead must skip clip scans when no clips are muted');
    assert.match(audioSyncSrc, /Math\.abs\(\(bg\.currentTime \|\| 0\) - targetBgT\) > 0\.08/, 'handlePlay/handleSeeked must avoid unconditional WAV re-seeks');
    assert.ok(videoPbSrc.includes('Math.min(sEnd, nextSrcStart) - 0.002'), 'must not pre-advance activeClipIdxRef 30ms early before boundary');
    assert.ok(engineSrc.includes('nextTimelineTime = lastMappedTlTimeRef.current;'), 'usePlaybackEngine must hold timeline time across micro-gaps');
    assert.ok(timelineSrc.includes('nextSegStart'), 'TimelineEditor must cache gap bounds to avoid 60Hz gap scans');

    // Bug 2: Fast video loading guards
    assert.ok(playerSrc.includes('preload="auto"'), '<video> must use preload="auto"');
    assert.ok(playerSrc.includes('isAlreadyLoadingSameSrc'), 'Play click during active networkState=2 fetch must not abort via video.load()');
    assert.ok(playerSrc.includes('hadPendingRecoveryForSwap'), 'Play intent must survive sourceProxy hot-swap during initial load');
    assert.ok(!playerSrc.includes("backdropFilter: 'blur(4px)'") || !playerSrc.match(/player-audio-outdated-badge[\s\S]{0,600}backdropFilter/), 'outdated badge over <video> must avoid per-frame backdropFilter blur');
    assert.ok(canvasSrc.includes('videoReady'), 'TimelineTracksCanvas must wait for videoReady before background audio/thumb fetches');
    assert.ok(mediaStreamSrc.includes('Access-Control-Max-Age'), 'mediaStream OPTIONS preflight should cache CORS response');
    assert.match(mediaStreamSrc, /VIDEO_CHUNK_SIZE = 8 \* 1024 \* 1024/, 'preserve 8 MiB video chunk contract');

    // Bug 3: Outdated visual badge & backend route invalidation
    assert.ok(playerSrc.includes('outdatedSegmentCount'), 'VideoPlayerPreview badge must track outdated spoken segments');
    assert.ok(canvasSrc.includes('is-outdated-audio') && canvasSrc.includes('data-audio-outdated'), 'Timeline voice clips must visually flag outdated audio');
    assert.ok(scriptRoutesSrc.includes('epHadPriorAudio'), '/scripts/translate-ocr-episode must mark stale segments outdated');
    assert.ok(scriptRoutesSrc.includes('persistedAudioOutdated'), '/dubbing/retranslate-all must report accurate audioOutdated state');
  });
});
