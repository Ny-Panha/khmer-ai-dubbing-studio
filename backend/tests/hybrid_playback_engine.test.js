const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');

const sourcePath = path.resolve(__dirname, '../../frontend/src/utils/audioSyncUtils.js');
const hookPath = path.resolve(__dirname, '../../frontend/src/components/player/usePlayerAudioSync.js');

test('playback engine keeps ordinary clips on Web Audio and pitch-preserving speed clips on HTML audio', async () => {
  const { getSegmentPlaybackEnginePlan, normalizeKhmerVolume, shouldUseHtmlAudioFallback } =
    await import(pathToFileURL(sourcePath).href);
  const normal = { id: 'normal', speed: 1, audioFileSpeed: 1 };
  const customSpeed = { id: 'custom', speed: 1.8, audioFileSpeed: 1 };

  const plan = getSegmentPlaybackEnginePlan([normal, customSpeed], true, true);

  assert.equal(plan.useWebAudio, true);
  assert.deepEqual(plan.webAudioSegments, [normal]);
  assert.deepEqual(plan.htmlAudioSegments, [customSpeed]);
  assert.equal(normalizeKhmerVolume(undefined), 1);
  assert.equal(normalizeKhmerVolume(null), 1);
  assert.equal(normalizeKhmerVolume(Number.NaN), 1);
  assert.equal(normalizeKhmerVolume(0), 0);
  assert.equal(shouldUseHtmlAudioFallback(plan, 'running'), false);
  assert.equal(shouldUseHtmlAudioFallback(plan, 'suspended'), true);
});

test('playback selects HTML audio when Web Audio is unavailable', async () => {
  const { getSegmentPlaybackEnginePlan } = await import(pathToFileURL(sourcePath).href);
  const segments = [{ id: 'voice', audioUrl: '/voice.mp3' }];

  const unavailablePlan = getSegmentPlaybackEnginePlan(segments, true, false);

  assert.equal(unavailablePlan.useWebAudio, false);
  assert.deepEqual(unavailablePlan.htmlAudioSegments, segments);
});

test('segment HTML playback retries on canplay and restores an unmuted element', () => {
  const source = fs.readFileSync(hookPath, 'utf8');

  assert.match(source, /addEventListener\('canplay', onCanPlay, \{ once: true \}\)/);
  assert.match(source, /isSegmentPlaybackWindowActive\(liveTlNow, segStart, effectiveSegEnd\)/);
  assert.match(source, /htmlAudioOnlyKeys:/);
  assert.match(source, /audio\.muted = false/);
  assert.match(source, /shouldUseHtmlAudioFallback\(enginePlan, audioContext\?\.state\)/);
});
