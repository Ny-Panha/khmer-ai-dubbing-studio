'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..');

let WebAudioScheduler;
let AudioBufferLRUCache;
let DEFAULT_MAX_CACHED_BUFFERS;
let DEFAULT_PRELOAD_LOOKAHEAD_SEC;
let DEFAULT_PRELOAD_MAX_CLIPS;
let DEFAULT_MAX_CONCURRENT_DECODES;
let PRELOAD_THROTTLE_MS;

function loadProxyPureHelpers() {
  const src = fs.readFileSync(path.join(ROOT, 'frontend/src/hooks/useProxyPreview.js'), 'utf8');
  const endMarker = 'export function useProxyPreview(';
  const endIdx = src.indexOf(endMarker);
  assert.ok(endIdx > 0, 'useProxyPreview export marker must exist');
  const snippet = src
    .slice(0, endIdx)
    .replace(/^import .*?;\r?\n/gm, '')
    .replace(/^export /gm, '');
  const fn = new Function(
    snippet +
      '\nreturn { PROXY_AUDIO_FIELDS, PROXY_EDIT_DEBOUNCE_MS, resolveProxyPreviewEndpoint, shouldDeferProxyPreviewRequest, buildProxyPreviewBody, selectProxyPlaybackSnapshot };'
  );
  return fn();
}

function createMockAudioContext({ state = 'running', currentTime = 10.0, bufferDuration = 3.0 } = {}) {
  const startedNodes = [];
  let resumeCalls = 0;
  let resumeResolver = null;
  const ctx = {
    state,
    currentTime,
    resume() {
      resumeCalls += 1;
      return new Promise((resolve) => {
        resumeResolver = () => {
          ctx.state = 'running';
          resolve();
        };
      });
    },
    resolveResume() {
      if (resumeResolver) resumeResolver();
    },
    getResumeCalls() {
      return resumeCalls;
    },
    decodeAudioData: async () => ({
      duration: bufferDuration,
      sampleRate: 24000,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(2400).fill(0.25),
    }),
    createBufferSource() {
      const node = {
        buffer: null,
        playbackRate: {
          value: 1,
          setValueAtTime(val) {
            this.value = val;
          },
        },
        connect() {},
        disconnect() {},
        stop() {
          node.stopped = true;
        },
        start(when, offset, duration) {
          node.started = { when, offset, duration, playbackRate: node.playbackRate.value };
          startedNodes.push(node);
        },
      };
      return node;
    },
    createGain() {
      return {
        gain: {
          value: 1,
          setValueAtTime() {},
          cancelScheduledValues() {},
          setValueCurveAtTime() {},
          linearRampToValueAtTime() {},
        },
        connect() {},
        disconnect() {},
      };
    },
  };
  return { ctx, startedNodes };
}

before(async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'frontend/src/utils/webAudioScheduler.js')).href);
  WebAudioScheduler = mod.WebAudioScheduler;
  AudioBufferLRUCache = mod.AudioBufferLRUCache;
  DEFAULT_MAX_CACHED_BUFFERS = mod.DEFAULT_MAX_CACHED_BUFFERS;
  DEFAULT_PRELOAD_LOOKAHEAD_SEC = mod.DEFAULT_PRELOAD_LOOKAHEAD_SEC;
  DEFAULT_PRELOAD_MAX_CLIPS = mod.DEFAULT_PRELOAD_MAX_CLIPS;
  DEFAULT_MAX_CONCURRENT_DECODES = mod.DEFAULT_MAX_CONCURRENT_DECODES;
  PRELOAD_THROTTLE_MS = mod.PRELOAD_THROTTLE_MS;
});

