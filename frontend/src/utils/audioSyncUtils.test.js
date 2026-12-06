import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldPreferMasterNarration, startSegmentAudioAtOffset } from './audioSyncUtils.js';

function createAudio({ currentTime = 0, ended = false } = {}) {
  const audio = {
    currentTime,
    duration: 4,
    ended,
    paused: true,
    readyState: 1,
    seeking: false,
    playCalls: [],
    play() {
      this.playCalls.push(this.currentTime);
      this.paused = false;
      return Promise.resolve();
    },
  };
  return audio;
}

test('starts a segment at its base offset when replaying an ended clip', async () => {
  const audio = createAudio({ currentTime: 3.9, ended: true });
  const activeItem = { hasEnded: true };

  await startSegmentAudioAtOffset(audio, activeItem, 0.18);

  assert.equal(audio.currentTime, 0.18);
  assert.equal(activeItem.hasEnded, false);
  assert.deepEqual(audio.playCalls, [0.18]);
});

test('rewinds stale audio when playback starts directly at the segment head', async () => {
  const audio = createAudio({ currentTime: 0.03 });

  await startSegmentAudioAtOffset(audio, null, 0);

  assert.equal(audio.currentTime, 0);
  assert.deepEqual(audio.playCalls, [0]);
});

test('prefers the master narration only while it is present and current', () => {
  assert.equal(shouldPreferMasterNarration({ fullAudioUrl: '/uploads/master.mp3' }), true);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    segments: [{ speedPending: true }],
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    segments: [{ audioOutdated: true }],
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    audioOutdated: true,
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    audioBaked: true,
  }), false);
});
