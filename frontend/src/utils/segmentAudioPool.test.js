import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SegmentAudioBlobCache,
  isAudioElementInUseByOtherSegment,
  shouldPauseReleasedAudioElement,
  retireActiveSegmentAudio,
  retireAllActiveSegmentAudios,
  selectPooledAudioSlotKey,
  shouldSeekAudioOnLoadedMetadata,
  hasSegmentAudioReachedEnd,
  initiateSegmentAudioPlay,
} from './segmentAudioPool.js';
import { WebAudioScheduler } from './webAudioScheduler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function createMockWebAudioContext({ initialTime = 10.0 } = {}) {
  let ctxTime = initialTime;
  const startedNodes = [];
  const stoppedNodes = [];

  const createParam = (initial = 1) => ({
    value: initial,
    setValueAtTime(v) {
      this.value = v;
    },
    linearRampToValueAtTime(v) {
      this.value = v;
    },
    cancelScheduledValues() {},
    setValueCurveAtTime() {},
  });

  const ctx = {
    state: 'running',
    sampleRate: 44100,
    destination: { channelCount: 2 },
    get currentTime() {
      return ctxTime;
    },
    advance(dt) {
      ctxTime += dt;
    },
    resume: async () => {},
    createGain() {
      return {
        gain: createParam(1),
        connect() {
          return this;
        },
        disconnect() {},
      };
    },
    createBiquadFilter() {
      return {
        type: 'highpass',
        frequency: createParam(220),
        Q: createParam(0.7),
        connect() {
          return this;
        },
        disconnect() {},
      };
    },
    createDelay() {
      return {
        delayTime: createParam(0.05),
        connect() {
          return this;
        },
        disconnect() {},
      };
    },
    createBufferSource() {
      const node = {
        buffer: null,
        playbackRate: createParam(1),
        onended: null,
        startedAt: null,
        offset: null,
        duration: null,
        stopped: false,
        connect() {
          return this;
        },
        disconnect() {},
        start(when, offset = 0, duration) {
          node.startedAt = when;
          node.offset = offset;
          node.duration = duration;
          startedNodes.push(node);
        },
        stop() {
          node.stopped = true;
          stoppedNodes.push(node);
          if (typeof node.onended === 'function') {
            node.onended();
          }
        },
      };
      return node;
    },
    decodeAudioData: async () => ({
      duration: 1.5,
      numberOfChannels: 1,
      sampleRate: 44100,
      getChannelData: () => new Float32Array(4410),
    }),
  };

  return { ctx, startedNodes, stoppedNodes };
}

