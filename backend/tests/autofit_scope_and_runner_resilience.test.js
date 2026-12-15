'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { uploadsDir, ensureProjectDirs } = require('../utils/pathUtils');
const {
  createAllowedAutoFitAudioPathChecker,
  buildAutoFitWorkItems,
  probeAutoFitDurationsInParallel,
} = require('../routes/audio/audioAutoFitHandler');
const {
  buildAutoFitMediaScope,
  resolveAutoFitSegmentAudioPath,
  persistAutoFitSegmentsLocked,
} = require('../routes/audio/audioAutoFitPersistence');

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
  return {
    location: { hostname, port },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
}

test('1. Scoped Auto-Fit resolution skips cross-project directory crawls, supports cache clips, and enforces containment', () => {
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const decoySeries = `decoy_autofit_${suffix}`;
  const targetSeries = `target_autofit_${suffix}`;
  const decoyDirs = ensureProjectDirs(decoySeries, 'ep_1', decoySeries);
  const targetDirs = ensureProjectDirs(targetSeries, 'ep_37', targetSeries);
  const cacheDir = path.join(uploadsDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  const decoyClip = path.join(decoyDirs.audioDir, 'decoy_secret.mp3');
  const epClipBareName = 'ep_ep_37_seg_1_km-KH-PisethNeural_voice_1111.mp3';
  const epClipPath = path.join(targetDirs.audioDir, epClipBareName);
  const epClip2Path = path.join(targetDirs.audioDir, 'ep_ep_37_seg_2_km-KH-SreymomNeural_voice_2222.mp3');
  const sharedCacheFile = `tts_shared_${suffix}.mp3`;
  const sharedCachePath = path.join(cacheDir, sharedCacheFile);

  fs.writeFileSync(decoyClip, Buffer.alloc(256, 0x11));
  fs.writeFileSync(epClipPath, Buffer.alloc(256, 0x22));
  fs.writeFileSync(epClip2Path, Buffer.alloc(256, 0x33));
  fs.writeFileSync(sharedCachePath, Buffer.alloc(256, 0x44));

  const projectsRoot = path.resolve(uploadsDir, 'projects');
  const origReaddirSync = fs.readdirSync;
  let scannedProjectsRoot = 0;

  try {
    fs.readdirSync = function patchedReaddirSync(target, ...rest) {
      if (path.resolve(String(target)) === projectsRoot) {
        scannedProjectsRoot += 1;
      }
      return origReaddirSync.call(fs, target, ...rest);
    };

    const scope = buildAutoFitMediaScope(targetSeries, 'ep_37');
    const allow = createAllowedAutoFitAudioPathChecker(targetSeries, 'ep_37');

    const segments = [
      // Bare audioFile only (previously forced scanUnscopedProjectsSync across every project!)
      { id: 1, startSec: 0, endSec: 2, audioFile: epClipBareName },
      // Full audioPath + audioUrl + bare audioFile
      {
        id: 2,
        startSec: 2,
        endSec: 4,
        audioFile: path.basename(epClip2Path),
        audioPath: epClip2Path,
        audioUrl: `/uploads/projects/${targetSeries}/episodes/ep_37/audio/${path.basename(epClip2Path)}?t=123`,
      },
      // Shared /uploads/cache/ clip
      {
        id: 3,
        startSec: 4,
        endSec: 6,
        audioFile: sharedCacheFile,
        audioUrl: `/uploads/cache/${sharedCacheFile}?t=456`,
      },
      // Cross-series leak attempt (must be blocked)
      {
        id: 4,
        startSec: 6,
        endSec: 8,
        audioFile: 'decoy_secret.mp3',
        audioPath: decoyClip,
        audioUrl: `/uploads/projects/${decoySeries}/episodes/ep_1/audio/decoy_secret.mp3`,
      },
      // Path traversal attempt (must be blocked)
      {
        id: 5,
        startSec: 8,
        endSec: 10,
        audioFile: '../../server.js',
        audioPath: path.resolve(__dirname, '../server.js'),
      },
    ];

    const workItems = buildAutoFitWorkItems(segments, null, allow, scope);
    assert.equal(scannedProjectsRoot, 0, 'Scoped Auto-Fit must NEVER scan projects root');
    assert.deepEqual(
      workItems.map((w) => w.seg.id),
      [1, 2, 3],
      'Valid episode + shared cache segments must resolve while cross-series/traversal paths are rejected'
    );
    assert.equal(path.resolve(workItems[0].resolvedAudio), path.resolve(epClipPath));
    assert.equal(path.resolve(workItems[1].resolvedAudio), path.resolve(epClip2Path));
    assert.equal(path.resolve(workItems[2].resolvedAudio), path.resolve(sharedCachePath));

    assert.equal(
      resolveAutoFitSegmentAudioPath({ audioFile: 'decoy_secret.mp3' }, scope, allow),
      null,
      'Unowned file in sibling project must not resolve under target scope'
    );
  } finally {
    fs.readdirSync = origReaddirSync;
    fs.rmSync(decoyDirs.seriesDir, { recursive: true, force: true });
    fs.rmSync(targetDirs.seriesDir, { recursive: true, force: true });
    fs.rmSync(sharedCachePath, { force: true });
  }
});

test('2. persistAutoFitSegmentsLocked & probeAutoFitDurationsInParallel exit cleanly when aborted', async () => {
  const seriesId = `autofit_abort_${Date.now()}`;
  const episodeId = 'ep_1';
  const dirs = ensureProjectDirs(seriesId, episodeId, seriesId);
  const clipPath = path.join(dirs.audioDir, 'clip_1.mp3');
  fs.writeFileSync(clipPath, Buffer.alloc(256, 0x55));

  const originalSeg = {
    id: 1,
    startSec: 0,
    endSec: 2,
    audioPath: clipPath,
    audioStartSec: 0,
    audioEndSec: 2.5,
    speed: 1.0,
  };
  const seriesPath = path.join(dirs.seriesDir, 'series.json');
  fs.writeFileSync(seriesPath, JSON.stringify({
    id: seriesId,
    title: 'Abort Guard Test',
    episodes: [{ id: episodeId, scriptData: { segments: [originalSeg] } }],
  }));

  try {
    const abortState = { aborted: true };
    const probed = await probeAutoFitDurationsInParallel(
      [{ idx: 0, seg: originalSeg, resolvedAudio: clipPath, slotDur: 2 }],
      abortState,
      () => true,
      buildAutoFitMediaScope(seriesId, episodeId)
    );
    assert.equal(probed.size, 0, 'Aborted probe must not process items');

    const mutatedSeg = { ...originalSeg, speed: 1.45, _wasAutoFitted: true };
    await persistAutoFitSegmentsLocked(seriesId, episodeId, [mutatedSeg], true, { abortState });
    const storedSeries = JSON.parse(fs.readFileSync(seriesPath, 'utf8'));
    assert.equal(storedSeries.episodes[0].autoFitted, undefined, 'Aborted Auto-Fit must not persist autoFitted flag');
  } finally {
    fs.rmSync(dirs.seriesDir, { recursive: true, force: true });
  }
});

test('3. Frontend runner isolates autofit concurrency from voice=6, aborts timed-out refresh, and kills timed-out Auto-Fit', async () => {
  const ctxSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx'),
    'utf8'
  );
  const useSeriesSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/hooks/useSeriesManager.js'),
    'utf8'
  );
  const runnersSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'),
    'utf8'
  );

  // Voice concurrency ref must only apply when stepType === 'voice', keeping autofit at default 3
  assert.match(ctxSrc, /stepType === 'voice' && \(options\?\.episodeConcurrency === undefined/);
  assert.match(ctxSrc, /refreshController\.abort\(\)/);
  assert.match(ctxSrc, /refreshOriginEpisode\(epId, \{ signal: refreshController\.signal \}\)/);
  assert.match(useSeriesSrc, /fetchEpisode\(sId, epId, options\?\.signal, 'high', null\)/);
  assert.match(runnersSrc, /createTimedAbortSignal\(signal,\s*25000\)/);

  const audioApiUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/services/api/audioApi.js')
  ).href;
  const {
    autoFitSpeechSpeedApi,
    getSeparationProgressApi,
    getSeparationStatusApi,
  } = await import(audioApiUrl);

  const origWindow = global.window;
  const origFetch = global.fetch;
  try {
    global.window = createFakeWindow('localhost', '5175');

    const seenCalls = [];
    global.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      seenCalls.push({ url: urlStr, method: init?.method || 'GET' });
      if (urlStr.includes('/api/audio/autofit-speed')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return createJsonResponse({ success: true, progress: 50, status: 'separating' });
    };

    await getSeparationProgressApi('ep_2.mp4', { seriesId: 'FanChaXiaoHua', episodeId: 'ep_2' });
    await getSeparationStatusApi('ep_2.mp4', { seriesId: 'FanChaXiaoHua', episodeId: 'ep_2' });
    assert.equal(
      seenCalls[0].url.startsWith('http://127.0.0.1:5000/api/audio/separation-progress'),
      true,
      'getSeparationProgressApi must route via direct :5000 to avoid :5175 batch POST socket starvation'
    );
    assert.equal(
      seenCalls[1].url,
      'http://127.0.0.1:5000/api/audio/separation-status',
      'getSeparationStatusApi must route via direct :5000'
    );

    await assert.rejects(
      () => autoFitSpeechSpeedApi({ seriesId: 'FanChaXiaoHua', episodeId: 'ep_37', timeoutMs: 25 }),
      /Auto-Fit request timed out/
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(
      seenCalls.some((c) => c.url === 'http://127.0.0.1:5000/api/audio/autofit-kill'),
      'Timed-out autoFitSpeechSpeedApi must fire best-effort /api/audio/autofit-kill via direct :5000'
    );
  } finally {
    if (origWindow === undefined) delete global.window;
    else global.window = origWindow;
    global.fetch = origFetch;
  }
});
