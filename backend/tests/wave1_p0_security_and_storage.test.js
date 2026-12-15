const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { pathToFileURL } = require('node:url');

const { uploadsDir, isSafeUploadPath } = require('../utils/pathUtils');
const { getCookiesStorageDir } = require('../services/ytDlpDownloadService');
const { resolveAdMediaPath } = require('../services/ffmpeg/ffmpegVideoAdsHelper');
const mediaStreamRouter = require('../middleware/mediaStream');

function requestServer(app, reqPath) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      http.get({ hostname: '127.0.0.1', port, path: reqPath }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c.toString('utf8'); });
        res.on('end', () => {
          server.close(() => resolve({ status: res.statusCode, body }));
        });
      }).on('error', (err) => {
        server.close(() => reject(err));
      });
    });
  });
}

test('Wave 1 P0: Cookies storage directory is strictly outside uploadsDir', () => {
  const cookiesDir = getCookiesStorageDir();
  assert.equal(isSafeUploadPath(cookiesDir, uploadsDir), false, 'cookies dir must NOT live inside web-served uploadsDir');
});

test('Wave 1 P0: mediaStream blocks internal folders (_cookies, cache, srt_jobs) and .json/.txt files', async () => {
  const app = express();
  app.use('/uploads', mediaStreamRouter);

  const blockedPaths = [
    '/uploads/_cookies/cookies_123.txt',
    '/uploads/cache/gemini_quota_usage.json',
    '/uploads/srt_jobs/srt_1/checkpoint.json',
    '/uploads/projects/demo/series.json',
  ];
  for (const p of blockedPaths) {
    const res = await requestServer(app, p);
    assert.equal(res.status, 403, `Expected 403 for blocked internal path ${p}, got ${res.status}`);
  }
});

test('Wave 1 P0: resolveAdMediaPath rejects frontend/public traversal bypass', () => {
  const traversal = path.join('frontend', 'public', '..', '..', 'backend', 'server.js');
  assert.equal(resolveAdMediaPath({ videoPath: traversal }), null);
  assert.equal(resolveAdMediaPath({ videoPath: '../../backend/server.js' }), null);
});

test('Wave 1 P0: saveVoiceSettings preserves flat UI edits over stale nested canonical mirrors', async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };

  try {
    const url = pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/projectStorage.js')).href;
    const mod = await import(url);

    // 1. Initial load creates object with both flat keys and nested canonical groups
    const initial = mod.loadSavedVoiceSettings();
    assert.equal(initial.aspectRatio, null);
    assert.equal(initial.exportVideo.aspectRatio, null);

    // 2. Simulate React UI handler updating flat keys while stale nested objects remain on the spread copy
    const edited = {
      ...initial,
      aspectRatio: '9:16',
      bgVolume: 0.15,
      duckingVolume: 0.15,
      khmerVolume: 1.6,
      voiceId: 'km-KH-SreymomNeural',
      zoomScale: 1.12,
      enableMirrorFlip: true,
      burnSubtitles: false,
    };
    mod.saveVoiceSettings(edited);

    // 3. Reload must keep ALL flat UI edits and sync nested canonical groups
    const reloaded = mod.loadSavedVoiceSettings();
    assert.equal(reloaded.aspectRatio, '9:16');
    assert.equal(reloaded.exportVideo.aspectRatio, '9:16');
    assert.equal(reloaded.bgVolume, 0.15);
    assert.equal(reloaded.audioMix.bgVolume, 0.15);
    assert.equal(reloaded.khmerVolume, 1.6);
    assert.equal(reloaded.audioMix.khmerVolume, 1.6);
    assert.equal(reloaded.voiceId, 'km-KH-SreymomNeural');
    assert.equal(reloaded.ttsDefaults.voiceId, 'km-KH-SreymomNeural');
    assert.equal(reloaded.zoomScale, 1.12);
    assert.equal(reloaded.exportVideo.zoomScale, 1.12);
    assert.equal(reloaded.enableMirrorFlip, true);
    assert.equal(reloaded.burnSubtitles, false);
  } finally {
    delete globalThis.localStorage;
  }
});
