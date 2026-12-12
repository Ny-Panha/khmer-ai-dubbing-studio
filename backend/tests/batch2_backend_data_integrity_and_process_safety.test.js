const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  saveSeriesMetadata,
  readEpisodeMetadataAsync,
  applyScopedVideoEditSettings,
  persistEpisodeScriptData,
  resetEpisodeState,
} = require('../services/episodeService');
const {
  getSeriesListSummaryCached,
  invalidateSeriesListCache,
  closeAllSeriesListWatchers,
} = require('../services/seriesListCache');
const {
  generateBatchSegmentsAudio,
  cancelTtsJob,
} = require('../services/ttsService');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { GENERATION_MODES } = require('../services/pipeline/pipelineTypes');

test('P0-BE-3: applyScopedVideoEditSettings persists to episode-data.json and invalidates renderedVideo across reloads', async (t) => {
  const tmpProjects = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'b2_ve_'));
  t.after(async () => {
    closeAllSeriesListWatchers();
    await fs.promises.rm(tmpProjects, { recursive: true, force: true });
  });

  saveSeriesMetadata({
    id: 'series_ve',
    title: 'VE Test',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        title: 'EP1',
        status: 'completed',
        audioGenerated: false,
        scriptData: { segments: [{ id: 1, khmerText: 'សួស្តី', startSec: 0, endSec: 2 }] },
        renderedVideo: { videoUrl: '/uploads/old.mp4', renderedAt: 1000, youtubeTransform: { enableMirrorFlip: false, zoomScale: 1.0 } },
        videoEditSettings: { enableMirrorFlip: false, zoomScale: 1.0, updatedAt: 1000, scope: 'episode' },
      },
      {
        id: 'ep_2',
        episodeNumber: 2,
        title: 'EP2',
        status: 'completed',
        audioGenerated: false,
        scriptData: { segments: [{ id: 1, khmerText: 'ជំរាបសួរ', startSec: 0, endSec: 2 }] },
        renderedVideo: { videoUrl: '/uploads/old2.mp4', renderedAt: 1000 },
      },
    ],
  }, { projectsDir: tmpProjects });

  // Episode-scoped update
  await applyScopedVideoEditSettings('series_ve', 'ep_1', {
    enableMirrorFlip: true,
    zoomScale: 1.08,
  }, { scope: 'episode', projectsDir: tmpProjects });

  const reloadedEp1 = await readEpisodeMetadataAsync('series_ve', 'ep_1', { projectsDir: tmpProjects, skipDiskHydration: true });
  assert.equal(reloadedEp1.videoEditSettings.enableMirrorFlip, true, 'episode-data.json must retain updated mirror flip');
  assert.equal(reloadedEp1.videoEditSettings.zoomScale, 1.08, 'episode-data.json must retain updated zoomScale');
  assert.equal(reloadedEp1.renderedVideo, null, 'renderedVideo must remain invalidated in episode-data.json');
  assert.equal(reloadedEp1.status, 'translated', 'translated episode must revert from completed to translated, not uploaded');

  // Folder-scoped update must propagate into EP2 episode-data.json too
  await applyScopedVideoEditSettings('series_ve', null, {
    enableMirrorFlip: false,
    zoomScale: 1.12,
  }, { scope: 'folder', projectsDir: tmpProjects });

  const reloadedEp2 = await readEpisodeMetadataAsync('series_ve', 'ep_2', { projectsDir: tmpProjects, skipDiskHydration: true });
  assert.equal(reloadedEp2.videoEditSettings.zoomScale, 1.12, 'folder update must persist into ep_2 episode-data.json');
  assert.equal(reloadedEp2.renderedVideo, null, 'ep_2 renderedVideo must be invalidated');
});

