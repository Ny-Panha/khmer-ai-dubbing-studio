const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const FRONTEND_SRC = path.resolve(__dirname, '..', '..', 'frontend', 'src');

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

function makeFakeClock() {
  let time = 1000;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, ms) => {
      const id = ++nextId;
      timers.set(id, { fn, at: time + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    advance: async (ms) => {
      const target = time + ms;
      while (true) {
        const nextEntry = Array.from(timers.entries())
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!nextEntry) break;
        timers.delete(nextEntry[0]);
        time = nextEntry[1].at;
        nextEntry[1].fn();
        await flush();
      }
      time = target;
      await flush();
    },
    pendingTimers: () => timers.size,
  };
}

test('Per-step concurrency config defaults & options (Step 1: 1/[1,2], Step 2: 3/[1..6], Step 3: 3/[1..6], Step 4: 1/[1]) and localStorage persistence', async () => {
  const adapter = await import(
    pathToFileURL(path.resolve(FRONTEND_SRC, 'features', 'dubbing-runner', 'dubbingExecutionAdapter.js')).href
  );
  const {
    TRANSLATE_CONCURRENCY_OPTIONS,
    TRANSLATE_BATCH_EPISODE_CONCURRENCY,
    VOICE_CONCURRENCY_OPTIONS,
    VOICE_BATCH_EPISODE_CONCURRENCY,
    VOICE_CONCURRENCY_STORAGE_KEY,
    AUTOFIT_CONCURRENCY_OPTIONS,
    AUTOFIT_BATCH_EPISODE_CONCURRENCY,
    CLEAN_BGM_CONCURRENCY_OPTIONS,
    CLEAN_BGM_BATCH_EPISODE_CONCURRENCY,
    readPersistedVoiceConcurrency,
    writePersistedVoiceConcurrency,
    readPersistedStepConcurrency,
    writePersistedStepConcurrency,
    readAllPersistedStepConcurrencies,
    resolveEpisodeConcurrency,
  } = adapter;

  assert.deepEqual(TRANSLATE_CONCURRENCY_OPTIONS, [1, 2]);
  assert.equal(TRANSLATE_BATCH_EPISODE_CONCURRENCY, 1);
  assert.deepEqual(VOICE_CONCURRENCY_OPTIONS, [1, 2, 3, 4, 5, 6]);
  assert.equal(VOICE_BATCH_EPISODE_CONCURRENCY, 3);
  assert.deepEqual(AUTOFIT_CONCURRENCY_OPTIONS, [1, 2, 3, 4, 5, 6]);
  assert.equal(AUTOFIT_BATCH_EPISODE_CONCURRENCY, 3);
  assert.deepEqual(CLEAN_BGM_CONCURRENCY_OPTIONS, [1]);
  assert.equal(CLEAN_BGM_BATCH_EPISODE_CONCURRENCY, 1);

  const backing = new Map();
  const mockStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
  };

  assert.deepEqual(readAllPersistedStepConcurrencies(mockStorage), {
    translate: 1,
    voice: 3,
    autofit: 3,
    clean_bgm: 1,
  });

  // Step 1: translate 1 -> 2, rejects 3
  assert.equal(writePersistedStepConcurrency('translate', 2, mockStorage), 2);
  assert.equal(readPersistedStepConcurrency('translate', mockStorage), 2);
  assert.equal(writePersistedStepConcurrency('translate', 3, mockStorage), 1);

  // Step 2: voice supports 1..6 via legacy + per-step APIs
  assert.equal(readPersistedVoiceConcurrency(mockStorage), 3);
  assert.equal(writePersistedVoiceConcurrency(5, mockStorage), 5);
  assert.equal(backing.get(VOICE_CONCURRENCY_STORAGE_KEY), '5');
  assert.equal(readPersistedVoiceConcurrency(mockStorage), 5);
  assert.equal(writePersistedVoiceConcurrency(6, mockStorage), 6);
  assert.equal(readPersistedVoiceConcurrency(mockStorage), 6);

  // Step 3: autofit supports 1..6 independently of voice
  assert.equal(writePersistedStepConcurrency('autofit', 4, mockStorage), 4);
  assert.equal(readPersistedStepConcurrency('autofit', mockStorage), 4);
  assert.equal(readPersistedStepConcurrency('voice', mockStorage), 6);

  // Step 4: clean_bgm is strictly locked to 1
  assert.equal(writePersistedStepConcurrency('clean_bgm', 4, mockStorage), 1);
  assert.equal(readPersistedStepConcurrency('clean_bgm', mockStorage), 1);

  // Invalid stored value falls back cleanly to default
  backing.set(VOICE_CONCURRENCY_STORAGE_KEY, '99');
  assert.equal(readPersistedVoiceConcurrency(mockStorage), 3);

  assert.equal(resolveEpisodeConcurrency('translate'), 1);
  assert.equal(resolveEpisodeConcurrency('translate', { episodeConcurrency: 2 }), 2);
  assert.equal(resolveEpisodeConcurrency('translate', { episodeConcurrency: 6 }), 2);
  assert.equal(resolveEpisodeConcurrency('voice'), 3);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 1 }), 1);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 5 }), 5);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 6 }), 6);
  assert.equal(resolveEpisodeConcurrency('autofit'), 3);
  assert.equal(resolveEpisodeConcurrency('autofit', { episodeConcurrency: 5 }), 5);
  assert.equal(resolveEpisodeConcurrency('clean_bgm', { episodeConcurrency: 6 }), 1);
});

