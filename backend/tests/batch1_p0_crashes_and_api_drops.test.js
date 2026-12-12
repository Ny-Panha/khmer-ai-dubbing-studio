const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');

const ROOT_DIR = path.resolve(__dirname, '../..');

test('P0-FE-1: useClipOperations destructures selectedSegmentId and frontend oxlint enforces no-undef', () => {
  const hookSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'frontend/src/hooks/useClipOperations.js'),
    'utf8'
  );
  const sigMatch = hookSrc.match(/export function useClipOperations\(\{([\s\S]*?)\}\)/);
  assert.ok(sigMatch, 'Expected useClipOperations destructured parameter signature');
  assert.match(sigMatch[1], /\bselectedSegmentId\b/, 'useClipOperations must destructure selectedSegmentId');

  const oxlintCfg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'frontend/.oxlintrc.json'), 'utf8')
  );
  assert.equal(oxlintCfg.rules['no-undef'], 'error', 'frontend/.oxlintrc.json must enforce no-undef as error');
});

test('P0-FE-2: runSingleVoice safely reads onInvalidateRenderedPreviewRef?.current without undeclared fallback', () => {
  const runnerSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'frontend/src/features/dubbing-runner/singleEpisodeRunners.js'),
    'utf8'
  );
  assert.doesNotMatch(
    runnerSrc,
    /onInvalidateRenderedPreviewRef\.current\s*\|\|\s*onInvalidateRenderedPreview\b/,
    'runSingleVoice must not fall back to undeclared identifier onInvalidateRenderedPreview'
  );
  assert.match(
    runnerSrc,
    /onInvalidateRenderedPreviewRef\?\.current/,
    'runSingleVoice must safely optional-chain onInvalidateRenderedPreviewRef?.current'
  );
});

test('P0-FE-3: renderVideoApi forwards separationPreset, fightSfxOnly, Custom BGM, and videoAdSettings', async () => {
  const mediaApiUrl = pathToFileURL(
    path.join(ROOT_DIR, 'frontend/src/services/api/mediaApi.js')
  ).href;
  const { renderVideoApi } = await import(mediaApiUrl);

  const originalFetch = global.fetch;
  let capturedUrl = null;
  let capturedBody = null;
  global.fetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true, videoUrl: '/uploads/out.mp4' }),
    };
  };

  try {
    await renderVideoApi({
      videoId: 'ep_1_source.mp4',
      projectName: 'Demo',
      seriesId: 'series_demo',
      episodeId: 'ep_1',
      aspectRatio: '9:16',
      separationPreset: 'fight_sfx',
      fightSfxOnly: true,
      enableCustomBgm: true,
      customBgmPath: '/uploads/bgm/epic.mp3',
      customBgmUrl: '/uploads/bgm/epic.mp3',
      videoAdSettings: { enabled: true, clips: [{ id: 'ad-1' }] },
    });

    assert.equal(capturedUrl, '/api/render-video');
    assert.equal(capturedBody.separationPreset, 'fight_sfx');
    assert.equal(capturedBody.fightSfxOnly, true);
    assert.equal(capturedBody.enableCustomBgm, true);
    assert.equal(capturedBody.customBgmPath, '/uploads/bgm/epic.mp3');
    assert.equal(capturedBody.customBgmUrl, '/uploads/bgm/epic.mp3');
    assert.deepEqual(capturedBody.videoAdSettings, { enabled: true, clips: [{ id: 'ad-1' }] });
  } finally {
    global.fetch = originalFetch;
  }
});