test('P0-BE-4: persistEpisodeScriptData preserves cross-episode seriesSpeakerMap in series-data.json', async (t) => {
  const tmpProjects = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'b2_spk_'));
  t.after(async () => {
    closeAllSeriesListWatchers();
    await fs.promises.rm(tmpProjects, { recursive: true, force: true });
  });

  saveSeriesMetadata({
    id: 'series_spk',
    title: 'Speaker Test',
    seriesSpeakerMap: {
      'ឡុង ឈិន': {
        speakerId: 'char_long_chen',
        characterId: 'char_long_chen',
        name: 'ឡុង ឈិន',
        speakerName: 'ឡុង ឈិន',
        voiceGender: 'male',
        gender: 'male',
        khmerVoiceId: 'km-KH-PisethNeural',
        voiceId: 'km-KH-PisethNeural',
        hasVerifiedName: true,
        userOverridden: true,
      },
    },
    episodes: [
      { id: 'ep_1', episodeNumber: 1, title: 'EP1' },
      { id: 'ep_2', episodeNumber: 2, title: 'EP2' },
    ],
  }, { projectsDir: tmpProjects });

  await persistEpisodeScriptData({
    seriesId: 'series_spk',
    episodeId: 'ep_2',
    projectsDir: tmpProjects,
    scriptData: {
      segments: [
        { id: 1, startSec: 0, endSec: 2, speaker: 'ស៊ូ យ៉ាន', gender: 'female', voiceGender: 'female', khmerText: 'សួស្តី!' },
      ],
    },
    seriesSpeakerMap: {
      'ស៊ូ យ៉ាន': {
        speakerId: 'char_su_yan',
        characterId: 'char_su_yan',
        name: 'ស៊ូ យ៉ាន',
        speakerName: 'ស៊ូ យ៉ាន',
        voiceGender: 'female',
        gender: 'female',
        khmerVoiceId: 'km-KH-SreymomNeural',
        voiceId: 'km-KH-SreymomNeural',
        userOverridden: true,
        hasVerifiedName: true,
      },
    },
  });

  const seriesData = JSON.parse(
    await fs.promises.readFile(path.join(tmpProjects, 'series_spk', 'series-data.json'), 'utf8')
  );
  assert.ok(seriesData.seriesSpeakerMap['ឡុង ឈិន'], 'Existing EP1 speaker must be preserved in series-data.json');
  assert.ok(seriesData.seriesSpeakerMap['ស៊ូ យ៉ាន'], 'New EP2 speaker must be merged into series-data.json');
});

test('P0-BE-8a: sync saveSeriesMetadata invalidates seriesListCache immediately', async (t) => {
  const tmpProjects = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'b2_slc_'));
  t.after(async () => {
    closeAllSeriesListWatchers();
    await fs.promises.rm(tmpProjects, { recursive: true, force: true });
  });

  saveSeriesMetadata({
    id: 'series_cache',
    title: 'Original Title',
    episodes: [{ id: 'ep_1', episodeNumber: 1, title: 'EP1' }],
  }, { projectsDir: tmpProjects });

  const first = await getSeriesListSummaryCached({ projectsDir: tmpProjects });
  assert.equal(first.series.length, 1);
  assert.equal(first.series[0].title, 'Original Title');

  // Mutate via sync saveSeriesMetadata -> must invalidate cached summary immediately
  saveSeriesMetadata({
    id: 'series_cache',
    title: 'Updated Sync Title',
    episodes: [{ id: 'ep_1', episodeNumber: 1, title: 'EP1' }],
  }, { projectsDir: tmpProjects });

  const second = await getSeriesListSummaryCached({ projectsDir: tmpProjects });
  assert.equal(second.series[0].title, 'Updated Sync Title', 'seriesListCache must not serve stale data after sync saveSeriesMetadata');
  invalidateSeriesListCache(null, tmpProjects);
});