describe('Part 1: Proxy Preview vs Live Preview stability, CPU pause & speed parity', () => {
  it('useProxyPreview includes metadata-speed fields in signature and stays silent when active=false', () => {
    const helpers = loadProxyPureHelpers();

    // 1. Metadata-speed fields included in PROXY_AUDIO_FIELDS
    for (const field of ['speed', 'appliedSpeed', 'audioFileSpeed', 'baseAudioDurationSec', 'finalAudioDuration']) {
      assert.ok(helpers.PROXY_AUDIO_FIELDS.includes(field), `PROXY_AUDIO_FIELDS must include "${field}"`);
    }
    assert.ok(helpers.PROXY_EDIT_DEBOUNCE_MS >= 2000, 'edit debounce must be >= 2000ms');

    // 2. Signature changes whenever speed / finalAudioDuration / baseAudioDurationSec change
    const segBase = {
      id: 1,
      audioUrl: '/uploads/projects/s1/episodes/ep1/audio/seg1.mp3',
      audioStartSec: 1.0,
      audioEndSec: 3.0,
      speed: 1.0,
      appliedSpeed: 1.0,
      audioFileSpeed: 1.0,
      baseAudioDurationSec: 2.0,
      finalAudioDuration: 2.0,
    };
    const bodyNormal = helpers.buildProxyPreviewBody('/uploads/vid.mp4', [], [segBase], {}, '16:9', null, null, null, null);
    const bodyFast = helpers.buildProxyPreviewBody(
      '/uploads/vid.mp4',
      [],
      [{ ...segBase, speed: 1.45, finalAudioDuration: 1.38 }],
      {},
      '16:9',
      null,
      null,
      null,
      null
    );
    assert.notEqual(bodyNormal, bodyFast, 'speed/finalAudioDuration change must update proxy request body');
    assert.ok(bodyFast.includes('"baseAudioDurationSec":2'), 'baseAudioDurationSec must be serialized');
    assert.ok(bodyFast.includes('"finalAudioDuration":1.38'), 'finalAudioDuration must be serialized');
    assert.ok(bodyFast.includes('"speed":1.45'), 'speed must be serialized');

    // 3. Zero background requests when active=false (Live Preview)
    assert.equal(
      helpers.resolveProxyPreviewEndpoint({ active: false, seriesId: 's1', episodeId: 'ep1', videoUrl: '/uploads/v.mp4' }),
      null,
      'must return null endpoint when active=false'
    );
    assert.equal(
      helpers.resolveProxyPreviewEndpoint({ active: true, seriesId: 's1', episodeId: 'ep1', videoUrl: '/uploads/v.mp4' }),
      '/api/series/s1/episodes/ep1/proxy-preview'
    );

    // 4. Defer proxy requests while playing
    assert.equal(helpers.shouldDeferProxyPreviewRequest({ current: { paused: false } }), true);
    assert.equal(helpers.shouldDeferProxyPreviewRequest({ current: { paused: true } }), false);
  });

  it('App defaults editing previewMode to Live Preview and keeps Proxy Preview gated on active', () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/App.jsx'), 'utf8');
    assert.ok(
      appSrc.includes("playbackEffectiveRenderedVideo ? 'rendered' : 'live'"),
      'App.jsx must default previewMode to live when no rendered video is active'
    );
    assert.ok(
      appSrc.includes("active: !isHomeRoute && previewMode === 'proxy', videoRef"),
      'useProxyPreview must only be active when previewMode === proxy'
    );
  });
});