test('Dynamic episode pool starts 4 concurrently, scales up live, scales down without killing running episodes, and handles Stop', async () => {
  const { createDynamicEpisodePool } = await import(
    pathToFileURL(path.resolve(FRONTEND_SRC, 'features', 'dubbing-runner', 'dynamicEpisodePool.js')).href
  );

  // 1. Start with concurrency 4 on 8 episodes -> 4 running simultaneously
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `ep_${i + 1}` }));
  const started = [];
  const resolvers = new Map();
  let maxActive = 0;

  const pool4 = createDynamicEpisodePool({
    items,
    initialConcurrency: 4,
    worker: (ep, _idx, ctrl) => {
      started.push(ep.id);
      maxActive = Math.max(maxActive, ctrl.getActiveCount());
      return new Promise((resolve) => {
        resolvers.set(ep.id, resolve);
      });
    },
  });

  const run4Promise = pool4.run();
  await flush();
  assert.deepEqual(started, ['ep_1', 'ep_2', 'ep_3', 'ep_4']);
  assert.equal(maxActive, 4);
  assert.equal(pool4.getState().activeCount, 4);

  // 2. Increase to 6 while running -> immediately starts ep_5 and ep_6
  pool4.setConcurrency(6);
  await flush();
  assert.deepEqual(started, ['ep_1', 'ep_2', 'ep_3', 'ep_4', 'ep_5', 'ep_6']);
  assert.equal(pool4.getState().activeCount, 6);

  // 3. Decrease to 2 while 6 are running -> must NOT kill ep_1..ep_6, and must NOT start ep_7 until active < 2
  pool4.setConcurrency(2);
  await flush();
  assert.equal(pool4.getState().activeCount, 6);

  // Finish 4 episodes -> 2 still running (ep_5, ep_6), still at limit=2 so ep_7 stays queued
  for (const id of ['ep_1', 'ep_2', 'ep_3', 'ep_4']) resolvers.get(id)();
  await flush();
  assert.equal(pool4.getState().activeCount, 2);
  assert.equal(started.includes('ep_7'), false);

  // Finish ep_5 -> active drops to 1 (< 2), so ep_7 launches immediately
  resolvers.get('ep_5')();
  await flush();
  assert.equal(started.includes('ep_7'), true);
  assert.equal(pool4.getState().activeCount, 2);

  // Finish remaining episodes
  resolvers.get('ep_6')();
  await flush();
  assert.equal(started.includes('ep_8'), true);
  resolvers.get('ep_7')();
  resolvers.get('ep_8')();
  await run4Promise;
  assert.equal(pool4.getState().activeCount, 0);

  // 4. Stop (AbortController) stops dispatching queued episodes immediately
  const abortController = new AbortController();
  const stopStarted = [];
  const stopResolvers = new Map();
  const stopPool = createDynamicEpisodePool({
    items: items.slice(0, 6),
    initialConcurrency: 4,
    signal: abortController.signal,
    worker: (ep) => {
      stopStarted.push(ep.id);
      return new Promise((resolve) => {
        stopResolvers.set(ep.id, resolve);
        abortController.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
      });
    },
  });
  const stopPromise = stopPool.run();
  await flush();
  assert.deepEqual(stopStarted, ['ep_1', 'ep_2', 'ep_3', 'ep_4']);
  abortController.abort();
  await stopPromise;
  assert.deepEqual(stopStarted, ['ep_1', 'ep_2', 'ep_3', 'ep_4'], 'Stop must not dispatch queued ep_5/ep_6');
  assert.equal(stopPool.getState().activeCount, 0);
});

