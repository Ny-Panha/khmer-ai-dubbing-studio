const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');

const sourcePath = path.resolve(__dirname, '../../frontend/src/utils/audioSyncUtils.js');
const hookPath = path.resolve(__dirname, '../../frontend/src/components/player/usePlayerAudioSync.js');

test('playback engine keeps ordinary clips on Web Audio and pitch-preserving speed clips on HTML audio', async () => {
  const { getSegmentPlaybackEnginePlan } = await import(pathToFileURL(sourcePath).href);
  const normal = { id: 'normal', speed: 1, audioFileSpeed: 1 };
  const customSpeed = { id: 'custom', speed: 1.8, audioFileSpeed: 1 };

  const plan = getSegmentPlaybackEnginePlan([normal, customSpeed], true, true);

  assert.equal(plan.useWebAudio, true);
  assert.deepEqual(plan.webAudioSegments, [normal]);
  assert.deepEqual(plan.htmlAudioSegments, [customSpeed]);
});

test('segment HTML playback has a canplay retry guarded by its active timeline window', () => {
  const source = fs.readFileSync(hookPath, 'utf8');

  assert.match(source, /addEventListener\('canplay', onCanPlay, \{ once: true \}\)/);
  assert.match(source, /isSegmentPlaybackWindowActive\(liveTlNow, segStart, effectiveSegEnd\)/);
  assert.match(source, /htmlAudioOnlyKeys:/);
});
