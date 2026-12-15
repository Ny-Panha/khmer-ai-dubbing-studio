'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nodeModule = require('node:module');
const { spawnSync } = require('node:child_process');
const { fileURLToPath, pathToFileURL } = require('node:url');

const FFMPEG_PATH = require('@ffmpeg-installer/ffmpeg').path;
const { getOrCreateVideoThumbnails } = require('../services/ffmpeg/ffmpegProbeAndFrames');

let extensionResolveHook = null;

function ensureFrontendExtensionResolveHook() {
  if (extensionResolveHook || typeof nodeModule.registerHooks !== 'function') return;
  extensionResolveHook = nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const base = path.resolve(parentDir, specifier);
        for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

test.after(() => {
  if (extensionResolveHook && typeof extensionResolveHook.deregister === 'function') {
    extensionResolveHook.deregister();
    extensionResolveHook = null;
  }
});

function createJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: () => null },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  };
}

function createFakeWindow(hostname = 'localhost', port = '5175') {
  const listeners = new Map();
  return {
    location: { hostname, port },
    dispatchEvent(evt) {
      const type = evt?.type || String(evt);
      const set = listeners.get(type);
      if (!set) return true;
      for (const fn of [...set]) fn(evt);
      return true;
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      const wrapped = opts?.once
        ? (ev) => {
            listeners.get(type)?.delete(wrapped);
            fn(ev);
          }
        : fn;
      wrapped._orig = fn;
      listeners.get(type).add(wrapped);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (!set) return;
      for (const item of set) {
        if (item === fn || item._orig === fn) set.delete(item);
      }
    },
  };
}

test('1. fetchResilientGet retries ERR_NETWORK_CHANGED across both :5000 and /api without poisoning direct loopback', async () => {
  const clientUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/services/api/client.js')
  ).href;
  const { fetchResilientGet, resolveInteractiveApiUrl } = await import(clientUrl);

  const origWindow = global.window;
  const origFetch = global.fetch;
  try {
    const fakeWin = createFakeWindow('localhost', '5175');
    global.window = fakeWin;

    let callIndex = 0;
    const seenUrls = [];
    global.fetch = async (url) => {
      callIndex += 1;
      seenUrls.push(url);
      // Attempt 0: BOTH direct :5000 and same-origin /api fail (simulated Chromium ERR_NETWORK_CHANGED)
      if (callIndex <= 2) {
        throw new TypeError('Failed to fetch');
      }
      return createJsonResponse({ success: true, ok: true }, 200);
    };

    // Trigger OS 'online' quickly to verify early wakeup
    setTimeout(() => fakeWin.dispatchEvent({ type: 'online' }), 40);

    const res = await fetchResilientGet(
      '/api/series/FanChaXiaoHua/episodes/ep_7',
      { cache: 'no-store' },
      { retryDelaysMs: [1500, 2500] }
    );
    assert.equal(res.status, 200);
    // Direct :5000 must still be active on retry (not blacklisted for 60s when both failed)
    assert.equal(seenUrls[0], 'http://127.0.0.1:5000/api/series/FanChaXiaoHua/episodes/ep_7');
    assert.equal(seenUrls[1], '/api/series/FanChaXiaoHua/episodes/ep_7');
    assert.equal(seenUrls[2], 'http://127.0.0.1:5000/api/series/FanChaXiaoHua/episodes/ep_7');
    assert.equal(
      resolveInteractiveApiUrl('/api/health'),
      'http://127.0.0.1:5000/api/health',
      'Direct loopback must stay enabled after joint network-change failure'
    );
  } finally {
    if (origWindow === undefined) delete global.window;
    else global.window = origWindow;
    global.fetch = origFetch;
  }
});

