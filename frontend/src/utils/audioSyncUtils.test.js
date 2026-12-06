import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLIP_SPEED_PRESETS,
  CLIP_SPEED_STEP,
  stepClipSpeed,
  shouldPreferMasterNarration,
  startSegmentAudioAtOffset,
} from './audioSyncUtils.js';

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

test('exposes all 11 clip speed presets and steps cleanly by ±0.05 without drift', () => {
  assert.deepEqual(
    CLIP_SPEED_PRESETS.map((preset) => preset.val),
    [0.75, 1.0, 1.25, 1.3, 1.35, 1.4, 1.45, 1.5, 1.6, 1.7, 1.8]
  );
  assert.equal(CLIP_SPEED_STEP, 0.05);
  assert.equal(stepClipSpeed(1.06, CLIP_SPEED_STEP), 1.11);
  assert.equal(stepClipSpeed(1.06, -CLIP_SPEED_STEP), 1.01);
  assert.equal(stepClipSpeed(1.35, CLIP_SPEED_STEP), 1.4);
  assert.equal(stepClipSpeed(1.3, -CLIP_SPEED_STEP), 1.25);
  assert.equal(stepClipSpeed(0.52, -CLIP_SPEED_STEP), 0.5);
  assert.equal(stepClipSpeed(1.98, CLIP_SPEED_STEP), 2.0);
});