test('P0-FE-4: generateAudioApi forwards AbortSignal and generateScriptApi forwards ocrOnly', async () => {
  const audioApiUrl = pathToFileURL(
    path.join(ROOT_DIR, 'frontend/src/services/api/audioApi.js')
  ).href;
  const pipelineApiUrl = pathToFileURL(
    path.join(ROOT_DIR, 'frontend/src/services/api/pipelineApi.js')
  ).href;
  const { generateAudioApi } = await import(audioApiUrl);
  const { generateScriptApi } = await import(pipelineApiUrl);

  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true, segments: [], data: { segments: [] } }),
    };
  };

  try {
    const controller = new AbortController();
    await generateAudioApi({
      segments: [{ id: 1, khmer: 'សួស្តី' }],
      seriesId: 'series_demo',
      episodeId: 'ep_1',
      signal: controller.signal,
    });
    assert.equal(calls[0].url, '/api/generate-audio');
    assert.equal(calls[0].init.signal, controller.signal, 'generateAudioApi must pass AbortSignal to fetch');

    await generateScriptApi({
      videoId: 'ep_1.mp4',
      mode: 'dialogue',
      generationMode: 'ocr_only',
      ocrOnly: true,
      seriesId: 'series_demo',
      episodeId: 'ep_1',
    });
    assert.equal(calls[1].url, '/api/generate-script');
    assert.equal(calls[1].body.ocrOnly, true, 'generateScriptApi must forward ocrOnly flag');
  } finally {
    global.fetch = originalFetch;
  }
});

test('P0-BE-1: POST /api/generate-audio awaits delegated handlers so rejections return HTTP JSON with 0 unhandledRejections', async (t) => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'batch1_tts_route_'));
  const singleHandlerPath = require.resolve('../routes/audio/ttsSingleSegmentHandler');
  const pathUtilsPath = require.resolve('../utils/pathUtils');
  const ttsRoutesPath = require.resolve('../routes/audio/ttsGenerateRoutes');

  const origSingleCache = require.cache[singleHandlerPath];
  const origPathUtilsCache = require.cache[pathUtilsPath];
  const origTtsRoutesCache = require.cache[ttsRoutesPath];

  const realPathUtils = require('../utils/pathUtils');
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  t.after(async () => {
    process.off('unhandledRejection', onUnhandled);
    if (origSingleCache) require.cache[singleHandlerPath] = origSingleCache;
    else delete require.cache[singleHandlerPath];
    if (origPathUtilsCache) require.cache[pathUtilsPath] = origPathUtilsCache;
    else delete require.cache[pathUtilsPath];
    if (origTtsRoutesCache) require.cache[ttsRoutesPath] = origTtsRoutesCache;
    else delete require.cache[ttsRoutesPath];
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  // Stub pathUtils.ensureProjectDirs to use tmpDir so zero folders are written to uploads/
  require.cache[pathUtilsPath] = {
    id: pathUtilsPath,
    filename: pathUtilsPath,
    loaded: true,
    exports: {
      ...realPathUtils,
      ensureProjectDirs: () => ({
        projectDir: tmpDir,
        videoDir: tmpDir,
        audioDir: tmpDir,
        subDir: tmpDir,
        cleanName: 'tmp_proj',
        cleanSeries: 'tmp_series',
        cleanEpisode: 'ep_1',
        isEpisode: true,
      }),
    },
  };

  // Stub single-segment handler to reject asynchronously with TTS_RATE_LIMIT
  require.cache[singleHandlerPath] = {
    id: singleHandlerPath,
    filename: singleHandlerPath,
    loaded: true,
    exports: {
      handleSingleSegmentTts: async () => {
        const err = new Error('Simulated 429 rate limit');
        err.code = 'TTS_RATE_LIMIT';
        err.status = 429;
        err.retryAfterSec = 3;
        throw err;
      },
    },
  };

  delete require.cache[ttsRoutesPath];
  const { registerTtsGenerateRoutes } = require('../routes/audio/ttsGenerateRoutes');

  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerTtsGenerateRoutes(router);
  app.use('/api', router);

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const res = await fetch(`${baseUrl}/api/generate-audio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seriesId: 'tmp_series',
        episodeId: 'ep_1',
        segment: { id: 1, khmer: 'សួស្តីពិភពលោក' },
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 429);
    assert.equal(body.success, false);
    assert.equal(body.code, 'TTS_RATE_LIMIT');
    assert.equal(unhandled.length, 0, 'Delegated async rejection must be caught with 0 unhandledRejections');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
