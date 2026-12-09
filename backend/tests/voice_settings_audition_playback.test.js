const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '../..');
const voiceSettingsSource = fs.readFileSync(
  path.join(rootDir, 'frontend', 'src', 'components', 'voice', 'VoiceSettings.jsx'),
  'utf8'
);

function createPlaybackHarness({ fetchImpl, firstPlayError = null } = {}) {
  const releaseStart = voiceSettingsSource.indexOf('function releaseSegmentAudioEffect()');
  const playStart = voiceSettingsSource.indexOf('function playSegmentAudio(');
  const playEnd = voiceSettingsSource.indexOf('const handleSingleRegen = async', playStart);
  assert.ok(releaseStart >= 0 && playStart > releaseStart && playEnd > playStart);

  const timers = new Map();
  const audioInstances = [];
  const revokedUrls = [];
  const fetchCalls = [];
  const playbackErrors = {};
  const segmentAudioRef = { current: null };
  let blockedId = null;
  let nextTimerId = 1;
  let nextObjectUrl = 1;
  let firstPlayPending = firstPlayError !== null;

  class FakeAudio {
    constructor() {
      this.src = '';
      this.currentTime = 0;
      this.readyState = 0;
      this.networkState = 1;
      this.paused = true;
      this.ended = false;
      this.error = null;
      this.playCalls = 0;
      audioInstances.push(this);
    }

    play() {
      this.playCalls += 1;
      this.paused = false;
      if (firstPlayPending) {
        firstPlayPending = false;
        return Promise.reject(Object.assign(new Error(firstPlayError), { name: firstPlayError }));
      }
      return Promise.resolve();
    }

    pause() {
      this.paused = true;
    }

    load() {}

    removeAttribute(name) {
      if (name === 'src') this.src = '';
    }
  }

  const functions = vm.runInNewContext(
    [
      'let playingSegmentId = null;',
      voiceSettingsSource.slice(releaseStart, playStart),
      voiceSettingsSource.slice(playStart, playEnd),
      '({ playSegmentAudio, releaseSegmentAudio })',
    ].join('\n'),
    {
      AbortController,
      Audio: FakeAudio,
      URL: {
        createObjectURL: () => `blob:audition-${nextObjectUrl++}`,
        revokeObjectURL: (url) => revokedUrls.push(url),
      },
      fetch: async (...args) => {
        fetchCalls.push(args);
        if (fetchImpl) return fetchImpl(...args);
        return {
          ok: true,
          status: 200,
          headers: { get: () => '3' },
          blob: async () => ({ size: 3 }),
        };
      },
      resolveMediaUrl: (url) => `http://localhost:5000${url}`,
      shouldApplyRealtimeInnerThoughtReverb: () => false,
      segmentAudioRef,
      segmentAudioEffectRef: { current: { ctx: null, source: null, chain: null } },
      segmentAudioStallTimerRef: { current: null },
      segmentAudioFallbackAbortRef: { current: null },
      segmentAudioFallbackTimerRef: { current: null },
      segmentAudioObjectUrlRef: { current: null },
      scriptData: null,
      stopTestAudio: () => {},
      setPlayingSegmentId: () => {},
      setAutoplayBlockedId: (id) => { blockedId = id; },
      setPlaybackErrorMap: (update) => Object.assign(playbackErrors, update(playbackErrors)),
      setAudioGenerated: () => {},
      setAudioOutdated: () => {},
      setFullAudioUrl: () => {},
      setFullAudioPath: () => {},
      console: { log: () => {}, error: () => {} },
      setTimeout: (callback, delay) => {
        const id = nextTimerId++;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    }
  );

  return {
    ...functions,
    segmentAudioRef,
    timers,
    audioInstances,
    revokedUrls,
    fetchCalls,
    playbackErrors,
    get blockedId() { return blockedId; },
    fireTimer(delay) {
      const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `Expected a ${delay}ms timer`);
      timers.delete(entry[0]);
      entry[1].callback();
    },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('VoiceSettings segment audition buffering recovery', () => {
  it('waits 6s, retries once through a no-store blob, and revokes the object URL on release', async () => {
    const harness = createPlaybackHarness();
    harness.playSegmentAudio('/audio/clip.mp3', 7);
    const audio = harness.audioInstances[0];

    audio.onwaiting();
    harness.fireTimer(6000);
    await flushMicrotasks();

    assert.equal(harness.fetchCalls.length, 1);
    assert.equal(harness.fetchCalls[0][0], 'http://localhost:5000/audio/clip.mp3');
    assert.equal(harness.fetchCalls[0][1].cache, 'no-store');
    assert.equal(audio.src, 'blob:audition-1');
    assert.equal(audio.playCalls, 2);

    audio.onwaiting();
    harness.fireTimer(6000);
    assert.equal(harness.fetchCalls.length, 1, 'A failed blob retry must not fetch again');
    assert.deepEqual(harness.revokedUrls, ['blob:audition-1']);
    assert.equal(audio.onwaiting, null);
    assert.equal(harness.timers.size, 0);
  });

  it('uses a 4s mid-playback watchdog and does not mistake progressing HAVE_CURRENT_DATA for a stall', () => {
    const harness = createPlaybackHarness();
    harness.playSegmentAudio('/audio/clip.mp3', 8);
    const audio = harness.audioInstances[0];

    audio.oncanplay();
    assert.equal(harness.timers.size, 0, 'canplay clears the load watchdog');
    audio.currentTime = 1;
    audio.ontimeupdate();
    audio.readyState = 2;
    audio.onwaiting();
    audio.currentTime = 1.1;
    harness.fireTimer(4000);

    assert.equal(harness.fetchCalls.length, 0);
    assert.equal(harness.segmentAudioRef.current, audio);
    audio.onended();
    assert.equal(harness.segmentAudioRef.current, null);
    assert.equal(audio.onended, null);
    assert.equal(harness.timers.size, 0);
  });

  it('does not fetch-retry NotAllowedError or AbortError playback rejections', async () => {
    for (const errorName of ['NotAllowedError', 'AbortError']) {
      const harness = createPlaybackHarness({ firstPlayError: errorName });
      harness.playSegmentAudio('/audio/clip.mp3', 9);
      await flushMicrotasks();

      assert.equal(harness.fetchCalls.length, 0);
      if (errorName === 'NotAllowedError') assert.equal(harness.blockedId, '9');
      assert.equal(harness.audioInstances[0].onwaiting, null);
      assert.equal(harness.timers.size, 0);
    }
  });
});
