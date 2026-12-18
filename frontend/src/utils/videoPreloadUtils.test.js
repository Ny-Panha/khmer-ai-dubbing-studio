import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  episodeHasVideo,
  resolveEpisodeRawVideoUrl,
  resolveNextAutoPlayEpisode,
  resolveNextEpisodeVideoSource,
  shouldPreloadNextEpisodeVideo,
  NextEpisodeVideoPreloader,
} from './videoPreloadUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

test('resolveNextEpisodeVideoSource resolves upcoming episode video and skips empty placeholders', () => {
  const episodes = [
    { id: 'ep_1', video: { videoUrl: '/uploads/projects/s1/episodes/ep_1/ep1.mp4', thumbnailUrl: '/uploads/t1.jpg' } },
    { id: 'ep_2_empty' },
    { id: 'ep_3', videoFile: '/uploads/projects/s1/episodes/ep_3/ep3.mp4' },
  ];

  assert.equal(resolveEpisodeRawVideoUrl(episodes[0]), '/uploads/projects/s1/episodes/ep_1/ep1.mp4');
  const nextFrom1 = resolveNextEpisodeVideoSource({ episodes, currentEpisodeId: 'ep_1' });
  assert.deepEqual(nextFrom1, {
    episodeId: 'ep_3',
    rawVideoUrl: '/uploads/projects/s1/episodes/ep_3/ep3.mp4',
    thumbnailUrl: null,
  });
  assert.equal(resolveNextEpisodeVideoSource({ episodes, currentEpisodeId: 'ep_3' }), null);
});

test('auto-next and preloader never skip unhydrated summary episodes (ep_3..ep_50) to jump to hydrated ep_51', () => {
  const episodes = [
    { id: 'ep_1', hasVideo: true, isSummary: true, video: null },
    { id: 'ep_2', hasVideo: true, video: { videoUrl: '/uploads/projects/s1/episodes/ep_2/ep_2_source.mp4' } },
    { id: 'ep_3', hasVideo: true, isSummary: true, video: null },
    { id: 'ep_4', hasVideo: true, isSummary: true, video: {} },
    { id: 'ep_51', hasVideo: true, video: { videoUrl: '/uploads/projects/s1/episodes/ep_51/ep_51_source.mp4' } },
  ];

  assert.equal(episodeHasVideo(episodes[2]), true);
  assert.equal(episodeHasVideo(episodes[3]), true);
  assert.equal(episodeHasVideo({ id: 'ep_empty', hasVideo: false, video: null }), false);
  assert.equal(episodeHasVideo({ id: 'ep_empty_obj', video: {} }), false);

  // Auto-next from ep_2 must advance to ep_3, never skip summary episodes to ep_51
  const nextAuto = resolveNextAutoPlayEpisode({ episodes, currentEpisodeId: 'ep_2' });
  assert.equal(nextAuto?.id, 'ep_3');

  // Preloader must stop at ep_3 (returning null since ep_3 URL isn't hydrated yet) instead of preloading ep_51
  const nextPreload = resolveNextEpisodeVideoSource({ episodes, currentEpisodeId: 'ep_2' });
  assert.equal(nextPreload, null);
});

test('shouldPreloadNextEpisodeVideo gates on current readyState >= 2 and last-12s window while playing', () => {
  const base = {
    nextVideoUrl: 'http://localhost:5000/uploads/ep2.mp4',
    currentVideoUrl: 'http://localhost:5000/uploads/ep1.mp4',
    currentVideoReadyState: 4,
    currentTime: 5,
    duration: 60,
    isPlaying: true,
    isVideoSeeking: false,
    isVideoBuffering: false,
  };

  assert.equal(shouldPreloadNextEpisodeVideo({ ...base, currentVideoReadyState: 1, isPlaying: false }), false);
  assert.equal(shouldPreloadNextEpisodeVideo({ ...base, isVideoSeeking: true, isPlaying: false }), false);
  assert.equal(shouldPreloadNextEpisodeVideo({ ...base, isVideoBuffering: true, isPlaying: false }), false);
  assert.equal(shouldPreloadNextEpisodeVideo({ ...base, isPlaying: false }), true);
  assert.equal(shouldPreloadNextEpisodeVideo({ ...base, currentTime: 20, duration: 60, isPlaying: true }), false);
  assert.equal(shouldPreloadNextEpisodeVideo({ ...base, currentTime: 50, duration: 60, isPlaying: true }), true);
  assert.equal(shouldPreloadNextEpisodeVideo({ ...base, nextVideoUrl: base.currentVideoUrl, isPlaying: false }), false);
});

