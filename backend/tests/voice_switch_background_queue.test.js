import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createVoiceSwitchQueue,
  VOICE_SWITCH_MAX_CONCURRENCY,
  VOICE_SWITCH_ATTEMPT_TIMEOUT_MS,
  VOICE_SWITCH_MAX_ATTEMPTS,
  VOICE_SWITCH_RETRY_DELAYS_MS,
  getVoiceSwitchRetryDelayMs,
} from '../../frontend/src/utils/voiceSwitchQueue.js';
import { generateSingleSegmentAudio } from '../../frontend/src/services/api/audioApi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '../..');

function createFakeClock() {
  let currentTime = 1_000_000;
  let nextId = 1;
  const timers = new Map();

  const setTimer = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { id, fn, dueAt: currentTime + Math.max(0, ms), delay: ms });
    return id;
  };

  const clearTimer = (id) => {
    timers.delete(id);
  };

  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  };

  const advanceBy = async (ms) => {
    const target = currentTime + ms;
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.dueAt <= target && (!earliest || t.dueAt < earliest.dueAt)) {
          earliest = t;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      currentTime = earliest.dueAt;
      earliest.fn();
      await flushMicrotasks();
    }
    currentTime = target;
    await flushMicrotasks();
  };

  return {
    now: () => currentTime,
    setTimer,
    clearTimer,
    advanceBy,
    flushMicrotasks,
    pendingTimerCount: () => timers.size,
  };
}

