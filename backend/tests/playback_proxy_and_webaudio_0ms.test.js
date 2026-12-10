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

describe('Part 2: WebAudioScheduler 0ms voice trigger, bounded lookahead, throttle & decode auto-schedule', () => {
  it('defaults to 40-clip LRU cache, 15s/6-clip lookahead, 500ms throttle, and <= 2 concurrent decodes', async (t) => {
    assert.equal(DEFAULT_MAX_CACHED_BUFFERS, 40);
    assert.equal(DEFAULT_PRELOAD_LOOKAHEAD_SEC, 15);
    assert.equal(DEFAULT_PRELOAD_MAX_CLIPS, 6);
    assert.equal(DEFAULT_MAX_CONCURRENT_DECODES, 2);
    assert.equal(PRELOAD_THROTTLE_MS, 500);

    const scheduler = new WebAudioScheduler();
    assert.equal(scheduler.lruCache.maxBuffers, 40);
    assert.equal(scheduler.lruCache.maxConcurrent, 2);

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

    // 10 clips spread across 0s..36s; only the default 15s window is preloaded automatically.
    const segments = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      audioStartSec: i * 4,
      audioEndSec: i * 4 + 2.5,
      audioDurationSec: 2.5,
      audioUrl: `/uploads/projects/s1/episodes/ep1/audio/seg_${i + 1}.mp3`,
    }));

    // First call starts at most 2 concurrent decodes (not 10!)
    const startedFirst = scheduler.preloadUpcoming(segments, 0);
    assert.equal(startedFirst, 2, 'must cap concurrent background decodes to 2');
    assert.equal(fetchedUrls.length, 2);

    // Calling again immediately within 500ms is throttled (0 new work!)
    const startedThrottled = scheduler.preloadUpcoming(segments, 0);
    assert.equal(startedThrottled, 0, 'must throttle preloadUpcoming within 500ms');

    // Finish first 2 decodes and force next wave; still respects the 2-load limit.
    resolvers.splice(0).forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(scheduler.lruCache.size(), 2);

    const startedNext = scheduler.preloadUpcoming(segments, 0, 45, { force: true });
    assert.equal(startedNext, 2);
    assert.equal(fetchedUrls.length, 4);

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

  it('does not repopulate an evicted URL with an in-flight stale AudioBuffer', async (t) => {
    const cache = new AudioBufferLRUCache(4);
    let resolveFetch;
    let resolveDecode;
    t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { resolveFetch = resolve; }));
    const ctx = {
      decodeAudioData: () => new Promise((resolve) => { resolveDecode = resolve; }),
    };
    const pending = cache.loadAndDecode('/audio/28_piseth.mp3', ctx);
    resolveFetch({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) });
    await new Promise((resolve) => setTimeout(resolve, 0));

    cache.evictByUrl('/audio/28_piseth.mp3');
    resolveDecode({
      sampleRate: 24000,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(24).fill(0.25),
    });

    assert.equal(await pending, null);
    assert.equal(cache.size(), 0);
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

  it('usePlayerAudioSync wires 40-buffer cache, seek pool retention, and diagnostics render gating', () => {
    const syncSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/components/player/usePlayerAudioSync.js'),
      'utf8'
    );
    assert.ok(syncSrc.includes('new WebAudioScheduler()'), 'WebAudioScheduler must use its default 40-clip LRU cache');
    assert.ok(syncSrc.includes('preloadPriorityWindow('), 'must priority-preload clicked/seeked clip + next 6 clips');
    assert.ok(syncSrc.includes('scheduleIdlePrewarm('), 'must gently idle pre-warm clips when paused');
    assert.ok(
      syncSrc.includes('abortPendingSegmentLoads({ releaseAudioPool: false })'),
      'handleSeeking must preserve already-buffered audio pool elements for 0ms seek playback'
    );
    assert.ok(syncSrc.includes('showDiagnosticsRef.current'), 'must gate diagnostics state updates to avoid playback re-renders');
  });

  it('clamps overrun audio at visual clip endSec in Live Preview, Waveform slicing, and FFmpeg Export (zero Gap leak)', async () => {
    const os = require('node:os');
    const { spawnSync } = require('node:child_process');
    const { FFMPEG_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');
    const {
      buildSegmentMixFilterChain,
      createSynchronizedNarrationAudio,
    } = require('../services/ffmpeg/ffmpegAudioMixAndDucking');

    // Verify TimelineTracksCanvas slices waveform peaks 1:1 to renderedDuration window instead of squishing full overrun file
    const canvasSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'),
      'utf8'
    );
    assert.ok(canvasSrc.includes('peaksStartFrac'), 'TimelineTracksCanvas must slice waveform peaks using peaksStartFrac');
    assert.ok(canvasSrc.includes('peaksEndFrac'), 'TimelineTracksCanvas must slice waveform peaks using peaksEndFrac');

    // Verify FFmpeg filter chain emits atrim + 15ms tail fade-out when audio exceeds timeline boundary even with audioTrimmed: false
    const clampedChain = buildSegmentMixFilterChain({
      id: 6,
      startSec: 15.8,
      endSec: 17.2,
      audioStartSec: 15.8,
      audioEndSec: 17.2,
      finalAudioDuration: 2.2,
      durSec: 2.2,
      audioTrimmed: false,
      userTrimmed: false,
    }, null, 15800, null);
    assert.ok(clampedChain.includes('atrim=start=0:duration=1.4'), `Overrun untrimmed #6 must clamp via atrim=1.4s (got: ${clampedChain})`);
    assert.ok(clampedChain.includes('afade=t=out:st=1.385:d=0.015:curve=hsin'), 'Overrun clamp must add 15ms tail fade-out before Gap');

    // Real FFmpeg PCM RMS verification: 2.2s MP3 in a 1.4s timeline window [0.8s..2.2s] followed by empty Gap [2.2s..3.0s]
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_gap_clamp_'));
    try {
      const longClipPath = path.join(tmpDir, 'seg_6_2200ms.mp3');
      const shortLeadPath = path.join(tmpDir, 'seg_5_500ms.mp3');
      const mixedSinglePath = path.join(tmpDir, 'mixed_single.mp3');
      const mixedMultiPath = path.join(tmpDir, 'mixed_multi.mp3');

      assert.equal(spawnSync(FFMPEG_PATH, [
        '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.2',
        '-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '48k', longClipPath,
      ], { windowsHide: true }).status, 0);
      assert.equal(spawnSync(FFMPEG_PATH, [
        '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=0.4',
        '-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '48k', shortLeadPath,
      ], { windowsHide: true }).status, 0);

      // Single-segment export path
      await createSynchronizedNarrationAudio([{
        id: 6,
        startSec: 0.8,
        endSec: 2.2, // 1.4s visual block before Gap [2.2..3.0]
        audioStartSec: 0.8,
        audioEndSec: 2.2,
        audioDurationSec: 2.2,
        finalAudioDuration: 2.2,
        audioTrimmed: false,
        userTrimmed: false,
        audioPath: longClipPath,
      }], mixedSinglePath);

      // Multi-segment export path (Clip #5 [0..0.4] + Overrun Clip #6 [0.8..2.2] + Gap [2.2..3.0])
      await createSynchronizedNarrationAudio([
        {
          id: 5,
          startSec: 0.0,
          endSec: 0.4,
          audioStartSec: 0.0,
          audioEndSec: 0.4,
          audioDurationSec: 0.4,
          finalAudioDuration: 0.4,
          audioTrimmed: false,
          audioPath: shortLeadPath,
        },
        {
          id: 6,
          startSec: 0.8,
          endSec: 2.2,
          audioStartSec: 0.8,
          audioEndSec: 2.2,
          audioDurationSec: 2.2,
          finalAudioDuration: 2.2,
          audioTrimmed: false,
          userTrimmed: false,
          audioPath: longClipPath,
        },
      ], mixedMultiPath);

      const measureRms = (filePath, startSec, endSec) => {
        const res = spawnSync(FFMPEG_PATH, [
          '-v', 'error', '-i', filePath, '-ac', '1', '-ar', '24000', '-f', 'f32le', '-',
        ], { maxBuffer: 20 * 1024 * 1024, windowsHide: true });
        assert.equal(res.status, 0);
        const samples = new Float32Array(res.stdout.buffer, res.stdout.byteOffset, Math.floor(res.stdout.byteLength / 4));
        const sIdx = Math.floor(startSec * 24000);
        const eIdx = Math.min(samples.length, Math.floor(endSec * 24000));
        if (eIdx <= sIdx) return 0;
        let sumSq = 0;
        for (let i = sIdx; i < eIdx; i++) sumSq += samples[i] * samples[i];
        return Math.sqrt(sumSq / (eIdx - sIdx));
      };

      for (const outPath of [mixedSinglePath, mixedMultiPath]) {
        const voiceRms = measureRms(outPath, 0.90, 2.10);
        const gapRms = measureRms(outPath, 2.24, 2.95);
        assert.ok(voiceRms > 0.05, `Audible voice must be present inside #6 window [0.9..2.1] (rms=${voiceRms})`);
        assert.ok(gapRms < 0.005, `Ghost speech must NOT leak past 2.2s into Gap (gapRms=${gapRms})`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('EP3 #5 (4.5s MP3 in 3.0s slot) clamps cleanly before #6 in FFmpeg narration and invalidates stale pre-clamp master signatures', async () => {
    const os = require('node:os');
    const { spawnSync } = require('node:child_process');
    const { FFMPEG_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');
    const { createSynchronizedNarrationAudio } = require('../services/ffmpeg/ffmpegAudioMixAndDucking');
    const { computeMasterAudioSignature } = require('../services/ttsService');
    const { readEpisodeMetadataAsync } = require('../services/episode/episodeStorageAsync');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_ep3_overlap_'));
    try {
      const seg5Mp3 = path.join(tmpDir, 'seg_5_4500ms.mp3');
      const seg6Mp3 = path.join(tmpDir, 'seg_6_1400ms.mp3');
      const masterOut = path.join(tmpDir, 'ep3_master_clamped.mp3');

      // #5: 4.5s MP3 inside 3.0s slot [0.0..3.0s], followed by #6 at [3.1..4.5s]
      assert.equal(spawnSync(FFMPEG_PATH, [
        '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4.5',
        '-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '48k', seg5Mp3,
      ], { windowsHide: true }).status, 0);
      assert.equal(spawnSync(FFMPEG_PATH, [
        '-y', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1.4',
        '-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '48k', seg6Mp3,
      ], { windowsHide: true }).status, 0);

      await createSynchronizedNarrationAudio([
        {
          id: 5,
          startSec: 0.0,
          endSec: 3.0,
          audioStartSec: 0.0,
          audioEndSec: 4.5, // Stale un-clamped audioEndSec overhanging into #6
          audioDurationSec: 4.5,
          finalAudioDuration: 4.5,
          audioTrimmed: false,
          userTrimmed: false,
          audioPath: seg5Mp3,
        },
        {
          id: 6,
          startSec: 3.1,
          endSec: 4.5,
          audioStartSec: 3.1,
          audioEndSec: 4.5,
          audioDurationSec: 1.4,
          finalAudioDuration: 1.4,
          audioTrimmed: false,
          userTrimmed: false,
          audioPath: seg6Mp3,
        },
      ], masterOut);

      const res = spawnSync(FFMPEG_PATH, [
        '-v', 'error', '-i', masterOut, '-ac', '1', '-ar', '24000', '-f', 'f32le', '-',
      ], { maxBuffer: 20 * 1024 * 1024, windowsHide: true });
      assert.equal(res.status, 0);
      const samples = new Float32Array(res.stdout.buffer, res.stdout.byteOffset, Math.floor(res.stdout.byteLength / 4));
      const rmsRange = (a, b) => {
        const s = Math.floor(a * 24000);
        const e = Math.min(samples.length, Math.floor(b * 24000));
        let sum = 0;
        for (let i = s; i < e; i++) sum += samples[i] * samples[i];
        return Math.sqrt(sum / Math.max(1, e - s));
      };

      const seg5Rms = rmsRange(0.2, 2.8);
      const betweenRms = rmsRange(3.025, 3.085); // 60ms silence buffer between #5 (end=3.0) and #6 (start=3.1)
      const seg6Rms = rmsRange(3.15, 4.35);
      assert.ok(seg5Rms > 0.05, `#5 must be clearly audible inside its 0..3.0s slot (rms=${seg5Rms})`);
      assert.ok(betweenRms < 0.005, `#5 must NOT bleed past 3.0s toward #6 (betweenRms=${betweenRms})`);
      assert.ok(seg6Rms > 0.05, `#6 must play clearly audibly inside 3.1..4.5s (rms=${seg6Rms})`);

      // computeMasterAudioSignature must change when boundary/clamp fields change
      const sigUnclamped = computeMasterAudioSignature([
        { id: 5, audioPath: seg5Mp3, startSec: 12.7, endSec: 17.2, audioEndSec: 17.2, audioDurationSec: 4.5 },
        { id: 6, audioPath: seg6Mp3, startSec: 15.8, endSec: 17.2, audioEndSec: 17.2, audioDurationSec: 1.4 },
      ]);
      const sigClamped = computeMasterAudioSignature([
        { id: 5, audioPath: seg5Mp3, startSec: 12.7, endSec: 15.7, audioEndSec: 15.7, audioDurationSec: 3.0, audioTrimmed: true },
        { id: 6, audioPath: seg6Mp3, startSec: 15.8, endSec: 17.2, audioEndSec: 17.2, audioDurationSec: 1.4 },
      ]);
      assert.notEqual(sigClamped, sigUnclamped, 'Clamping #5 boundary must invalidate Master Audio Signature');

      // readEpisodeMetadataAsync clears stale pre-clamp fullAudioUrl on ep_3
      const tmpProjects = path.join(tmpDir, 'projects');
      const epAudioDir = path.join(tmpProjects, 'series_ep3_heal', 'episodes', 'ep_3', 'audio');
      fs.mkdirSync(epAudioDir, { recursive: true });
      const epMaster = path.join(epAudioDir, 'ep_3_narration_khmer.mp3');
      fs.copyFileSync(masterOut, epMaster);
      fs.writeFileSync(`${epMaster}.sig`, 'legacy_pre_clamp_sig_7017c244', 'utf8');
      fs.writeFileSync(path.join(epAudioDir, 'ep_ep_3_seg_5_voice.mp3'), Buffer.alloc(1024, 0x33));
      fs.writeFileSync(path.join(tmpProjects, 'series_ep3_heal', 'series.json'), JSON.stringify({
        id: 'series_ep3_heal',
        title: 'Heal EP3 Test',
        episodes: [{ id: 'ep_3', episodeNumber: 3, isSummary: true, audioOutdated: false }],
      }));
      fs.writeFileSync(path.join(tmpProjects, 'series_ep3_heal', 'episodes', 'ep_3', 'episode-data.json'), JSON.stringify({
        id: 'ep_3',
        fullAudioUrl: '/uploads/projects/series_ep3_heal/episodes/ep_3/audio/ep_3_narration_khmer.mp3?t=12345',
        fullAudioPath: epMaster,
        masterAudioSignature: 'legacy_pre_clamp_sig_7017c244',
        scriptData: {
          hasScript: true,
          segments: [
            {
              id: 5,
              startSec: 12.7,
              endSec: 15.7,
              audioStartSec: 12.7,
              audioEndSec: 17.2,
              audioDurationSec: 4.5,
              audioUrl: '/uploads/projects/series_ep3_heal/episodes/ep_3/audio/ep_ep_3_seg_5_voice.mp3',
              audioPath: path.join(epAudioDir, 'ep_ep_3_seg_5_voice.mp3'),
              ttsStatus: 'ready',
            },
          ],
        },
      }));

      const healedEp3 = await readEpisodeMetadataAsync('series_ep3_heal', 'ep_3', { projectsDir: tmpProjects });
      assert.equal(healedEp3.fullAudioUrl, null, 'Stale pre-clamp fullAudioUrl must be cleared on ep_3 hydration');
      assert.equal(healedEp3.fullAudioPath, null);
      assert.equal(healedEp3.masterAudioSignature, null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