test('P0-BE-8b: resetEpisodeState deletes ONLY chunk cache files belonging to the target series+episode', async (t) => {
  const tmpProjects = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'b2_rst_'));
  const { uploadsDir } = require('../utils/pathUtils');
  const chunksDir = path.resolve(uploadsDir, 'cache', 'chunks');
  const targetChunk = path.join(chunksDir, `chunk_test_target_${Date.now()}.json`);
  const otherChunk = path.join(chunksDir, `chunk_test_other_${Date.now()}.json`);

  t.after(async () => {
    closeAllSeriesListWatchers();
    await fs.promises.rm(tmpProjects, { recursive: true, force: true });
    await fs.promises.unlink(targetChunk).catch(() => {});
    await fs.promises.unlink(otherChunk).catch(() => {});
  });

  await fs.promises.mkdir(chunksDir, { recursive: true });
  await fs.promises.writeFile(targetChunk, JSON.stringify({ seriesId: 'series_reset_a', episodeId: 'ep_1', data: [] }), 'utf8');
  await fs.promises.writeFile(otherChunk, JSON.stringify({ seriesId: 'series_other_b', episodeId: 'ep_9', data: [] }), 'utf8');

  saveSeriesMetadata({
    id: 'series_reset_a',
    title: 'Reset A',
    episodes: [
      { id: 'ep_1', episodeNumber: 1, title: 'EP1', scriptData: { segments: [{ id: 1, khmerText: 'សួស្តី' }] } },
    ],
  }, { projectsDir: tmpProjects });

  await resetEpisodeState('series_reset_a', 'ep_1', { resetType: 'script', projectsDir: tmpProjects });

  assert.equal(fs.existsSync(targetChunk), false, 'Target episode chunk cache must be deleted');
  assert.equal(fs.existsSync(otherChunk), true, 'Unrelated series chunk cache must NOT be deleted');
});

test('P0-BE-9a: cancelTtsJob aborts the active AbortController signal passed to in-flight segment synthesis', async (t) => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'b2_tts_abort_'));
  t.after(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  let observedAborted = false;
  let startedResolve;
  const startedPromise = new Promise((r) => { startedResolve = r; });

  const runPromise = generateBatchSegmentsAudio(
    [{ id: 1, khmer: 'សួស្តីពិភពលោក' }],
    tmpDir,
    {
      seriesId: 'tmp_abort_series',
      episodeId: 'ep_1',
      generateSingleFn: async (_seg, _dir, opts) => {
        startedResolve();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 10000);
          opts.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            observedAborted = true;
            const err = new Error('Cancelled');
            err.code = 'TTS_CANCELLED';
            reject(err);
          }, { once: true });
        });
      },
    }
  );

  await startedPromise;
  const killRes = cancelTtsJob('tmp_abort_series:ep_1');
  assert.equal(killRes.count, 1);
  await runPromise;
  assert.equal(observedAborted, true, 'cancelTtsJob must trigger AbortController.abort() for active synthesis');
});

test('P0-BE-9b: Stage 6 backoff sleep aborts immediately on AbortSignal without waiting 2-10s', async () => {
  const controller = new AbortController();
  const startedAt = Date.now();
  let calls = 0;

  await assert.rejects(
    () => generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.DIALOGUE,
      reconciledSegments: [
        { id: 1, segmentId: 1, startSec: 0, endSec: 2, duration: 2, originalChineseText: '你好', speaker: 'តួអង្គ' },
      ],
      durationSec: 5,
      signal: controller.signal,
      retryDelayMs: 5000,
      batchSize: 1,
      aiClient: {
        models: {
          generateContent: async () => {
            calls++;
            // Trigger abort right after 503 enters backoff sleep
            setTimeout(() => controller.abort(), 40);
            const err = new Error('503 UNAVAILABLE: overloaded');
            err.status = 503;
            throw err;
          },
        },
      },
    }),
    (err) => err?.name === 'AbortError' || err?.code === 'JOB_CANCELLED'
  );

  const elapsedMs = Date.now() - startedAt;
  assert.equal(calls, 1);
  assert.ok(elapsedMs < 1000, `Expected immediate abort during 503 backoff, took ${elapsedMs}ms`);
});

test('P0-BE-7 & P0-BE-9c: FFmpeg spawns drain stderr and register with processRegistry', () => {
  const speedSrc = fs.readFileSync(path.join(__dirname, '../services/segmentSpeedService.js'), 'utf8');
  assert.match(speedSrc, /registerProcess\(proc/);
  assert.match(speedSrc, /proc\.stderr\.on\("data"/);

  const mixSrc = fs.readFileSync(path.join(__dirname, '../services/ffmpeg/ffmpegAudioMixAndDucking.js'), 'utf8');
  assert.match(mixSrc, /registerProcess\(child/);
  assert.match(mixSrc, /finally\s*\{[\s\S]*intermediateChunkPaths/);
});