test('Dynamic episode pool pauses starting new episodes for 30s on 429/503 without killing active episodes', async () => {
  const { createDynamicEpisodePool } = await import(
    pathToFileURL(path.resolve(FRONTEND_SRC, 'features', 'dubbing-runner', 'dynamicEpisodePool.js')).href
  );

  const clock = makeFakeClock();
  const items = Array.from({ length: 5 }, (_, i) => ({ id: `ep_${i + 1}` }));
  const started = [];
  const resolvers = new Map();
  const pauseStates = [];

  const pool = createDynamicEpisodePool({
    items,
    initialConcurrency: 3,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onDispatchPauseChange: (until) => pauseStates.push(until),
    worker: (ep) => {
      started.push(ep.id);
      return new Promise((resolve) => {
        resolvers.set(ep.id, resolve);
      });
    },
  });

  const runPromise = pool.run();
  await flush();
  assert.deepEqual(started, ['ep_1', 'ep_2', 'ep_3']);

  // Edge TTS 429 hits -> pause starting new episodes for 30s
  pool.pauseDispatch(30000);
  assert.equal(pauseStates[pauseStates.length - 1], 31000);

  // ep_1 finishes during the pause -> ep_4 must NOT start yet
  resolvers.get('ep_1')();
  await flush();
  assert.deepEqual(started, ['ep_1', 'ep_2', 'ep_3']);

  // Advance 29.9s -> still paused
  await clock.advance(29900);
  assert.deepEqual(started, ['ep_1', 'ep_2', 'ep_3']);

  // Advance final 100ms -> 30s elapsed, ep_4 starts automatically!
  await clock.advance(100);
  assert.deepEqual(started, ['ep_1', 'ep_2', 'ep_3', 'ep_4']);
  assert.equal(pauseStates[pauseStates.length - 1], 0);

  // Complete rest
  resolvers.get('ep_2')();
  resolvers.get('ep_3')();
  await flush();
  assert.deepEqual(started, ['ep_1', 'ep_2', 'ep_3', 'ep_4', 'ep_5']);
  resolvers.get('ep_4')();
  resolvers.get('ep_5')();
  await runPromise;
});

