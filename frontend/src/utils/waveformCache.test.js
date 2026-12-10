import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureWaveformPeaks } from './waveformCache.js';

function installWaveformMocks(t) {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = {
    OfflineAudioContext: class {
      async decodeAudioData() {
        return {
          numberOfChannels: 1,
          length: 4,
          getChannelData: () => new Float32Array([0.1, 0.3, 0.2, 0.4]),
        };
      }
    },
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });
}

test('waveform loading fetches only segments intersecting the visible range', async (t) => {
  installWaveformMocks(t);
  const requestedUrls = [];
  globalThis.fetch = async (url) => {
    if (String(url).includes('/waveform-peaks')) {
      return { ok: true, json: async () => ({ peaks: {} }) };
    }
    requestedUrls.push(String(url));
    return {
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    };
  };

  await ensureWaveformPeaks({
    seriesId: 'waveform-visible-only',
    episodeId: 'ep_1',
    segments: [
      { audioUrl: '/uploads/before.mp3', audioStartSec: 1, audioEndSec: 3 },
      { audioUrl: '/uploads/visible.mp3', audioStartSec: 10, audioEndSec: 12 },
      { audioUrl: '/uploads/after.mp3', audioStartSec: 20, audioEndSec: 22 },
    ],
    visibleRange: { start: 9, end: 13 },
  });

  assert.deepEqual(requestedUrls, ['/uploads/visible.mp3']);
});

test('waveform loading uses the current voice path instead of a stale voice URL', async (t) => {
  installWaveformMocks(t);
  const requestedUrls = [];
  globalThis.fetch = async (url) => {
    if (String(url).includes('/waveform-peaks')) {
      return { ok: true, json: async () => ({ peaks: {} }) };
    }
    requestedUrls.push(String(url));
    return {
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    };
  };

  await ensureWaveformPeaks({
    seriesId: 'waveform-stale-voice-url',
    episodeId: 'ep_1',
    segments: [{
      id: 7,
      voiceId: 'km-KH-SreymomNeural',
      audioUrl: '/uploads/projects/waveform-stale-voice-url/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-PisethNeural_voice_old.mp3',
      audioPath: '/uploads/projects/waveform-stale-voice-url/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-SreymomNeural_voice_current.mp3',
      audioStartSec: 10,
      audioEndSec: 12,
    }],
    visibleRange: { start: 9, end: 13 },
  });

  assert.deepEqual(requestedUrls, [
    '/uploads/projects/waveform-stale-voice-url/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-SreymomNeural_voice_current.mp3',
  ]);
});

test('per-segment waveform decoding respects its concurrency limit', async (t) => {
  installWaveformMocks(t);
  let activeRequests = 0;
  let maxActiveRequests = 0;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes('/waveform-peaks')) {
      return { ok: true, json: async () => ({ peaks: {} }) };
    }
    if (options.method === 'POST') return { ok: true };
    activeRequests += 1;
    maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeRequests -= 1;
    return {
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    };
  };

  await ensureWaveformPeaks({
    seriesId: 'waveform-concurrency',
    episodeId: 'ep_1',
    segments: Array.from({ length: 5 }, (_, index) => ({
      audioUrl: `/uploads/concurrent-${index}.mp3`,
      audioStartSec: 10 + index,
      audioEndSec: 11 + index,
    })),
    visibleRange: { start: 9, end: 20 },
    concurrency: 2,
  });

  assert.equal(maxActiveRequests, 2);
});