test('NextEpisodeVideoPreloader warms byte-0 206 range, captures & caches poster, releases detached video, and aborts cleanly', async () => {
  const fetchCalls = [];
  const detachedVideos = [];

  const createMockVideo = () => {
    const listeners = new Map();
    const v = {
      muted: false,
      playsInline: false,
      preload: '',
      crossOrigin: '',
      srcAttr: null,
      paused: false,
      loadCalls: 0,
      removedSrc: false,
      readyState: 4,
      videoWidth: 1280,
      videoHeight: 720,
      setAttribute(name, val) {
        if (name === 'src') this.srcAttr = val;
      },
      removeAttribute(name) {
        if (name === 'src') {
          this.srcAttr = null;
          this.removedSrc = true;
        }
      },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type, fn) {
        if (listeners.get(type) === fn) listeners.delete(type);
      },
      pause() {
        this.paused = true;
      },
      load() {
        this.loadCalls += 1;
        if (this.srcAttr && listeners.has('loadeddata')) {
          queueMicrotask(() => {
            const fn = listeners.get('loadeddata');
            listeners.delete('loadeddata');
            if (fn) fn();
          });
        }
      },
    };
    detachedVideos.push(v);
    return v;
  };

  let bodyCancelled = 0;
  const preloader = new NextEpisodeVideoPreloader({
    maxPosters: 2,
    rangeBytes: 524288,
    fetchFn: async (url, opts) => {
      fetchCalls.push({ url, range: opts?.headers?.Range, signal: opts?.signal });
      return {
        ok: true,
        status: 206,
        body: {
          cancel: async () => {
            bodyCancelled += 1;
          },
        },
      };
    },
    createVideoElFn: createMockVideo,
    captureFrameFn: (v) => `data:image/jpeg;base64,FRAME_${v.srcAttr}`,
  });

  const ok = await preloader.warm('http://localhost:5000/uploads/ep2.mp4', { capturePoster: true });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(ok, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].range, 'bytes=0-524287');
  assert.equal(bodyCancelled, 1);
  assert.equal(detachedVideos.length, 1);
  assert.equal(detachedVideos[0].preload, 'auto');
  assert.equal(detachedVideos[0].playsInline, true);
  assert.equal(detachedVideos[0].muted, true);
  assert.equal(detachedVideos[0].removedSrc, true, 'Detached probe <video> must release src immediately after poster capture');
  assert.equal(
    preloader.getPoster('http://localhost:5000/uploads/ep2.mp4'),
    'data:image/jpeg;base64,FRAME_http://localhost:5000/uploads/ep2.mp4'
  );

  // Repeat warm() for same URL is deduplicated
  await preloader.warm('http://localhost:5000/uploads/ep2.mp4', { capturePoster: true });
  assert.equal(fetchCalls.length, 1);

  // Poster LRU evicts oldest beyond maxPosters=2
  preloader.rememberPoster('u2', 'p2');
  preloader.rememberPoster('u3', 'p3');
  assert.equal(preloader.getPoster('http://localhost:5000/uploads/ep2.mp4'), null);
  assert.equal(preloader.getPoster('u2'), 'p2');
  assert.equal(preloader.getPoster('u3'), 'p3');

  preloader.destroy();
  assert.equal(preloader.getPoster('u2'), null);
});