test('Backend generateBatchSegmentsAudio retries failed cues with backoff on 429/503 without failing the whole episode', async () => {
  const { generateBatchSegmentsAudio } = require('../services/ttsService');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-tts-429-retry-'));
  try {
    const segments = [
      { id: 1, khmer: 'សួស្តីអ្នកទាំងអស់គ្នា។', startSec: 0, endSec: 2, voiceId: 'km-KH-PisethNeural' },
      { id: 2, khmer: 'ថ្ងៃនេះអាកាសធាតុល្អណាស់។', startSec: 2, endSec: 4, voiceId: 'km-KH-SreymomNeural' },
      { id: 3, khmer: 'តោះយើងទៅឥឡូវនេះ។', startSec: 4, endSec: 6, voiceId: 'km-KH-PisethNeural' },
    ];
    const attemptsById = new Map();
    const rateLimitEvents = [];

    const results = await generateBatchSegmentsAudio(segments, tmpDir, {
      seriesId: 'test_series',
      episodeId: 'ep_429_test',
      rateLimitBackoffBaseMs: 5,
      maxCueRateLimitRetries: 3,
      onRateLimit: (evt) => rateLimitEvents.push(evt),
      generateSingleFn: async (seg) => {
        const count = (attemptsById.get(seg.id) || 0) + 1;
        attemptsById.set(seg.id, count);
        if (seg.id === 1 && count <= 2) {
          throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, code: 'TTS_RATE_LIMIT' });
        }
        if (seg.id === 2 && count === 1) {
          throw Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503, code: 'TTS_BUSY' });
        }
        return {
          ...seg,
          audioUrl: `/uploads/mock/seg_${seg.id}.mp3`,
          audioPath: path.join(tmpDir, `seg_${seg.id}.mp3`),
          audioFile: `seg_${seg.id}.mp3`,
          audioGenerated: true,
          ttsStatus: 'ready',
          _wasNewlySynthesized: true,
        };
      },
    });

    assert.equal(attemptsById.get(1), 3, 'Cue 1 should retry after 429 and succeed on attempt 3');
    assert.equal(attemptsById.get(2), 2, 'Cue 2 should retry after 503 and succeed on attempt 2');
    assert.equal(attemptsById.get(3), 1, 'Cue 3 should succeed on attempt 1');
    assert.equal(results.telemetry.failedCount, 0, 'Whole episode must NOT fail after transient 429/503');
    assert.equal(results.telemetry.succeededCount, 3);
    assert.equal(results.telemetry.rateLimitDetected, true);
    assert.ok(rateLimitEvents.some((e) => e.status === 429 && e.pauseMs === 30000));
    assert.ok(rateLimitEvents.some((e) => e.status === 503 && e.pauseMs === 30000));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Episode Queue header wires per-step concurrency selector (Steps 1-4) and live Running active/total badges', () => {
  const queueSection = fs.readFileSync(
    path.resolve(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchQueueSection.jsx'),
    'utf-8'
  );
  const selectorSrc = fs.readFileSync(
    path.resolve(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchConcurrencySelector.jsx'),
    'utf-8'
  );
  assert.match(queueSection, /<BatchConcurrencySelector/);
  assert.match(selectorSrc, /data-testid="voice-concurrency-selector"/);
  assert.match(selectorSrc, /data-testid="step-concurrency-popover"/);
  assert.match(selectorSrc, /voice-concurrency-btn-\$\{countOption\}/);
  assert.match(selectorSrc, /step-concurrency-btn-\$\{stepType\}-\$\{countOption\}/);
  assert.match(queueSection, /data-testid="voice-queue-running-badge"/);
  assert.match(queueSection, /Running \{voiceActiveCount\}\/\{voiceTotalCount\}/);
  assert.match(queueSection, /data-testid="autofit-queue-running-badge"/);
  assert.match(queueSection, /Running \{autofitActiveCount\}\/\{autofitTotalCount\}/);
  assert.match(queueSection, /data-testid="voice-queue-rate-limit-pause-badge"/);

  // Backend jobRoutes exposes /api/jobs/concurrency for Step 1 live sync
  const jobRoutesSrc = fs.readFileSync(
    path.resolve(__dirname, '..', 'routes', 'jobRoutes.js'),
    'utf-8'
  );
  assert.match(jobRoutesSrc, /router\.post\("\/concurrency"/);
  assert.match(jobRoutesSrc, /productionJobQueue\.setMaxConcurrency/);
});

test('Backend edgeQueue scales dynamically (2->3, 3->4, 4->5, 6->6), respects 429 throttle, and defers VoiceBank mirror during active batch TTS', async () => {
  const { createTtsQueue } = require('../services/ttsQueue');
  const { computeDesiredEdgeProviderSlots } = require('../services/ttsService');

  assert.equal(computeDesiredEdgeProviderSlots(1, 1), 3);
  assert.equal(computeDesiredEdgeProviderSlots(2, 2), 3);
  assert.equal(computeDesiredEdgeProviderSlots(3, 3), 4);
  assert.equal(computeDesiredEdgeProviderSlots(4, 4), 5);
  assert.equal(computeDesiredEdgeProviderSlots(6, 6), 6);

  const clock = makeFakeClock();
  const q = createTtsQueue({ ...clock, concurrency: 3, maxCap: 6 });
  const resolvers = [];
  const started = [];
  const jobs = Array.from({ length: 6 }, (_, i) =>
    q.run(() => {
      started.push(i);
      return new Promise((resolve) => resolvers.push(resolve));
    }, { interactive: false })
  );
  await flush();
  assert.equal(q.stats().active, 3);
  assert.deepEqual(started, [0, 1, 2]);

  // Increasing backend concurrency from 3 -> 5 immediately drains 2 more queued jobs
  q.setConcurrency(5);
  await flush();
  assert.equal(q.stats().active, 5);
  assert.deepEqual(started, [0, 1, 2, 3, 4]);

  for (const r of resolvers) r('ok');
  await flush();
  resolvers[5]?.('ok');
  await Promise.all(jobs);
  assert.equal(q.stats().active, 0);

  // Guard: drainVoiceBankMirrorQueue defers whenever activeTtsJobs.size > 0
  const ttsSrc = fs.readFileSync(path.resolve(__dirname, '..', 'services', 'ttsService.js'), 'utf-8');
  assert.match(ttsSrc, /if\s*\(activeTtsJobs\.size\s*>\s*0\)\s*\{[\s\S]*?scheduleVoiceBankMirrorDrain\(1000\)/);
});

test('Background FFmpeg master sync pool bounds global concurrency across episodes to prevent CPU starvation/120s timeout', async () => {
  const {
    enqueueBackgroundMasterSync,
    MAX_GLOBAL_BACKGROUND_MASTER_SYNCS,
  } = require('../routes/audio/ttsBatchPersistence');

  assert.equal(MAX_GLOBAL_BACKGROUND_MASTER_SYNCS, 2);

  let active = 0;
  let peakActive = 0;
  const completed = [];
  const tasks = Array.from({ length: 8 }, (_, idx) =>
    enqueueBackgroundMasterSync('test_series_cap', `ep_${idx + 1}`, async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      completed.push(`ep_${idx + 1}`);
      active -= 1;
    })
  );

  await Promise.all(tasks);
  assert.equal(peakActive, MAX_GLOBAL_BACKGROUND_MASTER_SYNCS);
  assert.equal(completed.length, 8);
});


