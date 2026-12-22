import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  isAudioUrlForEpisodeScope,
  resolveSegmentAudioUrl,
  resolveSegmentStartSeconds,
  computeSegmentAudioSyncTarget,
  buildNextSpokenSegmentStartMap,
} from './audioSyncUtils.js';
import { WebAudioScheduler } from './webAudioScheduler.js';
import { SegmentAudioBlobCache, hasSegmentAudioReachedEnd } from './segmentAudioPool.js';
import { createAudioRecoveryManager } from './audioAutoRecovery.js';

function createMockAudioContext() {
  const createdSources = [];
  return {
    state: 'running',
    currentTime: 0,
    destination: { id: 'dest' },
    createGain() {
      return {
        gain: {
          value: 1,
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          setTargetAtTime() {},
          setValueCurveAtTime() {},
          cancelScheduledValues() {},
        },
        connect() {},
        disconnect() {},
      };
    },
    createBufferSource() {
      const node = {
        buffer: null,
        playbackRate: { value: 1, setValueAtTime() {} },
        started: null,
        stopped: false,
        connect() {},
        disconnect() {},
        start(when, offset, duration) {
          this.started = { when, offset, duration };
        },
        stop() {
          this.stopped = true;
        },
      };
      createdSources.push(node);
      return node;
    },
    async decodeAudioData() {
      return { duration: 1.5, numberOfChannels: 1, sampleRate: 24000, getChannelData: () => new Float32Array(24000) };
    },
    createdSources,
  };
}

test('isAudioUrlForEpisodeScope matches sanitized Unicode, emoji, spaces, and punctuation series IDs', () => {
  const cnUrl = '/uploads/projects/%E7%8E%8B%E7%88%B7%E5%88%AB%E8%BA%B2_%E4%BD%A0%E7%9A%84%E7%91%B6%E6%9D%A5%E4%BA%86/episodes/ep_22/audio/seg_1.mp3';
  assert.equal(isAudioUrlForEpisodeScope(cnUrl, '王爷别躲_你的瑶来了', 'ep_22'), true);
  assert.equal(isAudioUrlForEpisodeScope(cnUrl, '王爷别躲 你的瑶来了', 'ep_22'), true);
  assert.equal(isAudioUrlForEpisodeScope(cnUrl, 'OtherSeries', 'ep_22'), false);
  assert.equal(isAudioUrlForEpisodeScope(cnUrl, '王爷别躲_你的瑶来了', 'ep_23'), false);

  const emojiSanitizedUrl = '/uploads/projects/my_series_test/episodes/ep_1/audio/seg_1.mp3';
  assert.equal(isAudioUrlForEpisodeScope(emojiSanitizedUrl, 'My Series! 🎬 Test..', 'ep_1'), true);
});

test('resolveSegmentAudioUrl prioritizes voiceOverride and resolves string/numeric start timestamps consistently', () => {
  const seg = {
    id: 5,
    voiceId: 'km-KH-PisethNeural',
    voiceOverride: 'km-KH-SreymomNeural',
    audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/seg_5_km-KH-PisethNeural_voice_11111111.mp3',
    voiceAudioVariants: {
      'km-KH-SreymomNeural': {
        voiceId: 'km-KH-SreymomNeural',
        provenanceVerified: true,
        audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/seg_5_km-KH-SreymomNeural_voice_22222222.mp3',
      },
    },
    start: '00:22.500',
    audioDurationSec: 2.0,
  };

  const resolved = resolveSegmentAudioUrl(seg, 's1', 'ep_1');
  assert.ok(resolved && resolved.includes('km-KH-SreymomNeural_voice_22222222.mp3'));

  assert.equal(resolveSegmentStartSeconds(seg, 0), 22.5);
  assert.equal(resolveSegmentStartSeconds({ audioStart: '01:05' }, 0), 65);
  assert.equal(resolveSegmentStartSeconds({ startSeconds: 12.25 }, 0), 12.25);
  assert.equal(resolveSegmentStartSeconds({ audioStartSec: 0, startSec: 10 }, 5), 0);

  const target = computeSegmentAudioSyncTarget({ seg, now: 23.0, lookaheadSec: 0.05 });
  assert.equal(target.segStart, 22.5);
  assert.equal(target.inRange, true);

  const nextMap = buildNextSpokenSegmentStartMap([
    { id: 1, start: '00:05.000', khmer: 'មួយ' },
    { id: 2, start: '00:09.500', khmer: 'ពីរ' },
  ]);
  assert.equal(nextMap.get(nextMap.keys().next().value), 9.5);
});