test('Backend mediaStream serves HTTP 206 Partial Content for head, open-ended, and suffix ranges without abort crashes', async () => {
  const express = require('../../../backend/node_modules/express');
  const { uploadsDir } = require('../../../backend/utils/pathUtils');
  const mediaStreamRouter = require('../../../backend/middleware/mediaStream');

  // mediaStream resolves strictly against uploadsDir; use a unique temporary dir cleaned up in finally.
  const testSubdirName = `_test_stream_206_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const testDir = path.join(uploadsDir, testSubdirName);
  const testMp4 = path.join(testDir, 'sample.mp4');
  fs.mkdirSync(testDir, { recursive: true });
  const payload = Buffer.alloc(5 * 1024 * 1024, 0x41);
  // Write distinct tail bytes to confirm suffix-range accuracy
  Buffer.from('MOOV_TAIL_OK').copy(payload, payload.length - 12);
  fs.writeFileSync(testMp4, payload);

  const app = express();
  app.use('/uploads', mediaStreamRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/uploads/${testSubdirName}/sample.mp4`;

  try {
    // 1. Head range probe (512KB) -> 206 Partial Content
    const resHead = await fetch(baseUrl, { headers: { Range: 'bytes=0-524287' } });
    assert.equal(resHead.status, 206);
    assert.equal(resHead.headers.get('accept-ranges'), 'bytes');
    assert.equal(resHead.headers.get('content-range'), `bytes 0-524287/${payload.length}`);
    assert.equal(resHead.headers.get('cache-control'), 'no-store');
    await resHead.body?.cancel();

    // 2. Open-ended range -> 206 capped at 4MB VIDEO_CHUNK_SIZE
    const resOpen = await fetch(baseUrl, { headers: { Range: 'bytes=0-' } });
    assert.equal(resOpen.status, 206);
    assert.equal(resOpen.headers.get('content-range'), `bytes 0-${4 * 1024 * 1024 - 1}/${payload.length}`);
    await resOpen.body?.cancel();

    // 3. Suffix range (moov-at-end probe) -> 206 last 12 bytes
    const resSuffix = await fetch(baseUrl, { headers: { Range: 'bytes=-12' } });
    assert.equal(resSuffix.status, 206);
    assert.equal(resSuffix.headers.get('content-range'), `bytes ${payload.length - 12}-${payload.length - 1}/${payload.length}`);
    const tailText = await resSuffix.text();
    assert.equal(tailText, 'MOOV_TAIL_OK');

    // 4. Rapid client abort mid-stream does not crash server
    const ac = new AbortController();
    const abortPromise = fetch(baseUrl, { headers: { Range: 'bytes=0-' }, signal: ac.signal })
      .then((r) => {
        ac.abort();
        return r.arrayBuffer().catch(() => null);
      })
      .catch(() => null);
    await abortPromise;
    const resAfterAbort = await fetch(baseUrl, { headers: { Range: 'bytes=0-15' } });
    assert.equal(resAfterAbort.status, 206);
    await resAfterAbort.arrayBuffer();
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

test('VideoPlayerPreview.jsx wires preload="auto", playsInline, poster, readyState>=2 overlay clear, and next-episode preload', () => {
  const playerSrc = fs.readFileSync(
    path.resolve(__dirname, '../components/player/VideoPlayerPreview.jsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(path.resolve(__dirname, '../App.jsx'), 'utf8');

  assert.ok(playerSrc.includes('preload="auto"'));
  assert.ok(playerSrc.includes('playsInline'));
  assert.ok(playerSrc.includes('poster={activePosterUrl}'));
  assert.ok(playerSrc.includes('onLoadedData={handleVideoReady}'));
  assert.ok(playerSrc.includes('onCanPlay={handleVideoReady}'));
  assert.ok(playerSrc.includes('onSeeked={handleInternalSeeked}'));
  assert.ok(playerSrc.includes('video.readyState >= 2'));
  assert.ok(playerSrc.includes('NextEpisodeVideoPreloader'));
  assert.ok(appSrc.includes('nextEpisodeVideoUrl={nextEpisodeVideoInfo?.rawVideoUrl || null}'));
  assert.ok(appSrc.includes('resolveNextAutoPlayEpisode({ episodes: eps, currentEpisodeId: curEpId })'));
  assert.ok(appSrc.includes('eps.filter((ep) => episodeHasVideo(ep))'));
});
