const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const mediaStream = require('../middleware/mediaStream');
const { uploadsDir } = require('../utils/pathUtils');
const { planRanges } = require('../services/proxyPreviewRenderer');

function requestRaw(port, reqPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('mediaStream returns HTTP 416 for out-of-range video requests (never 200 restart) and allows extended CORS headers', async (t) => {
  const testDir = path.join(uploadsDir, `test_stream_416_${Date.now()}`);
  fs.mkdirSync(testDir, { recursive: true });
  const mp4Path = path.join(testDir, 'sample.mp4');
  const mp3Path = path.join(testDir, 'sample.mp3');
  const videoBytes = Buffer.alloc(4096, 0x41);
  const audioBytes = Buffer.alloc(2048, 0x42);
  fs.writeFileSync(mp4Path, videoBytes);
  fs.writeFileSync(mp3Path, audioBytes);

  const app = express();
  app.use('/uploads', mediaStream);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (_) {}
  });

  const relDir = path.basename(testDir);

  // 1. OPTIONS preflight advertises extended CORS headers
  const optRes = await requestRaw(port, `/uploads/${relDir}/sample.mp4`, { method: 'OPTIONS' });
  assert.equal(optRes.status, 204);
  const allowHeaders = String(optRes.headers['access-control-allow-headers'] || '');
  for (const h of ['Range', 'If-None-Match', 'If-Modified-Since', 'Cache-Control', 'Pragma']) {
    assert.ok(allowHeaders.includes(h), `OPTIONS Access-Control-Allow-Headers must include ${h}`);
  }

  // 2. Video Range at/past EOF -> HTTP 416 (NOT 200 from byte 0)
  const eofRes = await requestRaw(port, `/uploads/${relDir}/sample.mp4`, {
    headers: { Range: `bytes=${videoBytes.length}-` },
  });
  assert.equal(eofRes.status, 416);
  assert.equal(eofRes.headers['content-range'], `bytes */${videoBytes.length}`);

  const pastEofRes = await requestRaw(port, `/uploads/${relDir}/sample.mp4`, {
    headers: { Range: `bytes=${videoBytes.length + 500}-` },
  });
  assert.equal(pastEofRes.status, 416);

  // 3. Valid video range -> 206 + Cache-Control: no-store
  const okVideoRes = await requestRaw(port, `/uploads/${relDir}/sample.mp4`, {
    headers: { Range: 'bytes=0-127' },
  });
  assert.equal(okVideoRes.status, 206);
  assert.equal(okVideoRes.headers['cache-control'], 'no-store');
  assert.equal(okVideoRes.body.length, 128);

  // 4. Non-video regenerating audio past EOF keeps resilient 200 fallback
  const audioPastEofRes = await requestRaw(port, `/uploads/${relDir}/sample.mp3`, {
    headers: { Range: `bytes=${audioBytes.length + 100}-` },
  });
  assert.equal(audioPastEofRes.status, 200);
  assert.equal(audioPastEofRes.body.length, audioBytes.length);
});

test('proxyPreviewRenderer.planRanges clamps overlapping clips monotonically without repeating scenes', () => {
  const ranges = planRanges([
    { start: 0, end: 30, sourceStart: 0 },
    { start: 22, end: 48, sourceStart: 22 },
    { start: 10, end: 25, sourceStart: 10 }, // fully covered overlap
  ], 60);

  // Must be strictly monotonic with zero overlap and total span 0..48
  assert.ok(ranges.length >= 1);
  assert.equal(ranges[0].start, 0);
  assert.equal(ranges[ranges.length - 1].end, 48);
  for (let i = 1; i < ranges.length; i++) {
    assert.ok(ranges[i].start >= ranges[i - 1].end - 1e-6, 'ranges must never overlap or rewind');
  }
  const totalDuration = ranges.reduce((acc, r) => acc + (r.end - r.start), 0);
  assert.ok(Math.abs(totalDuration - 48) < 1e-4, `expected 48s without scene duplication, got ${totalDuration}`);
});

test('Backend audio resolution fallthrough, yuv420p source proxy, and Step 4 selective_clean_bgm preservation', () => {
  const videoRoutesSrc = fs.readFileSync(path.join(__dirname, '../routes/videoRoutes.js'), 'utf8');
  const proxyServiceSrc = fs.readFileSync(path.join(__dirname, '../services/proxyPreviewService.js'), 'utf8');
  const sourceProxySrc = fs.readFileSync(path.join(__dirname, '../services/sourceProxyService.js'), 'utf8');

  // videoRoutes candidate fallthrough prioritizes audioUrl and falls through to audioPath/audioFile/rawAudioPath
  assert.ok(videoRoutesSrc.includes('seg.audioUrl,'), 'videoRoutes checks seg.audioUrl first');
  assert.ok(videoRoutesSrc.includes('seg.rawAudioPath,'), 'videoRoutes falls through to seg.rawAudioPath');
  // Preserve existing uncommitted Step 4 Clean BGM edit
  assert.ok(
    videoRoutesSrc.includes('path.basename(String(resolvedEpBgmPath || "")).toLowerCase() === "selective_clean_bgm.wav"'),
    'Step 4 selective_clean_bgm.wav inference must remain intact'
  );

  // proxyPreviewService iterates candidate fallbacks instead of dropping segment on stale audioPath
  assert.ok(proxyServiceSrc.includes('for (const cand of candidates)'), 'proxyPreviewService iterates all audio candidates');

  // sourceProxyService enforces yuv420p for Chromium H.264 compatibility
  assert.ok(sourceProxySrc.includes("'-pix_fmt', 'yuv420p'"), 'sourceProxyService outputs yuv420p');
});