describe('Part 2: WebAudioScheduler 0ms voice trigger, wider lookahead, throttle & decode auto-schedule', () => {
  it('defaults to 160-clip LRU cache, 45s/24-clip lookahead, 500ms throttle, and <= 3 concurrent decodes', async (t) => {
    assert.equal(DEFAULT_MAX_CACHED_BUFFERS, 160);
    assert.equal(DEFAULT_PRELOAD_LOOKAHEAD_SEC, 45);
    assert.equal(DEFAULT_PRELOAD_MAX_CLIPS, 24);
    assert.equal(DEFAULT_MAX_CONCURRENT_DECODES, 3);
    assert.equal(PRELOAD_THROTTLE_MS, 500);

    const scheduler = new WebAudioScheduler();
    assert.equal(scheduler.lruCache.maxBuffers, 160);
    assert.equal(scheduler.lruCache.maxConcurrent, 3);

    const fetchedUrls = [];
    const resolvers = [];
    t.mock.method(globalThis, 'fetch', (url) => {
      fetchedUrls.push(url);
      return new Promise((resolve) => {
        resolvers.push(() =>
          resolve({
            ok: true,
            arrayBuffer: async () => new ArrayBuffer(8),
          })
        );
      });
    });

    const { ctx } = createMockAudioContext();
    scheduler.ctx = ctx;
    scheduler.ensureContext = () => ctx;

    // 10 clips spread across 0s..40s (all within default 45s lookahead!)
    const segments = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      audioStartSec: i * 4,
      audioEndSec: i * 4 + 2.5,
      audioDurationSec: 2.5,
      audioUrl: `/uploads/projects/s1/episodes/ep1/audio/seg_${i + 1}.mp3`,
    }));

    // First call starts at most 3 concurrent decodes (not 10!)
    const startedFirst = scheduler.preloadUpcoming(segments, 0);
    assert.equal(startedFirst, 3, 'must cap concurrent background decodes to 3');
    assert.equal(fetchedUrls.length, 3);

    // Calling again immediately within 500ms is throttled (0 new work!)
    const startedThrottled = scheduler.preloadUpcoming(segments, 0);
    assert.equal(startedThrottled, 0, 'must throttle preloadUpcoming within 500ms');

    // Finish first 3 decodes and force next wave -> picks clips 4, 5, 6 cleanly
    resolvers.splice(0).forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(scheduler.lruCache.size(), 3);

    const startedNext = scheduler.preloadUpcoming(segments, 0, 45, { force: true });
    assert.equal(startedNext, 3);
    assert.equal(fetchedUrls.length, 6);

    // Direct AudioBufferLRUCache check: priority=true gets +1 urgent slot even when 3 background decodes are in flight
    const standaloneCache = new AudioBufferLRUCache(160, { maxConcurrent: 3 });
    assert.equal(standaloneCache.maxBuffers, 160);
    standaloneCache.loadAndDecode('/uploads/a.mp3', ctx);
    standaloneCache.loadAndDecode('/uploads/b.mp3', ctx);
    standaloneCache.loadAndDecode('/uploads/c.mp3', ctx);
    assert.equal(await standaloneCache.loadAndDecode('/uploads/d.mp3', ctx), null, '4th background decode blocked');
    const urgentPromise = standaloneCache.loadAndDecode('/uploads/urgent.mp3', ctx, { priority: true });
    assert.ok(urgentPromise, 'priority=true active playhead decode must never be starved by background preloads');
    standaloneCache.clear();

    scheduler.destroy();
  });

  it('immediately schedules & plays a clip on decode completion if playhead is still inside its active window', async (t) => {
    const scheduler = new WebAudioScheduler();
    const { ctx, startedNodes } = createMockAudioContext({ state: 'running', currentTime: 20.0, bufferDuration: 3.0 });
    scheduler.ctx = ctx;
    scheduler.masterGain = { gain: { value: 1, setValueAtTime() {} } };

    let releaseFetch = null;
    t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => {
      releaseFetch = () =>
        resolve({
          ok: true,
          arrayBuffer: async () => new ArrayBuffer(16),
        });
    }));

    let liveTimelineSec = 5.2;
    const segments = [
      {
        id: 'seg_late',
        audioStartSec: 5.0,
        audioEndSec: 8.0,
        audioDurationSec: 3.0,
        audioFileSpeed: 1.0,
        speed: 1.0,
        audioUrl: '/uploads/projects/s1/episodes/ep1/audio/late.mp3',
      },
    ];

    // Clip is NOT cached yet when playhead arrives at 5.2s
    scheduler.syncAtTimelineTime({
      timelineNow: 5.2,
      playbackRate: 1.0,
      segments,
      getLiveTimelineNow: () => liveTimelineSec,
    });
    assert.equal(startedNodes.length, 0, 'cannot start before decode completes');
    assert.ok(releaseFetch, 'must kick off priority decode for active clip');

    // Advance playhead slightly to 5.35s while decode finishes
    liveTimelineSec = 5.35;
    releaseFetch();
    await new Promise((r) => setTimeout(r, 20));

    // Must IMMEDIATELY auto-schedule without waiting for another RAF tick!
    assert.equal(startedNodes.length, 1, 'decoded clip must auto-schedule immediately upon decode completion');
    assert.equal(scheduler.scheduledNodes.has('seg_late'), true);
    assert.ok(
      Math.abs(startedNodes[0].started.offset - 0.35) < 0.05,
      `expected play offset ~0.35s, got ${startedNodes[0].started.offset}`
    );

    scheduler.destroy();
  });

  it('does NOT auto-schedule a late-decoded clip if playback stopped or playhead left the clip window', async (t) => {
    const scheduler = new WebAudioScheduler();
    const { ctx, startedNodes } = createMockAudioContext({ state: 'running', currentTime: 20.0, bufferDuration: 2.0 });
    scheduler.ctx = ctx;
    scheduler.masterGain = { gain: { value: 1, setValueAtTime() {} } };

    let releaseFetch = null;
    t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => {
      releaseFetch = () =>
        resolve({
          ok: true,
          arrayBuffer: async () => new ArrayBuffer(16),
        });
    }));

    let liveTimelineSec = 5.2;
    const segments = [
      {
        id: 'seg_past',
        audioStartSec: 5.0,
        audioEndSec: 7.0,
        audioDurationSec: 2.0,
        audioUrl: '/uploads/projects/s1/episodes/ep1/audio/past.mp3',
      },
    ];

    scheduler.syncAtTimelineTime({
      timelineNow: 5.2,
      segments,
      getLiveTimelineNow: () => liveTimelineSec,
    });

    // Playhead jumped past clip end before decode finished
    liveTimelineSec = 9.5;
    releaseFetch();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(startedNodes.length, 0, 'must not play clip after playhead left its window');
    scheduler.destroy();
  });

  it('auto-triggers syncAtTimelineTime the instant a suspended AudioContext resumes', async () => {
    const scheduler = new WebAudioScheduler();
    const { ctx, startedNodes } = createMockAudioContext({ state: 'suspended', currentTime: 0, bufferDuration: 2.5 });
    scheduler.ctx = ctx;
    scheduler.masterGain = { gain: { value: 1, setValueAtTime() {} } };
    const clipUrl = '/uploads/projects/s1/episodes/ep1/audio/resume_clip.mp3';
    scheduler.lruCache.set(clipUrl, { duration: 2.5 }, 0);

    const segments = [
      {
        id: 'seg_resume',
        audioStartSec: 1.0,
        audioEndSec: 3.5,
        audioDurationSec: 2.5,
        audioUrl: clipUrl,
      },
    ];

    scheduler.syncAtTimelineTime({
      timelineNow: 1.2,
      segments,
      getLiveTimelineNow: () => 1.25,
    });
    assert.equal(ctx.getResumeCalls(), 1, 'must request resume once');
    assert.equal(startedNodes.length, 0, 'must not schedule while suspended');

    // Second call while still resuming must deduplicate resume()
    scheduler.syncAtTimelineTime({
      timelineNow: 1.22,
      segments,
      getLiveTimelineNow: () => 1.25,
    });
    assert.equal(ctx.getResumeCalls(), 1, 'must deduplicate concurrent resume() promises');

    // Browser unlocks AudioContext -> resolves resume() -> clip schedules IMMEDIATELY!
    ctx.currentTime = 4.0;
    ctx.resolveResume();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(startedNodes.length, 1, 'must immediately schedule active clip once AudioContext resumes');
    assert.equal(scheduler.scheduledNodes.has('seg_resume'), true);
    scheduler.destroy();
  });

  it('usePlayerAudioSync wires 160-buffer cache, seek pool retention, and diagnostics render gating', () => {
    const syncSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/components/player/usePlayerAudioSync.js'),
      'utf8'
    );
    assert.ok(syncSrc.includes('maxCachedBuffers: 160'), 'WebAudioScheduler must use 160-clip LRU cache');
    assert.ok(syncSrc.includes('preloadPriorityWindow('), 'must priority-preload clicked/seeked clip + next 6 clips');
    assert.ok(syncSrc.includes('scheduleIdlePrewarm('), 'must gently idle pre-warm clips when paused');
    assert.ok(
      syncSrc.includes('abortPendingSegmentLoads({ releaseAudioPool: false })'),
      'handleSeeking must preserve already-buffered audio pool elements for 0ms seek playback'
    );
    assert.ok(syncSrc.includes('showDiagnosticsRef.current'), 'must gate diagnostics state updates to avoid playback re-renders');
  });
});
