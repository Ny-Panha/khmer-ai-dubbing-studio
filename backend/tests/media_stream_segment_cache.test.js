const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { uploadsDir } = require('../utils/pathUtils');
const {
  getMediaCacheControl,
  VIDEO_CHUNK_SIZE,
  WAV_CHUNK_SIZE,
} = require('../middleware/mediaStream');
const mediaStream = require('../middleware/mediaStream');

test('caps open-ended video and large WAV range responses', () => {
  assert.equal(VIDEO_CHUNK_SIZE, 2 * 1024 * 1024);
  assert.equal(WAV_CHUNK_SIZE, 1 * 1024 * 1024);
});

test('caches immutable segment MP3s while streamed media remains uncached', () => {
  assert.equal(
    getMediaCacheControl('/uploads/ep_1_seg_48_km-KH-PisethNeural_voice_ab12cd34.mp3', false),
    'public, max-age=31536000, immutable'
  );
  assert.equal(
    getMediaCacheControl('/uploads/projects/series/episodes/ep_1/audio/segment_48_speed_1.2000_1700000000000.mp3', false),
    'public, max-age=31536000, immutable'
  );
  assert.equal(getMediaCacheControl('/uploads/full_audio.mp3', false), 'public, max-age=3600');
  assert.equal(getMediaCacheControl('/uploads/video.mp4', true), 'no-store');
  assert.equal(getMediaCacheControl('/uploads/large.wav', true), 'no-store');
});

test('streams source and proxy MP4 ranges without cache validators', async (t) => {
  const tempDir = path.join(uploadsDir, `test_media_stream_${Date.now()}`);
  const server = express().use(mediaStream).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const fileContent = Buffer.alloc(VIDEO_CHUNK_SIZE + 32, 7);
  const files = ['episode_source.mp4', 'source-proxy.mp4'].map((name) => path.join(tempDir, name));

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  await fs.promises.mkdir(tempDir, { recursive: true });
  await Promise.all(files.map((filePath) => fs.promises.writeFile(filePath, fileContent)));

  for (const filePath of files) {
    const url = `${baseUrl}/${path.relative(uploadsDir, filePath).replace(/\\/g, '/')}`;
    const response = await fetch(url, { headers: { Range: 'bytes=0-' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('etag'), null);
    assert.equal(response.headers.get('last-modified'), null);
    assert.equal((await response.arrayBuffer()).byteLength, VIDEO_CHUNK_SIZE);

    const revalidatedRange = await fetch(url, {
      headers: { Range: 'bytes=0-15', 'If-None-Match': '"stale-etag"' },
    });
    assert.equal(revalidatedRange.status, 206);
    assert.equal((await revalidatedRange.arrayBuffer()).byteLength, 16);

    // P0-BE-2: Inverted Range (end < start) must return HTTP 416 without crashing or hanging
    const invertedRange = await fetch(url, {
      headers: { Range: 'bytes=500-100' },
    });
    assert.equal(invertedRange.status, 416);
    assert.equal(invertedRange.headers.get('content-range'), `bytes */${fileContent.byteLength}`);
  }
});

test('returns HTTP 304 Not Modified for non-range immutable MP3 with matching If-None-Match (P1-BE-5)', async (t) => {
  const tempDir = path.join(uploadsDir, `test_media_304_${Date.now()}`);
  const server = express().use(mediaStream).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const mp3File = path.join(tempDir, 'ep_1_seg_7_km-KH-PisethNeural_voice_deadbeef.mp3');
  const mp3Bytes = Buffer.alloc(1024, 0x55);

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  await fs.promises.mkdir(tempDir, { recursive: true });
  await fs.promises.writeFile(mp3File, mp3Bytes);

  const url = `${baseUrl}/${path.relative(uploadsDir, mp3File).replace(/\\/g, '/')}`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const etag = first.headers.get('etag');
  assert.ok(etag && etag.length > 0, 'Non-streamed MP3 must include ETag');
  assert.equal((await first.arrayBuffer()).byteLength, mp3Bytes.byteLength);

  // Matching If-None-Match returns 304 with empty body
  const second = await fetch(url, { headers: { 'If-None-Match': etag } });
  assert.equal(second.status, 304);
  assert.equal(second.headers.get('etag'), etag);
  assert.equal((await second.arrayBuffer()).byteLength, 0);

  // Mismatched If-None-Match returns full 200
  const third = await fetch(url, { headers: { 'If-None-Match': '"different-etag"' } });
  assert.equal(third.status, 200);
  assert.equal((await third.arrayBuffer()).byteLength, mp3Bytes.byteLength);
});