describe('Single-Clip Voice Switch Fire-and-Forget Background Queue + Auto-Retry', () => {
  it('1. Rapid-clicking #136..#141 runs up to 2 clips in parallel and drains the rest smoothly', async () => {
    const clock = createFakeClock();
    let latestMap = new Map();
    const queue = createVoiceSwitchQueue({
      maxConcurrency: VOICE_SWITCH_MAX_CONCURRENCY,
      attemptTimeoutMs: VOICE_SWITCH_ATTEMPT_TIMEOUT_MS,
      maxAttempts: VOICE_SWITCH_MAX_ATTEMPTS,
      retryDelaysMs: VOICE_SWITCH_RETRY_DELAYS_MS,
      onStateChange: (m) => { latestMap = m; },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    assert.equal(VOICE_SWITCH_MAX_CONCURRENCY, 2);
    assert.equal(VOICE_SWITCH_ATTEMPT_TIMEOUT_MS, 30000);
    assert.equal(VOICE_SWITCH_MAX_ATTEMPTS, 10);
    assert.deepEqual([...VOICE_SWITCH_RETRY_DELAYS_MS], [800, 1500, 3000, 5000, 8000]);

    let peakActive = 0;
    const deferreds = new Map();
    const succeeded = [];

    const promises = [136, 137, 138, 139, 140, 141].map((id) =>
      queue.enqueue({
        segmentId: id,
        targetVoiceId: 'km-KH-SreymomNeural',
        requestSeq: 1,
        runAttempt: () => {
          peakActive = Math.max(peakActive, queue.getActiveCount());
          return new Promise((resolve) => {
            deferreds.set(id, resolve);
          });
        },
        onSuccess: (res) => succeeded.push({ id, audioUrl: res.audioUrl }),
      })
    );

    await clock.flushMicrotasks();

    assert.equal(peakActive, 2, 'At most 2 clips should run in parallel');
    assert.equal(queue.getActiveCount(), 2);
    assert.equal(latestMap.size, 6, 'All 6 clips tracked independently in pendingVoiceSwitches Map');
    assert.equal(latestMap.get('136').status, 'generating');
    assert.equal(latestMap.get('137').status, 'generating');
    assert.equal(latestMap.get('138').status, 'queued');
    assert.equal(latestMap.get('140').status, 'queued');
    assert.equal(latestMap.get('141').status, 'queued');

    // Finish #136 & #137 -> #138 & #139 should immediately start
    deferreds.get(136)({ audioUrl: '/audio/136_sreymom.mp3' });
    deferreds.get(137)({ audioUrl: '/audio/137_sreymom.mp3' });
    await clock.flushMicrotasks();

    assert.equal(latestMap.has('136'), false);
    assert.equal(latestMap.has('137'), false);
    assert.equal(latestMap.get('138').status, 'generating');
    assert.equal(latestMap.get('139').status, 'generating');
    assert.equal(peakActive, 2);

    for (const id of [138, 139]) {
      deferreds.get(id)({ audioUrl: `/audio/${id}_sreymom.mp3` });
    }
    await clock.flushMicrotasks();
    assert.equal(latestMap.get('140').status, 'generating');
    assert.equal(latestMap.get('141').status, 'generating');

    for (const id of [140, 141]) {
      deferreds.get(id)({ audioUrl: `/audio/${id}_sreymom.mp3` });
    }
    const results = await Promise.all(promises);
    assert.equal(results.filter(Boolean).length, 6);
    assert.equal(succeeded.length, 6);
    assert.equal(latestMap.size, 0);
    assert.equal(clock.pendingTimerCount(), 0);
  });

  it('2. Latest-wins guard: rapid Sreymom -> Piseth on same clip aborts stale request and applies only latest voice', async () => {
    const clock = createFakeClock();
    const abortedSignals = [];
    const applied = [];
    let staleResolve = null;

    const queue = createVoiceSwitchQueue({
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    const p1 = queue.enqueue({
      segmentId: 136,
      targetVoiceId: 'km-KH-SreymomNeural',
      requestSeq: 1,
      runAttempt: ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => abortedSignals.push('seq1'));
        staleResolve = resolve;
      }),
      onSuccess: (res) => applied.push({ seq: 1, voice: res.voiceId }),
    });

    await clock.flushMicrotasks();

    const p2 = queue.enqueue({
      segmentId: 136,
      targetVoiceId: 'km-KH-PisethNeural',
      requestSeq: 2,
      runAttempt: async () => ({ voiceId: 'km-KH-PisethNeural', audioUrl: '/audio/136_piseth.mp3' }),
      onSuccess: (res) => applied.push({ seq: 2, voice: res.voiceId }),
    });

    // Even if stale promise resolves right after abort, it must be completely ignored
    staleResolve?.({ voiceId: 'km-KH-SreymomNeural', audioUrl: '/audio/136_sreymom.mp3' });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(abortedSignals, ['seq1'], 'Stale in-flight request must be aborted');
    assert.equal(r1, null);
    assert.equal(r2.voiceId, 'km-KH-PisethNeural');
    assert.deepEqual(applied, [{ seq: 2, voice: 'km-KH-PisethNeural' }]);
    assert.equal(clock.pendingTimerCount(), 0);
  });

  it('rejects an out-of-order lower intent sequence without cancelling the latest segment request', async () => {
    const clock = createFakeClock();
    const queue = createVoiceSwitchQueue({
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });
    let resolveLatest;
    let latestAborted = false;
    const latestRequest = queue.enqueue({
      segmentId: 28,
      targetVoiceId: 'km-KH-SreymomNeural',
      requestSeq: 2,
      runAttempt: ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { latestAborted = true; });
        resolveLatest = resolve;
      }),
    });
    await clock.flushMicrotasks();

    const staleRequest = await queue.enqueue({
      segmentId: 28,
      targetVoiceId: 'km-KH-PisethNeural',
      requestSeq: 1,
      runAttempt: async () => ({ voiceId: 'km-KH-PisethNeural' }),
    });
    assert.equal(staleRequest, null);
    assert.equal(latestAborted, false);

    resolveLatest({ voiceId: 'km-KH-SreymomNeural', audioUrl: '/audio/28_sreymom.mp3' });
    assert.equal((await latestRequest).voiceId, 'km-KH-SreymomNeural');
  });

  it('propagates delivery-toggle cancellation into the single-segment TTS request', async (t) => {
    let fetchCalls = 0;
    t.mock.method(globalThis, 'fetch', (_url, options) => {
      fetchCalls += 1;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    });
    const controller = new AbortController();
    const request = generateSingleSegmentAudio(
      { id: 28, khmer: 'សំឡេងសាកល្បង' },
      { voiceId: 'km-KH-SreymomNeural', signal: controller.signal, maxAttempts: 2, timeoutMs: 30000 }
    );
    controller.abort();

    await assert.rejects(request, (err) => err.code === 'TTS_CANCELLED');
    assert.equal(fetchCalls, 1, 'an aborted intent must not retry with a stale request');
  });

  it('3. Transient errors retry with short backoff, honoring server Retry-After, without blocking peer clips', async () => {
    const clock = createFakeClock();
    let latestMap = new Map();
    const attemptTimestamps = [];
    const retryUpdates = [];

    const queue = createVoiceSwitchQueue({
      maxConcurrency: 1, // Prove retrying clip releases its concurrency slot during backoff!
      attemptTimeoutMs: 30000,
      maxAttempts: 10,
      retryDelaysMs: VOICE_SWITCH_RETRY_DELAYS_MS,
      onStateChange: (m) => { latestMap = m; },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    let callNum = 0;
    let peerFinished = false;

    const p136 = queue.enqueue({
      segmentId: 136,
      targetVoiceId: 'km-KH-SreymomNeural',
      requestSeq: 1,
      runAttempt: ({ signal }) => {
        callNum += 1;
        attemptTimestamps.push(clock.now());
        // Attempt 1: hang forever -> must abort at 30s timeout
        if (callNum === 1) {
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
          });
        }
        // Honor upstream retry hints, then retry transient network failures.
        if (callNum < 10) {
          if (callNum === 2) {
            return Promise.reject(Object.assign(new Error('Rate limited'), {
              status: 429,
              data: { code: 'TTS_RATE_LIMIT', retryAfterSec: 4 },
            }));
          }
          if (callNum === 3) {
            return Promise.reject(Object.assign(new Error('Empty TTS stream'), {
              status: 503,
              data: { code: 'TTS_EMPTY_STREAM', retryAfterSec: 2 },
            }));
          }
          return Promise.reject(new Error('Network Error'));
        }
        // Attempt 10: succeed!
        return Promise.resolve({ audioUrl: '/audio/136_ok.mp3', voiceId: 'km-KH-SreymomNeural' });
      },
      onAttemptUpdate: (snap) => retryUpdates.push({ status: snap.status, attempt: snap.attempt, retryCount: snap.retryCount }),
    });

    // Enqueue peer #137 right behind #136 while concurrency=1
    const p137 = queue.enqueue({
      segmentId: 137,
      targetVoiceId: 'km-KH-PisethNeural',
      requestSeq: 1,
      runAttempt: async () => ({ audioUrl: '/audio/137_ok.mp3', voiceId: 'km-KH-PisethNeural' }),
      onSuccess: () => { peerFinished = true; },
    });

    await clock.flushMicrotasks();
    assert.equal(callNum, 1);
    assert.equal(peerFinished, false);

    // Advance 30s -> #136 times out, enters Retry #1 (800ms wait), and releases its slot for #137.
    await clock.advanceBy(30000);
    assert.equal(peerFinished, true, 'Peer clip #137 must run immediately while #136 sleeps in retry backoff');
    assert.equal(latestMap.get('136').status, 'retrying');
    assert.equal(latestMap.get('136').retryCount, 1);
    assert.equal(latestMap.get('136').nextRetryAt, clock.now() + 800);

    const expectedDelays = [800, 4000, 2000, 5000, 8000, 8000, 8000, 8000, 8000];
    for (let i = 0; i < expectedDelays.length; i++) {
      assert.equal(
        getVoiceSwitchRetryDelayMs(i + 1, VOICE_SWITCH_RETRY_DELAYS_MS, i === 1
          ? { data: { retryAfterSec: 4 } }
          : i === 2
            ? { data: { retryAfterSec: 2 } }
            : null),
        expectedDelays[i]
      );
      await clock.advanceBy(expectedDelays[i]);
    }

    const [res136, res137] = await Promise.all([p136, p137]);
    assert.equal(callNum, 10);
    assert.equal(res136.audioUrl, '/audio/136_ok.mp3');
    assert.equal(res137.audioUrl, '/audio/137_ok.mp3');
    assert.equal(latestMap.size, 0);
    assert.ok(retryUpdates.some((u) => u.status === 'retrying' && u.retryCount === 2));

    // Check actual elapsed intervals between attempt 1 timeout (t0+30000) and attempts 2..10
    const t0 = attemptTimestamps[0];
    assert.equal(attemptTimestamps[1] - t0, 30000 + 800);
    assert.equal(attemptTimestamps[2] - attemptTimestamps[1], 4000);
    assert.equal(attemptTimestamps[3] - attemptTimestamps[2], 2000);
    assert.equal(attemptTimestamps[4] - attemptTimestamps[3], 5000);
    assert.equal(attemptTimestamps[9] - attemptTimestamps[8], 8000);
  });

  it('does not automatically retry permanent HTTP errors', async () => {
    const clock = createFakeClock();
    let attempts = 0;
    let exhausted = null;
    const queue = createVoiceSwitchQueue({
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    const result = await queue.enqueue({
      segmentId: 'invalid-request',
      targetVoiceId: 'km-KH-SreymomNeural',
      requestSeq: 1,
      runAttempt: async () => {
        attempts += 1;
        throw Object.assign(new Error('Invalid segment'), { status: 400 });
      },
      onExhausted: (_err, snapshot) => { exhausted = snapshot; },
    });

    assert.equal(result, null);
    assert.equal(attempts, 1);
    assert.equal(exhausted.attempt, 1);
    assert.equal(clock.pendingTimerCount(), 0);
  });

  it('4. Episode/project switch or unmount cancels all active requests and pending retry timers cleanly', async () => {
    const clock = createFakeClock();
    let latestMap = new Map();
    const aborted = [];
    let zombieCalls = 0;

    const queue = createVoiceSwitchQueue({
      maxConcurrency: 2,
      attemptTimeoutMs: 30000,
      maxAttempts: 10,
      onStateChange: (m) => { latestMap = m; },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    // Clip 1: transient timeout -> enters retry timer
    let c1Calls = 0;
    const p1 = queue.enqueue({
      segmentId: 136,
      targetVoiceId: 'km-KH-SreymomNeural',
      requestSeq: 1,
      runAttempt: () => {
        c1Calls += 1;
        if (c1Calls > 1) zombieCalls += 1;
        return Promise.reject(Object.assign(new Error('TTS request timed out'), { code: 'TTS_TIMEOUT' }));
      },
    });

    // Clip 2: in-flight hanging
    const p2 = queue.enqueue({
      segmentId: 137,
      targetVoiceId: 'km-KH-PisethNeural',
      requestSeq: 1,
      runAttempt: ({ signal }) => new Promise(() => {
        signal.addEventListener('abort', () => aborted.push(137));
      }),
    });

    // Clip 3: in-flight hanging
    const p3 = queue.enqueue({
      segmentId: 138,
      targetVoiceId: 'km-KH-SreymomNeural',
      requestSeq: 1,
      runAttempt: ({ signal }) => new Promise(() => {
        signal.addEventListener('abort', () => aborted.push(138));
      }),
    });

    // Clip 4: queued behind Clip 2 & 3
    const p4 = queue.enqueue({
      segmentId: 139,
      targetVoiceId: 'km-KH-PisethNeural',
      requestSeq: 1,
      runAttempt: async () => {
        zombieCalls += 1;
        return { audioUrl: '/zombie.mp3' };
      },
    });

    await clock.flushMicrotasks();
    assert.equal(latestMap.get('136').status, 'retrying');
    assert.ok(clock.pendingTimerCount() >= 1);

    // Simulate episode switch / unmount
    queue.cancelAll();

    const settled = await Promise.all([p1, p2, p3, p4]);
    assert.deepEqual(settled, [null, null, null, null]);
    assert.deepEqual(aborted.sort(), [137, 138]);
    assert.equal(latestMap.size, 0);
    assert.equal(clock.pendingTimerCount(), 0, 'All retry and timeout timers must be cleared');

    // Advance 2 minutes -> zero zombie retries may fire
    await clock.advanceBy(120000);
    assert.equal(zombieCalls, 0);
  });

  it('5. Integration audit: useAudioDubbing, App, VoiceSettings, ClipInspectorPanel & TimelineTracksCanvas wired cleanly', () => {
    const hookSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js'), 'utf8');
    const panelSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/components/voice/ClipInspectorPanel.jsx'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/components/voice/VoiceSettings.jsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/App.jsx'), 'utf8');
    const timelineSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8');

    assert.ok(hookSrc.includes('const [pendingVoiceSwitches, setPendingVoiceSwitches] = useState(() => new Map())'));
    assert.ok(hookSrc.includes('voiceSwitchQueueRef.current?.cancelAll()'), 'Episode/project switch cleanup must cancel all timers');
    assert.ok(hookSrc.includes('voiceSwitchQueueRef.current.enqueue({'), 'handleUpdateSegmentVoice must enqueue into background queue');
    assert.ok(!hookSrc.includes('reverting voice assignment'), 'Must NEVER revert user chosen voice on failure');

    assert.ok(appSrc.includes('prev.pendingVoiceSwitches !== next.pendingVoiceSwitches'), 'MemoVoiceSettings must re-render on pendingVoiceSwitches changes');
    assert.ok(appSrc.includes('pendingVoiceSwitches={audio.pendingVoiceSwitches}'), 'App must pass pendingVoiceSwitches to VoiceSettings');
    assert.ok(settingsSrc.includes('pendingVoiceSwitches={pendingVoiceSwitches}'), 'VoiceSettings must pass pendingVoiceSwitches to ClipInspectorPanel');

    assert.ok(panelSrc.includes('pendingVoiceSwitches = null'), 'ClipInspectorPanel must accept pendingVoiceSwitches prop');
    assert.ok(panelSrc.includes('Retry #{voiceRetryCount}'), 'ClipInspectorPanel must display per-clip Retry #N badge');
    assert.ok(!panelSrc.includes('switchingVoiceTarget'), 'ClipInspectorPanel must not use local voice-switch lock');
    assert.ok(timelineSrc.includes('Retry #${voiceRetryCount}'), 'Timeline clip should also surface Retry #N');
  });
});