test('WebAudioScheduler plays each segment once in order, ignores backward jitter, and resets on seekEpoch', () => {
  const mockCtx = createMockAudioContext();
  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 16 });
  scheduler.ctx = mockCtx;
  scheduler.masterGain = mockCtx.createGain();
  scheduler.isSupported = () => true;

  const segments = [
    { id: 1, audioStartSec: 0.0, finalAudioDuration: 1.5, audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/seg_1.mp3' },
    { id: 2, audioStartSec: 2.0, finalAudioDuration: 1.5, audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/seg_2.mp3' },
    { id: 3, audioStartSec: 4.0, finalAudioDuration: 1.5, audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/seg_3.mp3' },
  ];
  for (const s of segments) {
    scheduler.lruCache.set(s.audioUrl, { duration: 1.5, numberOfChannels: 1, sampleRate: 24000 }, 0);
  }

  const triggered = [];
  const onSegmentScheduled = (ev) => triggered.push(ev.segKey);

  // Forward play 0.0 -> 5.6s
  for (let t = 0.0; t <= 5.6; t = Number((t + 0.4).toFixed(2))) {
    mockCtx.currentTime = t;
    scheduler.syncAtTimelineTime({
      timelineNow: t,
      playbackRate: 1.0,
      segments,
      seriesId: 's1',
      episodeId: 'ep_1',
      lookaheadSec: 0.8,
      seekEpoch: 1,
      onSegmentScheduled,
    });
  }
  assert.deepEqual(triggered, ['1', '2', '3']);

  // Simulate buffering pause (preserveCompleted: true) + backward video time jitter without seekEpoch change
  scheduler.stopAll({ preserveCompleted: true });
  mockCtx.currentTime = 6.0;
  scheduler.syncAtTimelineTime({
    timelineNow: 0.5,
    playbackRate: 1.0,
    segments,
    seriesId: 's1',
    episodeId: 'ep_1',
    lookaheadSec: 0.8,
    seekEpoch: 1,
    onSegmentScheduled,
  });
  assert.deepEqual(triggered, ['1', '2', '3'], 'completed segments must NOT replay on backward jitter without seekEpoch change');

  // Explicit user seek increments seekEpoch -> allows segment #1 (and lookahead #2) to play again
  mockCtx.currentTime = 7.0;
  scheduler.syncAtTimelineTime({
    timelineNow: 0.1,
    playbackRate: 1.0,
    segments,
    seriesId: 's1',
    episodeId: 'ep_1',
    lookaheadSec: 0.8,
    seekEpoch: 2,
    onSegmentScheduled,
  });
  assert.ok(triggered.slice(3).includes('1'), 'explicit seekEpoch increment resets completedKeys and replays #1');
  assert.equal(triggered[3], '1', 'segment #1 schedules first after seekEpoch reset');
});

test('AudioBufferLRUCache.cancelPending clears activeLoads and async decode self-heals stale parent offset', async () => {
  const mockCtx = createMockAudioContext();
  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 16 });
  scheduler.ctx = mockCtx;
  scheduler.masterGain = mockCtx.createGain();
  scheduler.isSupported = () => true;

  // Verify cancelPending frees activeLoads immediately
  scheduler.lruCache.activeLoads.add('/uploads/a.mp3');
  scheduler.lruCache.activeLoads.add('/uploads/b.mp3');
  scheduler.lruCache.cancelPending();
  assert.equal(scheduler.lruCache.activeLoads.size, 0);

  // Verify async decode completion self-heals stale parent audioOffset against real buffer duration
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(16),
  });
  try {
    const staleSplitSeg = {
      id: 12,
      audioStartSec: 10.0,
      audioEndSec: 11.5,
      audioOffset: 3.0, // stale offset > real buffer duration (1.5s)
      audioFileDurationSec: 5.0, // stale parent file duration
      audioTrimmed: true,
      finalAudioDuration: 1.5,
      audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/seg_12_replaced.mp3',
    };
    mockCtx.currentTime = 0.0;
    scheduler.syncAtTimelineTime({
      timelineNow: 10.1,
      playbackRate: 1.0,
      segments: [staleSplitSeg],
      seriesId: 's1',
      episodeId: 'ep_1',
      lookaheadSec: 1.0,
      getLiveTimelineNow: () => 10.15,
    });
    await new Promise((r) => setTimeout(r, 20));
    const scheduled = scheduler.scheduledNodes.get('12');
    assert.ok(scheduled, 'stale-offset segment must self-heal and schedule upon async decode');
    assert.ok(scheduled.sourceNode.started.offset < 0.5, `expected self-healed offset near 0.15, got ${scheduled.sourceNode.started.offset}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('hasSegmentAudioReachedEnd ends short clips after playback starts without breaking stale pooled reuse', () => {
  const shortEndedAudio = {
    ended: true,
    currentTime: 0.09,
    duration: 0.09,
    readyState: 4,
  };

  // Already played short clip (<0.15s) reaching EOF -> ended: true
  const playedRes = hasSegmentAudioReachedEnd({
    audio: shortEndedAudio,
    expectedOffset: 0.08,
    baseStartOffset: 0,
    timelineNow: 5.08,
    effectiveSegEnd: 5.5,
    hasStartedPlayback: true,
  });
  assert.equal(playedRes.ended, true);
  assert.equal(playedRes.reason, 'audio_eof');

  // Reused stale pooled <audio> that has NOT started playing yet -> ended: false
  const staleReuseRes = hasSegmentAudioReachedEnd({
    audio: shortEndedAudio,
    expectedOffset: 0.08,
    baseStartOffset: 0,
    timelineNow: 5.08,
    effectiveSegEnd: 5.5,
    hasStartedPlayback: false,
  });
  assert.equal(staleReuseRes.ended, false);
});

test('SegmentAudioBlobCache strictConcurrency caps active fetches at maxConcurrent even for priority items', async () => {
  let active = 0;
  let maxObserved = 0;
  let completed = 0;
  const cache = new SegmentAudioBlobCache({
    maxEntries: 10,
    fetchFn: async () => {
      active += 1;
      maxObserved = Math.max(maxObserved, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      completed += 1;
      return { ok: true, blob: async () => new Blob(['mp3']) };
    },
    createObjectURLFn: () => `blob:mock-${Math.random()}`,
    revokeObjectURLFn: () => {},
  });

  cache.enqueueLookahead(['/uploads/1.mp3', '/uploads/2.mp3', '/uploads/3.mp3'], {
    maxConcurrent: 1,
    priorityCount: 2,
    strictConcurrency: true,
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(maxObserved, 1, 'strictConcurrency must strictly cap in-flight fetches to 1');
  assert.equal(completed, 3, 'all queued items still complete sequentially');
  cache.destroy();
});

test('audioAutoRecovery resets retry budget on new URL and skips stale load when audio element source changed', async () => {
  const scheduled = [];
  const terminals = [];
  const mgr = createAudioRecoveryManager({
    maxAttempts: 2,
    checkAvailability: async () => ({ status: 503, error: null }),
    onRetryScheduled: (info) => scheduled.push(info),
    onTerminalError: (err) => terminals.push(err),
  });

  let loadCalls = 0;
  const el = {
    src: '/uploads/a.mp3',
    getAttribute(attr) { return attr === 'src' ? this.src : null; },
    load() { loadCalls += 1; },
  };

  // Use mock timer via instant override only on setTimeout inside test
  const origSetTimeout = globalThis.setTimeout;
  const pendingTimers = [];
  globalThis.setTimeout = (fn) => {
    const id = pendingTimers.push(fn);
    return id;
  };
  try {
    await mgr.handleError('/uploads/a.mp3', el);
    assert.equal(mgr.getAttempts(), 1);
    assert.equal(scheduled.length, 1);

    // Element switches to URL B before pending retry timer fires -> stale load() must be skipped!
    el.src = '/uploads/b.mp3';
    pendingTimers.pop()();
    assert.equal(loadCalls, 0, 'stale retry timer must NOT call load() on rebound audio element');

    // Exhaust remaining retry on URL A
    await mgr.handleError('/uploads/a.mp3', { src: '/uploads/a.mp3', load() {} });
    assert.equal(mgr.getAttempts(), 2);
    await mgr.handleError('/uploads/a.mp3', { src: '/uploads/a.mp3', load() {} });
    assert.equal(terminals.length, 1, 'URL A hits terminal after maxAttempts');

    // Switch to URL B -> attempts must reset to 1 (not immediately terminal!)
    await mgr.handleError('/uploads/b.mp3', el);
    assert.equal(mgr.getAttempts(), 1, 'switching to a new URL must reset attempt counter');
    assert.equal(terminals.length, 1, 'new URL must not inherit old URL terminal state');
    // Firing timer while el is still bound to URL B SHOULD call load()
    pendingTimers.pop()();
    assert.equal(loadCalls, 1, 'retry timer calls load() when element is still bound to failing URL');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    mgr.cancelPending();
  }
});

test('Static parity audit: usePlayerAudioSync, ClipInspectorPanel, ScriptReviewTab, and MediaLibrary contracts stay wired', () => {
  const syncSrc = fs.readFileSync(new URL('../components/player/usePlayerAudioSync.js', import.meta.url), 'utf8');
  const inspectorSrc = fs.readFileSync(new URL('../components/voice/ClipInspectorPanel.jsx', import.meta.url), 'utf8');
  const scriptSrc = fs.readFileSync(new URL('../components/media/ScriptReviewTab.jsx', import.meta.url), 'utf8');
  const mediaLibSrc = fs.readFileSync(new URL('../components/media/MediaLibrary.jsx', import.meta.url), 'utf8');

  // usePlayerAudioSync contracts
  assert.ok(syncSrc.includes('seekEpochRef = null'), 'usePlayerAudioSync accepts seekEpochRef');
  assert.ok(syncSrc.includes('isVideoStalledRef = null'), 'usePlayerAudioSync accepts isVideoStalledRef');
  assert.ok(syncSrc.includes('window.__studioAudioPlaybackDebug'), 'exposes audio playback debug snapshot');
  assert.ok(syncSrc.includes('completedSegmentsRef'), 'tracks once-only completed segments');
  assert.ok(syncSrc.includes("if (ctx.state !== 'running')"), 'guards suspended AudioContext before createMediaElementSource');
  assert.ok(syncSrc.includes("activeCleanBgmMode === 'smart'"), 'preserves Step 4 Clean BGM smart mode');

  // Listen button parity contracts
  assert.ok(inspectorSrc.includes('resolveSegmentAudioUrl(selectedSegment, seriesId, episodeId)'), 'ClipInspectorPanel uses canonical segment audio resolver');
  assert.ok(scriptSrc.includes('resolveSegmentAudioUrl(seg, seriesId, episodeId)'), 'ScriptReviewTab uses canonical segment audio resolver');
  assert.ok(mediaLibSrc.includes('getSegmentRelativePlaybackRateForSegment'), 'MediaLibrary applies canonical segment playback rate');
  assert.ok(
    mediaLibSrc.indexOf("a.crossOrigin = 'anonymous'") < mediaLibSrc.indexOf('a.src = resolvedUrl'),
    'MediaLibrary sets crossOrigin before src'
  );
});
