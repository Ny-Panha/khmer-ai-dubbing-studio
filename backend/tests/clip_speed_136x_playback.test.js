const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const rootDir = path.resolve(__dirname, '../..');
const audioSyncUtilsUrl = pathToFileURL(path.join(rootDir, 'frontend/src/utils/audioSyncUtils.js')).href;

test('changing a 1.0x clip speed to 1.36x preserves audioUrl, playback window, offset math, and playbackRate=1.36 with preservesPitch', async () => {
  const {
    computeSegmentAudioSyncTarget,
    getEpisodeAudioPlaybackPlan,
    getSegmentRelativePlaybackRate,
    playAudioElement,
    resolveSegmentAudioUrl,
  } = await import(audioSyncUtilsUrl);

  const seg94 = {
    id: 94,
    startSec: 205.8,
    endSec: 207.6,
    audioStartSec: 205.8,
    audioEndSec: Number((205.8 + 2.594 / 1.36).toFixed(3)),
    rawAudioDurationSec: 2.594,
    baseAudioDurationSec: 2.594,
    audioDurationSec: Number((2.594 / 1.36).toFixed(4)),
    finalAudioDuration: Number((2.594 / 1.36).toFixed(4)),
    speed: 1.36,
    appliedSpeed: 1.36,
    audioFileSpeed: 1.0,
    userCustomSpeed: true,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
    audioOutdated: false,
    audioUrl: '/uploads/projects/test_series/episodes/ep_34/audio/seg_94.mp3?t=123',
  };

  const resolvedUrl = resolveSegmentAudioUrl(seg94, 'test_series', 'ep_34');
  assert.equal(resolvedUrl, seg94.audioUrl);

  const plan = getEpisodeAudioPlaybackPlan({
    audioBaked: false,
    segments: [seg94],
    audioGenerated: true,
    fullAudioUrl: null,
    seriesId: 'test_series',
    episodeId: 'ep_34',
  });
  assert.equal(plan.mode, 'segments');
  assert.equal(plan.segmentAudioUrls.length, 1);

  const relativeRate = getSegmentRelativePlaybackRate(seg94.speed, seg94.audioFileSpeed);
  assert.equal(relativeRate, 1.36);

  const targetAtMid = computeSegmentAudioSyncTarget({
    seg: seg94,
    now: 206.8, // 1.0s into clip
    audioDuration: 2.594,
    detectedLeadSkipSec: 0,
    lookaheadSec: 0.035,
    playbackRate: relativeRate,
  });
  assert.equal(targetAtMid.inRange, true);
  assert.ok(targetAtMid.effectiveSegEnd > targetAtMid.segStart + 1.8);
  assert.equal(targetAtMid.expectedOffset, 1.36);

  const mockAudio = {
    muted: true,
    volume: 0,
    playbackRate: 1,
    preservesPitch: false,
    mozPreservesPitch: false,
    webkitPreservesPitch: false,
    played: false,
    play() {
      this.played = true;
      return Promise.resolve();
    },
  };
  await playAudioElement(mockAudio, { muted: false, volume: 1.0, playbackRate: relativeRate });
  assert.equal(mockAudio.played, true);
  assert.equal(mockAudio.muted, false);
  assert.equal(mockAudio.volume, 1.0);
  assert.equal(mockAudio.playbackRate, 1.36);
  assert.equal(mockAudio.preservesPitch, true);
});

test('changing a 1.18x pre-stretched clip (#94 real ep_34 case) to 1.36x computes exact relative rate and safe window even if trimmed end is invalid', async () => {
  const {
    computeSegmentAudioSyncTarget,
    getSegmentRelativePlaybackRate,
  } = await import(audioSyncUtilsUrl);

  const seg94Baked118 = {
    id: 94,
    startSec: 205.8,
    endSec: 207.6,
    audioStartSec: 205.8,
    audioEndSec: 207.707,
    rawAudioDurationSec: 2.594,
    audioDurationSec: 1.9074,
    finalAudioDuration: 1.9074,
    speed: 1.36,
    appliedSpeed: 1.36,
    audioFileSpeed: 1.18,
    audioOffset: 0,
    audioTrimmed: false,
    audioUrl: '/uploads/projects/test_series/episodes/ep_34/audio/seg_94.mp3',
  };

  const relativeRate = getSegmentRelativePlaybackRate(seg94Baked118.speed, seg94Baked118.audioFileSpeed);
  assert.ok(Math.abs(relativeRate - (1.36 / 1.18)) < 1e-6);

  const target = computeSegmentAudioSyncTarget({
    seg: seg94Baked118,
    now: 206.8,
    audioDuration: 2.194,
    playbackRate: relativeRate,
  });
  assert.equal(target.inRange, true);
  assert.ok(Math.abs(target.expectedOffset - 1.153) <= 0.002);
  assert.ok(target.effectiveSegEnd > 207.65);

  // Corrupted trimmed audioEndSec <= audioStartSec must never collapse effectiveSegEnd <= segStart
  const badTrimSeg = { ...seg94Baked118, audioTrimmed: true, audioEndSec: 205.8 };
  const safeTarget = computeSegmentAudioSyncTarget({
    seg: badTrimSeg,
    now: 206.0,
    audioDuration: 2.194,
    playbackRate: relativeRate,
  });
  assert.equal(safeTarget.inRange, true);
  assert.ok(safeTarget.effectiveSegEnd > safeTarget.segStart + 1.5);
});

test('playback sync clears stale buffering latch, avoids false stall-kill, and proxy preview includes speed fields', () => {
  const syncSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/components/player/usePlayerAudioSync.js'), 'utf8').replace(/\r\n/g, '\n');
  const proxySrc = fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/useProxyPreview.js'), 'utf8');
  const dubSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js'), 'utf8');

  assert.ok(syncSrc.includes('useWebAudioScheduler ?? false'), 'WebAudioScheduler must default to false');
  assert.ok(syncSrc.includes('if (videoBufferingRef.current) {\n          videoBufferingRef.current = false;\n        }'), 'syncLoop must clear stale videoBufferingRef once video readyState >= 3 and not seeking');
  assert.ok(syncSrc.includes('activeItem.stalledAtPerf = null;'), 'Progressing audio must clear stalledAtPerf to null');
  assert.ok(syncSrc.includes('const pastClipHead = expectedOffset > 0.15;'), 'reachedAudioEnd must not prematurely end clips at the head');
  assert.ok(proxySrc.includes("'speed'") && proxySrc.includes("'audioFileSpeed'"), 'Proxy preview spec must include segment speed fields');
  assert.ok(dubSrc.includes('!targetSeg.userCustomSpeed && Number(targetSeg.appliedSpeed) > 0'), 'handleUpdateSegmentSpeed must use appliedSpeed when deriving raw duration from pre-stretched TTS');
});