test('2. runSingleVoice recovers summary-only ep_7 after transient ERR_NETWORK_CHANGED and never silently skips on persistent network failure', async () => {
  ensureFrontendExtensionResolveHook();
  const runnersUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js')
  ).href;
  const { runSingleVoice } = await import(runnersUrl);

  const origWindow = global.window;
  const origFetch = global.fetch;
  try {
    const fakeWin = createFakeWindow('localhost', '5175');
    global.window = fakeWin;

    const summaryEp7 = {
      id: 'ep_7',
      episodeNumber: 7,
      seriesId: 'FanChaXiaoHua',
      isSummary: true,
      hasScript: true,
      segmentCount: 37,
      summaryStats: { n: 37, sc: 37, vm: 37, ar: 0 },
    };

    const noopCtx = {
      activeSeries: { id: 'FanChaXiaoHua', episodes: [summaryEp7] },
      seriesId: 'FanChaXiaoHua',
      updateRunnerState: () => {},
      setRunnerLiveStats: () => {},
      markEpisodeActive: () => {},
      markEpisodeInactive: () => {},
      patchEpisode: () => {},
      isBatchRun: true,
    };

    // Case A: First hydration attempt fails with ERR_NETWORK_CHANGED; retry recovers and runs TTS
    let epFetchCount = 0;
    let ttsCalled = false;
    global.fetch = async (url) => {
      if (String(url).includes('/episodes/ep_7')) {
        epFetchCount += 1;
        if (epFetchCount <= 2) {
          setTimeout(() => fakeWin.dispatchEvent({ type: 'online' }), 20);
          throw new TypeError('Failed to fetch');
        }
        return createJsonResponse({
          success: true,
          episode: {
            ...summaryEp7,
            isSummary: false,
            scriptData: {
              hasScript: true,
              segments: [
                { id: 1, startSec: 0, endSec: 2, chineseText: '你好', khmer: 'សួស្ដី' },
              ],
            },
          },
        });
      }
      if (String(url).includes('/api/generate-audio')) {
        ttsCalled = true;
        return createJsonResponse({
          success: true,
          alreadyCompleted: true,
          validCount: 1,
          failedCount: 0,
          segments: [
            {
              id: 1,
              startSec: 0,
              endSec: 2,
              chineseText: '你好',
              khmer: 'សួស្ដី',
              audioUrl: '/uploads/projects/FanChaXiaoHua/episodes/ep_7/audio/seg_1.mp3',
              ttsStatus: 'ready',
            },
          ],
        });
      }
      return createJsonResponse({ success: true });
    };

    const recoveredResult = await runSingleVoice(summaryEp7, {}, null, noopCtx);
    assert.equal(recoveredResult.status, 'completed');
    assert.equal(ttsCalled, true, 'runSingleVoice must proceed to TTS after transient hydration recovery');

    // Case B: Persistent network error during hydration must THROW (not silently return SKIPPED no_segments)
    global.fetch = async (url) => {
      if (String(url).includes('/episodes/ep_7')) {
        setTimeout(() => fakeWin.dispatchEvent({ type: 'online' }), 10);
        throw new TypeError('Failed to fetch');
      }
      return createJsonResponse({ success: true });
    };

    await assert.rejects(
      () => runSingleVoice(summaryEp7, {}, null, noopCtx),
      /Failed to fetch/i,
      'Persistent network error during summary episode hydration must reject so runner retries instead of silently skipping'
    );
  } finally {
    if (origWindow === undefined) delete global.window;
    else global.window = origWindow;
    global.fetch = origFetch;
  }
});

test('3. fetchGeminiKeysStatusApi survives transient Failed to fetch via resilient GET retry', async () => {
  const pipelineApiUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/services/api/pipelineApi.js')
  ).href;
  const { fetchGeminiKeysStatusApi } = await import(pipelineApiUrl);

  const origWindow = global.window;
  const origFetch = global.fetch;
  try {
    const fakeWin = createFakeWindow('localhost', '5175');
    global.window = fakeWin;

    let attempts = 0;
    global.fetch = async (url) => {
      assert.match(String(url), /\/api\/gemini\/keys-status\?probe=stats/);
      attempts += 1;
      if (attempts <= 2) {
        setTimeout(() => fakeWin.dispatchEvent({ type: 'online' }), 20);
        throw new TypeError('Failed to fetch');
      }
      return createJsonResponse({ success: true, totalKeys: 8, keys: [] }, 200);
    };

    const data = await fetchGeminiKeysStatusApi({ probe: 'stats' });
    assert.equal(data.success, true);
    assert.equal(data.totalKeys, 8);
    assert.equal(attempts, 3);
  } finally {
    if (origWindow === undefined) delete global.window;
    else global.window = origWindow;
    global.fetch = origFetch;
  }
});

test('4. getOrCreateVideoThumbnails purges oversized stale pre-split thumbnails and regenerates accurate frames', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-thumb-stale-'));
  const epDir = path.join(tmpRoot, 'ep_1');
  const videoDir = path.join(epDir, 'video');
  const thumbDir = path.join(epDir, 'thumbnails');
  fs.mkdirSync(videoDir, { recursive: true });
  fs.mkdirSync(thumbDir, { recursive: true });

  try {
    const videoPath = path.join(videoDir, 'ep_1_source.mp4');
    const ff = spawnSync(
      FFMPEG_PATH,
      [
        '-y',
        '-f', 'lavfi',
        '-i', 'testsrc=duration=3:size=320x180:rate=25',
        '-c:v', 'libx264',
        '-g', '25',
        '-pix_fmt', 'yuv420p',
        videoPath,
      ],
      { windowsHide: true, encoding: 'utf8' }
    );
    assert.equal(ff.status, 0, `FFmpeg sample video failed: ${ff.stderr}`);

    // Seed 40 stale pre-split thumbnails (simulating 4040 stale frames left from a pre-split movie)
    for (let i = 1; i <= 40; i++) {
      const name = `thumb1s_${String(i).padStart(4, '0')}.jpg`;
      fs.writeFileSync(path.join(thumbDir, name), Buffer.from('stale'));
    }
    assert.equal(fs.readdirSync(thumbDir).length, 40);

    const thumbs = await getOrCreateVideoThumbnails(videoPath, epDir, 3);
    assert.ok(thumbs.length >= 1 && thumbs.length <= 10, `Expected regenerated 3s thumbnails, got ${thumbs.length}`);
    const remainingFiles = fs.readdirSync(thumbDir).filter((f) => f.startsWith('thumb1s_') && f.endsWith('.jpg'));
    assert.ok(remainingFiles.length <= 10, `Stale pre-split thumbnails must be purged, found ${remainingFiles.length}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('5. TimelineTracksCanvas FilmstripThumbImg includes onError retry and online recovery guard', () => {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/components/timeline/TimelineTracksCanvas.jsx'),
    'utf8'
  );
  assert.match(src, /const FILMSTRIP_RETRY_DELAYS_MS\s*=/);
  assert.match(src, /function FilmstripThumbImg/);
  assert.match(src, /onError=\{\(\) => \{/);
  assert.match(src, /window\.addEventListener\('online'/);
});
