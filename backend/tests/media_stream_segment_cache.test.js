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
  }

});