test('SegmentAudioBlobCache bounds concurrency, auto-pumps upcoming clips, protects playing blobs, and aborts cleanly', async () => {
  const inflightResolvers = new Map();
  const revokedUrls = [];
  let blobSeq = 0;

  let activeProtectedUrl = null;
  const cache = new SegmentAudioBlobCache({
    maxEntries: 3,
    fetchFn: (url, opts) =>
      new Promise((resolve, reject) => {
        inflightResolvers.set(url, { resolve, reject, signal: opts?.signal });
        opts?.signal?.addEventListener?.('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    createObjectURLFn: () => `blob:mem-${++blobSeq}`,
    revokeObjectURLFn: (u) => revokedUrls.push(u),
    getProtectedUrls: () => (activeProtectedUrl ? [activeProtectedUrl] : []),
  });

  const urls = Array.from({ length: 6 }, (_, i) => `/uploads/ep/seg_${21 + i}.mp3`);
  const readyLog = [];

  const startedInitial = cache.enqueueLookahead(urls, {
    maxConcurrent: 1,
    priorityCount: 0,
    onReady: (url, blobUrl) => readyLog.push([url, blobUrl]),
  });
  assert.equal(startedInitial, 1, 'Playing lookahead must start at most 1 HTTP fetch initially');
  assert.equal(cache.inflight.size, 1);

  // Resolve queued fetches one by one and confirm auto-pump advances all 6 without stalling
  for (let i = 0; i < urls.length; i++) {
    const curUrl = urls[i];
    const req = inflightResolvers.get(curUrl);
    assert.ok(req, `Expected lookahead fetch for ${curUrl} to be queued`);
    req.resolve({ ok: true, blob: async () => ({ size: 12000 }) });
    await new Promise((r) => setTimeout(r, 0));
  }
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(readyLog.length, 6, 'Auto-pump must preload all 6 upcoming clips sequentially');

  // Protect seg_24's URL while LRU overflows -> must NOT evict seg_24
  activeProtectedUrl = urls[3];
  cache.enqueueLookahead(['/uploads/ep/seg_27.mp3', '/uploads/ep/seg_28.mp3'], { maxConcurrent: 2 });
  inflightResolvers.get('/uploads/ep/seg_27.mp3').resolve({ ok: true, blob: async () => ({ size: 9000 }) });
  inflightResolvers.get('/uploads/ep/seg_28.mp3').resolve({ ok: true, blob: async () => ({ size: 9000 }) });
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(cache.has(activeProtectedUrl), true, 'Protected active blob must survive LRU eviction');
  assert.ok(revokedUrls.length >= 1, 'Evicted old blobs must have revokeObjectURL called');

  // Late fetch completing after abortInflight() must NOT enter cache or leak blob URL
  const stalePromise = cache.prefetch('/uploads/ep/seg_99.mp3', { priority: true, maxConcurrent: 1 });
  const staleReq = inflightResolvers.get('/uploads/ep/seg_99.mp3');
  cache.abortInflight();
  staleReq.resolve({ ok: true, blob: async () => ({ size: 5000 }) });
  const res = await stalePromise;
  assert.equal(res, null);
  assert.equal(cache.has('/uploads/ep/seg_99.mp3'), false);

  cache.destroy();
});

test('Transition isolation prevents outgoing clip cleanup from pausing incoming or shared-URL clips', () => {
  const pauseCalls = [];
  const createMockAudio = (id) => ({
    id,
    paused: false,
    playbackRate: 1.25,
    pause() {
      this.paused = true;
      pauseCalls.push(id);
    },
  });

  const sharedAudio = createMockAudio('audio_shared');
  const dedicatedAudio = createMockAudio('audio_dedicated');
  const pool = {
    '/uploads/shared.mp3': sharedAudio,
  };

  // Scenario 1: seg_23 and seg_24 overlap/transition at a boundary sharing rawUrl -> seg_24 gets isolated slot
  const active = {
    seg_23: { audio: sharedAudio, url: '/uploads/shared.mp3', playbackRate: 1.25 },
  };
  const slotKey24 = selectPooledAudioSlotKey('/uploads/shared.mp3', 'seg_24', pool, active);
  assert.equal(slotKey24, '/uploads/shared.mp3::slot::seg_24');

  // Even if two segKeys reference the same <audio>, retiring seg_23 MUST NOT pause seg_24
  active.seg_24 = { audio: sharedAudio, url: '/uploads/shared.mp3', playbackRate: 1.0 };
  assert.equal(isAudioElementInUseByOtherSegment(sharedAudio, 'seg_23', active), true);
  assert.equal(shouldPauseReleasedAudioElement(sharedAudio, 'seg_23', active), false);

  let cleanup23Called = 0;
  active.seg_23.cleanupReadinessListeners = () => {
    cleanup23Called += 1;
  };
  retireActiveSegmentAudio(active, 'seg_23', { fallbackPlaybackRate: 1.0 });

  assert.equal(cleanup23Called, 1);
  assert.equal(sharedAudio.paused, false, 'Retiring seg_23 must never pause incoming seg_24');
  assert.equal(pauseCalls.length, 0);
  assert.equal(Boolean(active.seg_23), false);
  assert.equal(Boolean(active.seg_24), true);

  // When seg_24 retires and no other segment owns it, pause IS called cleanly
  active.seg_25 = { audio: dedicatedAudio, url: '/uploads/seg25.mp3' };
  retireActiveSegmentAudio(active, 'seg_24', { fallbackPlaybackRate: 1.0 });
  assert.equal(sharedAudio.paused, true);
  assert.equal(dedicatedAudio.paused, false);

  // Stop-all pauses every remaining active segment
  retireAllActiveSegmentAudios(active);
  assert.equal(dedicatedAudio.paused, true);
  assert.equal(Object.keys(active).length, 0);
});

test('Cold-start metadata guard, reused-ended guard, and AbortError play coordinator prevent silent drops', async () => {
  // 1. Metadata seek guard must skip redundant seek near clip head (<=0.12s) at readyState=1
  assert.equal(
    shouldSeekAudioOnLoadedMetadata({ audio: { currentTime: 0 }, liveExpectedSec: 0.08 }),
    false
  );
  assert.equal(
    shouldSeekAudioOnLoadedMetadata({ audio: { currentTime: 0 }, liveExpectedSec: 0.85 }),
    true
  );
  assert.equal(
    shouldSeekAudioOnLoadedMetadata({ audio: { currentTime: 1.4 }, liveExpectedSec: 0.05 }),
    true
  );

  // 2. Reused ended element must NOT trigger premature reachedAudioEnd while awaiting initial rewind
  const staleEndedAudio = {
    ended: true,
    seeking: false,
    readyState: 1,
    duration: 1.2,
    currentTime: 1.2,
    error: null,
  };
  assert.equal(
    hasSegmentAudioReachedEnd({
      audio: staleEndedAudio,
      expectedOffset: 0.25,
      awaitingInitialSeek: true,
    }).ended,
    false
  );
  assert.equal(
    hasSegmentAudioReachedEnd({
      audio: staleEndedAudio,
      expectedOffset: 0.25,
      awaitingInitialSeek: false,
    }).ended,
    true
  );

  // 3. Play promise tracking recovers cleanly from AbortError without dropping clip
  const activeMap = {};
  let playAttemptNum = 0;
  const audioEl = { paused: true, currentTime: 0 };
  const item = {
    audio: audioEl,
    hasEnded: false,
    playInFlight: false,
    playAttemptId: 0,
    needsPlayRetry: false,
    hasStartedPlayback: false,
    awaitingInitialSeek: true,
  };
  activeMap.seg_24 = item;

  let firstReject = null;
  let secondResolve = null;
  const startFn = () => {
    playAttemptNum += 1;
    audioEl.paused = false;
    return new Promise((resolve, reject) => {
      if (playAttemptNum === 1) firstReject = reject;
      else secondResolve = resolve;
    });
  };

  const p1 = initiateSegmentAudioPlay({
    item,
    segKey: 'seg_24',
    activeSegmentAudios: activeMap,
    expectedOffset: 0.02,
    startPlayFn: startFn,
    shouldUseStart: true,
  });

  // Duplicate RAF tick while playInFlight is true must NOT trigger another play() call
  const dup = initiateSegmentAudioPlay({
    item,
    segKey: 'seg_24',
    activeSegmentAudios: activeMap,
    expectedOffset: 0.04,
    startPlayFn: startFn,
    shouldUseStart: true,
  });
  assert.equal(dup, null);
  assert.equal(playAttemptNum, 1);

  const abortErr = new Error('The play() request was interrupted');
  abortErr.name = 'AbortError';
  audioEl.paused = true;
  firstReject(abortErr);
  await p1;

  assert.equal(item.playInFlight, false);
  assert.equal(item.hasEnded, false, 'AbortError must NOT end/kill clip');
  assert.equal(item.needsPlayRetry, true, 'AbortError must arm retry for live recovery');

  // Next recovery attempt succeeds
  const p2 = initiateSegmentAudioPlay({
    item,
    segKey: 'seg_24',
    activeSegmentAudios: activeMap,
    expectedOffset: 0.14,
    startPlayFn: startFn,
    shouldUseStart: true,
  });
  secondResolve();
  const ok = await p2;
  assert.equal(ok, true);
  assert.equal(item.needsPlayRetry, false);
  assert.equal(item.hasStartedPlayback, true);
  assert.equal(item.awaitingInitialSeek, false);
});

test('WebAudioScheduler plays 7 consecutive zero-gap clips (#20->#26), supports mid-clip seek and rapid pause/resume', async () => {
  const originalFetch = globalThis.fetch;
  const fetchQueue = new Map();
  const fetchedUrls = [];
  globalThis.fetch = (url) => {
    fetchedUrls.push(url);
    return new Promise((resolve) => {
      fetchQueue.set(url, () =>
        resolve({
          ok: true,
          arrayBuffer: async () => new ArrayBuffer(128),
        })
      );
    });
  };

  try {
    const { ctx, startedNodes } = createMockWebAudioContext({ initialTime: 10.0 });
    const scheduler = new WebAudioScheduler({ maxCachedBuffers: 16, maxConcurrentLoads: 2 });
    scheduler.ctx = ctx;
    scheduler.masterGain = ctx.createGain();
    scheduler.masterGain.connect(ctx.destination);
    scheduler.isSupported = () => true;

    // 7 consecutive zero-gap clips from t=20.0 to t=27.0 (1.0s each)
    const segments = Array.from({ length: 7 }, (_, i) => ({
      id: `seg_${20 + i}`,
      _uid: `uid_${20 + i}`,
      startSec: 20 + i * 1.0,
      endSec: 20 + (i + 1) * 1.0,
      audioStartSec: 20 + i * 1.0,
      audioEndSec: 20 + (i + 1) * 1.0,
      finalAudioDuration: 1.0,
      audioDurationSec: 1.0,
      speed: 1.0,
      audioFileSpeed: 1.0,
      audioUrl: `/uploads/demo/seg_${20 + i}.mp3`,
    }));

    // Start active playback and run preloadUpcoming: background preload must reserve 1 slot for urgent playhead decode
    scheduler.isPlaybackActive = true;
    const preStarted = scheduler.preloadUpcoming(segments, 20.0, 10, { maxClips: 6, force: true });
    assert.equal(preStarted, 1, 'Active playback preload must cap at maxConcurrent-1 (1) so 1 urgent slot remains free');

    // Sync at seg_20/seg_21 boundary -> urgent clip decodes cleanly without hitting preload starvation!
    scheduler.syncAtTimelineTime({
      timelineNow: 20.01,
      segments,
      playbackRate: 1.0,
      khmerVolume: 1.0,
      isMuted: false,
      lookaheadSec: 0.25,
    });
    assert.equal(fetchedUrls.includes('/uploads/demo/seg_20.mp3'), true);

    // Finish background decodes + auto-pumped decodes as we step continuously across 7 clips
    const flushAllFetches = async () => {
      for (let round = 0; round < 10; round++) {
        const pending = [...fetchQueue.entries()];
        if (pending.length === 0) break;
        fetchQueue.clear();
        pending.forEach(([, fn]) => fn());
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    await flushAllFetches();

    // Drive continuous 60fps-style steps across #20 -> #21 -> #22 -> #23 -> #24 -> #25 -> #26
    const scheduledClipUrls = new Set();
    for (let t = 20.02; t <= 26.85; t = Number((t + 0.08).toFixed(2))) {
      ctx.advance(0.08);
      scheduler.syncAtTimelineTime({
        timelineNow: t,
        segments,
        playbackRate: 1.0,
        khmerVolume: 1.0,
        isMuted: false,
        lookaheadSec: 0.25,
      });
      await flushAllFetches();
      for (const item of scheduler.scheduledNodes.values()) {
        if (item?.url) scheduledClipUrls.add(item.url);
      }
    }

    for (const seg of segments) {
      assert.equal(
        scheduledClipUrls.has(seg.audioUrl),
        true,
        `Continuous playback must schedule ${seg.id} (${seg.audioUrl}) without dropout`
      );
    }

    // Mid-clip seek to middle of #24 (t = 24.55s)
    scheduler.stopAll();
    const countBeforeSeek = startedNodes.length;
    scheduler.syncAtTimelineTime({
      timelineNow: 24.55,
      segments,
      playbackRate: 1.0,
      khmerVolume: 1.0,
      isMuted: false,
    });
    const seekedNode = startedNodes[countBeforeSeek];
    assert.ok(seekedNode, 'Mid-clip seek must schedule seg_24 node');
    assert.ok(Math.abs(seekedNode.offset - 0.55) < 0.05, `Expected offset ~0.55s on mid-clip seek, got ${seekedNode.offset}`);

    // Rapid pause / resume stops active nodes cleanly and re-schedules immediately
    scheduler.stopAll();
    assert.equal(scheduler.scheduledNodes.size, 0);
    assert.equal(seekedNode.stopped, true);

    scheduler.syncAtTimelineTime({
      timelineNow: 24.6,
      segments,
      playbackRate: 1.0,
      khmerVolume: 1.0,
      isMuted: false,
    });
    assert.equal(scheduler.scheduledNodes.has('uid_24'), true);

    scheduler.destroy();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('usePlayerAudioSync.js wires isolated pool, Blob cache pump, and cleanup lifecycles cleanly', () => {
  const hookPath = path.resolve(__dirname, '../components/player/usePlayerAudioSync.js');
  const hookSrc = fs.readFileSync(hookPath, 'utf8');

  assert.ok(hookSrc.includes('SegmentAudioBlobCache'));
  assert.ok(hookSrc.includes('selectPooledAudioSlotKey'));
  assert.ok(hookSrc.includes('retireActiveSegmentAudio'));
  assert.ok(hookSrc.includes('retireAllActiveSegmentAudios'));
  assert.ok(hookSrc.includes('shouldSeekAudioOnLoadedMetadata'));
  assert.ok(hookSrc.includes('hasSegmentAudioReachedEnd'));
  assert.ok(hookSrc.includes('initiateSegmentAudioPlay'));
  assert.ok(hookSrc.includes('segmentBlobCacheRef.current?.destroy()'));
  assert.ok(hookSrc.includes('previousUrlStillReferenced'));
  assert.ok(hookSrc.includes('isSegmentPlaybackWindowActive(liveTlNow, segStart, effectiveSegEnd, 0.06)'));
  assert.ok(hookSrc.includes('const pastClipHead = (expectedOffset - baseStartOffset) > 0.15'));
  assert.ok(hookSrc.includes('Math.abs((audio.currentTime || 0) - expectedOffset) <= 0.25'));
  assert.ok(hookSrc.includes('setNarrationAudioSource({ key: narrationSourceKey, src: mediaUrl })'));

  const clipOpsPath = path.resolve(__dirname, '../hooks/useClipOperations.js');
  const clipOpsSrc = fs.readFileSync(clipOpsPath, 'utf8');
  const splitStart = clipOpsSrc.indexOf('const handleSplitClip');
  const splitEnd = clipOpsSrc.indexOf('const handleAutoSplitVideo');
  const splitBlock = clipOpsSrc.slice(splitStart, splitEnd);
  assert.ok(splitBlock.includes('suppressNextBackendSync'));
  assert.ok(splitBlock.includes('saveTimelineOperationToLocalStorage'));
  assert.ok(splitBlock.includes('recordPendingTimelinePersist'));
  assert.ok(splitBlock.includes('flushPendingPersist'));
});

test('hasSegmentAudioReachedEnd uses elapsed time inside clip (not raw audioOffset) to avoid premature EOF/limit kill on split right-half', () => {
  const eofPooledAudio = {
    ended: true,
    seeking: false,
    readyState: 4,
    duration: 3.4,
    currentTime: 3.4,
    error: null,
  };

  // Split right-half starting at audioOffset = 2.0s, elapsed = 0s -> expectedOffset = 2.0s
  // Must NOT be prematurely killed even when pooled <audio> is still sitting at EOF from prior play.
  const atClipHead = hasSegmentAudioReachedEnd({
    audio: eofPooledAudio,
    expectedOffset: 2.0,
    baseStartOffset: 2.0,
    segAudioEndLimit: 3.4,
    timelineNow: 28.6,
    effectiveSegEnd: 30.0,
    boundEnd: 30.0,
    awaitingInitialSeek: false,
  });
  assert.deepEqual(atClipHead, { ended: false, reason: null });

  // Once elapsed inside clip exceeds 0.15s (expectedOffset = 2.2s, baseStartOffset = 2.0s),
  // hitting segAudioEndLimit or EOF properly ends playback.
  const atSegmentLimit = hasSegmentAudioReachedEnd({
    audio: {
      ended: false,
      seeking: false,
      readyState: 4,
      duration: 3.4,
      currentTime: 3.39,
      error: null,
    },
    expectedOffset: 2.2,
    baseStartOffset: 2.0,
    segAudioEndLimit: 3.4,
    timelineNow: 28.8,
    effectiveSegEnd: 30.0,
    boundEnd: 30.0,
    awaitingInitialSeek: false,
  });
  assert.deepEqual(atSegmentLimit, { ended: true, reason: 'segment_limit' });

  const atAudioEof = hasSegmentAudioReachedEnd({
    audio: eofPooledAudio,
    expectedOffset: 2.2,
    baseStartOffset: 2.0,
    segAudioEndLimit: null,
    timelineNow: 28.8,
    effectiveSegEnd: 30.0,
    boundEnd: null,
    awaitingInitialSeek: false,
  });
  assert.deepEqual(atAudioEof, { ended: true, reason: 'audio_eof' });
});

test('WebAudioScheduler preserves valid split right-half offset and guards overshot offset against real buffer duration', async () => {
  const { ctx, startedNodes } = createMockWebAudioContext({ initialTime: 20.0 });
  const scheduler = new WebAudioScheduler();
  scheduler.ctx = ctx;
  scheduler.masterGain = ctx.createGain();
  scheduler.masterGain.connect(ctx.destination);
  scheduler.isSupported = () => true;

  const buffer34 = {
    duration: 3.4,
    numberOfChannels: 1,
    sampleRate: 44100,
    getChannelData: () => new Float32Array(4410),
  };
  scheduler.lruCache.set('/uploads/split_clip.mp3', buffer34, 0);

  // Case 1: Valid uneven right-half split (audioOffset 2.0 > slice dur 1.4, buffer duration 3.4)
  scheduler.syncAtTimelineTime({
    timelineNow: 28.6,
    playbackRate: 1.0,
    khmerVolume: 1.0,
    isKhmerMuted: false,
    segments: [
      {
        id: 12,
        _uid: 'split_right',
        audioUrl: '/uploads/split_clip.mp3',
        audioStartSec: 28.6,
        audioEndSec: 30.0,
        audioDurationSec: 1.4,
        finalAudioDuration: 1.4,
        audioFileDurationSec: 3.4,
        audioOffset: 2.0,
        audioTrimmed: true,
        userTrimmed: true,
        audioGenerated: true,
      },
    ],
  });

  assert.equal(startedNodes.length, 1, 'Valid split right-half must schedule');
  assert.ok(Math.abs(startedNodes[0].offset - 2.0) < 0.02, `Expected offset ~2.0s, got ${startedNodes[0].offset}`);
  assert.ok(Math.abs(startedNodes[0].duration - 1.4) < 0.05, `Expected duration ~1.4s, got ${startedNodes[0].duration}`);

  // Case 2: Overshot/stale audioOffset >= buffer.duration (4.2 >= 3.4) resets to 0 instead of silently skipping
  scheduler.stopAll();
  const beforeOvershot = startedNodes.length;
  scheduler.syncAtTimelineTime({
    timelineNow: 30.0,
    playbackRate: 1.0,
    khmerVolume: 1.0,
    isKhmerMuted: false,
    segments: [
      {
        id: 13,
        _uid: 'overshot_clip',
        audioUrl: '/uploads/split_clip.mp3',
        audioStartSec: 30.0,
        audioEndSec: 31.2,
        audioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        audioFileDurationSec: 3.4,
        audioOffset: 4.2,
        audioTrimmed: true,
        userTrimmed: true,
        audioGenerated: true,
      },
    ],
  });

  assert.equal(startedNodes.length, beforeOvershot + 1, 'Overshot offset must fall back to 0 and still schedule');
  assert.ok(Math.abs(startedNodes[beforeOvershot].offset - 0) < 0.02, `Expected guarded offset 0s, got ${startedNodes[beforeOvershot].offset}`);

  scheduler.destroy();
});
