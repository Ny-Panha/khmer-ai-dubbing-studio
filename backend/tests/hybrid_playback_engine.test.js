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

test('segment audio URL resolver extracts uploads paths from Windows filesystem paths', async () => {
  const { resolveSegmentAudioUrl } = await import(pathToFileURL(sourcePath).href);

  assert.equal(
    resolveSegmentAudioUrl({ audioPath: 'E:\\studio\\uploads\\projects\\series-a\\episodes\\ep-1\\audio\\voice.mp3' }),
    '/uploads/projects/series-a/episodes/ep-1/audio/voice.mp3'
  );
  assert.equal(resolveSegmentAudioUrl({ audioPath: 'E:\\studio\\private\\voice.mp3' }), null);
});

test('master narration playback invokes play with an audible media state', async () => {
  const { getEpisodeAudioPlaybackPlan, playAudioElement } = await import(pathToFileURL(sourcePath).href);
  const plan = getEpisodeAudioPlaybackPlan({
    audioGenerated: true,
    fullAudioUrl: '/uploads/master-narration.mp3',
    segments: [{ id: 'legacy', audioDurationSec: 2 }],
    seriesId: 'series-a',
    episodeId: 'episode-28',
  });
  let playCalls = 0;
  const audio = {
    paused: true,
    muted: true,
    volume: 0,
    playbackRate: 1,
    play() {
      playCalls += 1;
      this.paused = false;
      return Promise.resolve();
    },
  };

  assert.equal(plan.mode, 'master');
  assert.equal(plan.audioUrl, '/uploads/master-narration.mp3');
  await playAudioElement(audio, { muted: false, volume: 0.8, playbackRate: 1 });
  assert.equal(playCalls, 1);
  assert.equal(audio.paused, false);
  assert.equal(audio.muted, false);
  assert.equal(audio.volume, 0.8);
});

test('segment playback resolves filename-only audio and invokes play audibly at custom speed', async () => {
  const { getEpisodeAudioPlaybackPlan, getSegmentRelativePlaybackRate, playAudioElement } =
    await import(pathToFileURL(sourcePath).href);
  const segment = {
    id: 'clip-154',
    audioFile: 'voice-154.mp3',
    speed: 1.8,
    audioFileSpeed: 1,
  };
  const plan = getEpisodeAudioPlaybackPlan({
    segments: [segment],
    audioGenerated: true,
    fullAudioUrl: '/uploads/master-narration.mp3',
    seriesId: 'series-a',
    episodeId: 'episode-28',
  });
  let playCalls = 0;
  const audio = {
    src: plan.segmentAudioUrls[0]?.url,
    paused: true,
    muted: true,
    volume: 0,
    playbackRate: 1,
    play() {
      playCalls += 1;
      this.paused = false;
      return Promise.resolve();
    },
  };

  assert.equal(plan.mode, 'segments');
  assert.equal(audio.src, '/uploads/projects/series-a/episodes/episode-28/audio/voice-154.mp3');
  await playAudioElement(audio, {
    muted: false,
    volume: 0.75,
    playbackRate: getSegmentRelativePlaybackRate(segment.speed, segment.audioFileSpeed),
  });
  assert.equal(playCalls, 1);
  assert.equal(audio.paused, false);
  assert.equal(audio.muted, false);
  assert.equal(audio.volume, 0.75);
  assert.equal(audio.playbackRate, 1.8);
});

test('segment HTML playback retries on canplay and restores an unmuted element', () => {
  const source = fs.readFileSync(hookPath, 'utf8');

  assert.match(source, /addEventListener\('canplay', onCanPlay, \{ once: true \}\)/);
  assert.match(source, /isSegmentPlaybackWindowActive\(liveTlNow, segStart, effectiveSegEnd\)/);
  assert.match(source, /htmlAudioOnlyKeys:/);
  assert.match(source, /playAudioElement\(audio/);
  assert.match(source, /shouldUseHtmlAudioFallback\(enginePlan, audioContext\?\.state\)/);
  assert.match(source, /seriesId,\s+episodeId,\s+htmlAudioOnlyKeys:/);
  assert.match(source, /playAudioElement\(a,\s*\{\s*muted: isKhmerMuted/);
});
