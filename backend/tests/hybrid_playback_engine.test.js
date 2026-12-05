const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const { autoAlign, splitSegment } = require('../../frontend/src/utils/timelineOps.js');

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

test('live speed drafts route only the edited clip through pitch-preserving playback', async () => {
  const { applySegmentSpeedDrafts, getSegmentPlaybackEnginePlan } =
    await import(pathToFileURL(sourcePath).href);
  const { getSegmentSpeedDraftPreviewKey } =
    await import(pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/sliderDraftPreview.js')).href);
  const segments = [
    { id: 'before', speed: 1, audioFileSpeed: 1 },
    { id: 'draft', speed: 1, audioFileSpeed: 1 },
    { id: 'after', speed: 1, audioFileSpeed: 1 },
  ];

  const previewSegments = applySegmentSpeedDrafts(
    segments,
    new Map([[getSegmentSpeedDraftPreviewKey(segments[1], 1), 1.5]])
  );
  const plan = getSegmentPlaybackEnginePlan(previewSegments, true, true);

  assert.equal(segments[1].speed, 1, 'draft speed must not mutate persisted timeline state');
  assert.equal(previewSegments[1].speed, 1.5);
  assert.equal(previewSegments[1].speedPending, true);
  assert.deepEqual(plan.webAudioSegments.map((segment) => segment.id), ['before', 'after']);
  assert.deepEqual(plan.htmlAudioSegments.map((segment) => segment.id), ['draft']);
});

test('speed API responses merge audio fields without reverting newer timeline edits', async () => {
  const { mergeSegmentSpeedAudioResult } = await import(pathToFileURL(sourcePath).href);
  const current = {
    id: 'clip-7',
    startSec: 20,
    endSec: 23,
    audioStartSec: 20,
    audioEndSec: 23,
    duration: 3,
    trackRow: 2,
    userShifted: true,
    ttsStatus: 'warning',
    audioOffset: 1,
    audioFileSpeed: 1,
    speed: 2,
    speedPending: true,
  };
  const staleResponse = {
    startSec: 2,
    endSec: 5,
    audioStartSec: 2,
    audioEndSec: 3,
    trackRow: 0,
    userShifted: false,
    ttsStatus: 'ready',
    audioOffset: 0.5,
    audioFileSpeed: 2,
    speed: 2,
    appliedSpeed: 2,
    audioDurationSec: 1,
    finalAudioDuration: 1,
    audioUrl: '/uploads/retimed.mp3',
    speedPending: false,
  };

  const merged = mergeSegmentSpeedAudioResult(current, staleResponse);

  assert.equal(merged.audioUrl, '/uploads/retimed.mp3');
  assert.equal(merged.startSec, 20);
  assert.equal(merged.audioStartSec, 20);
  assert.equal(merged.audioEndSec, 21);
  assert.equal(merged.trackRow, 2);
  assert.equal(merged.userShifted, true);
  assert.equal(merged.ttsStatus, 'warning');
  assert.equal(merged.audioOffset, 0.5);
});

test('speed response updates only its audio fields in the latest local episode snapshot', async () => {
  const projectStorage = await import(pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/projectStorage.js')
  ).href);
  const originalStorage = global.localStorage;
  const values = new Map();
  global.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
  const seriesId = 'speed-local-storage-test';
  const episodeId = 'episode-1';
  const originalAudioRef = '/uploads/original.mp3';
  global.localStorage.setItem(projectStorage.STORAGE_ACTIVE_EPISODE_ID_KEY, episodeId);
  global.localStorage.setItem(projectStorage.STORAGE_SERIES_LIST_KEY, JSON.stringify([{
    id: seriesId,
    episodes: [{
      id: episodeId,
      fullAudioUrl: '/uploads/master.mp3',
      scriptData: {
        updatedAt: 1,
        segments: [{
          id: 'clip-7',
          startSec: 20,
          endSec: 23,
          audioStartSec: 20,
          audioEndSec: 23,
          audioDurationSec: 3,
          trackRow: 2,
          userShifted: true,
          ttsStatus: 'warning',
          audioUrl: originalAudioRef,
          audioOffset: 1,
          speed: 2,
          audioFileSpeed: 1,
          khmer: 'សំឡេងសាកល្បង',
          voiceId: 'km-KH-PisethNeural',
        }],
      },
    }],
  }]));

  try {
    const saved = projectStorage.saveSegmentSpeedResultToLocalStorage({
      seriesId,
      episodeId,
      segmentId: 'clip-7',
      expectedSpeed: 2,
      expectedText: 'សំឡេងសាកល្បង',
      expectedAudioRef: originalAudioRef,
      expectedVoiceId: 'km-KH-PisethNeural',
      speedResult: {
        audioUrl: '/uploads/retimed.mp3',
        audioDurationSec: 1.5,
        finalAudioDuration: 1.5,
        speed: 2,
        audioFileSpeed: 2,
      },
    });
    assert.equal(saved, true);

    const series = JSON.parse(global.localStorage.getItem(projectStorage.STORAGE_SERIES_LIST_KEY));
    const segment = series[0].episodes[0].scriptData.segments[0];
    assert.equal(segment.audioUrl, '/uploads/retimed.mp3');
    assert.equal(segment.audioStartSec, 20);
    assert.equal(segment.audioEndSec, 21.5);
    assert.equal(segment.trackRow, 2);
    assert.equal(segment.userShifted, true);
    assert.equal(segment.ttsStatus, 'warning');
    assert.equal(segment.audioOffset, 0.5);

    assert.equal(projectStorage.saveSegmentSpeedResultToLocalStorage({
      seriesId,
      episodeId,
      segmentId: 'clip-7',
      expectedSpeed: 1,
      expectedText: 'សំឡេងសាកល្បង',
      expectedAudioRef: originalAudioRef,
      expectedVoiceId: 'km-KH-PisethNeural',
      speedResult: { audioUrl: '/uploads/stale.mp3' },
    }), false, 'a stale response must not overwrite a newer local audio source');
  } finally {
    global.localStorage = originalStorage;
  }
});

test('playback selects HTML audio when Web Audio is unavailable', async () => {
  const { getSegmentPlaybackEnginePlan } = await import(pathToFileURL(sourcePath).href);
  const segments = [{ id: 'voice', audioUrl: '/voice.mp3' }];

  const unavailablePlan = getSegmentPlaybackEnginePlan(segments, true, false);

  assert.equal(unavailablePlan.useWebAudio, false);
  assert.deepEqual(unavailablePlan.htmlAudioSegments, segments);
});

test('playback falls back to generated master narration when a segment file is marked missing', async () => {
  const { getEpisodeAudioPlaybackPlan } = await import(pathToFileURL(sourcePath).href);

  const plan = getEpisodeAudioPlaybackPlan({
    audioGenerated: true,
    fullAudioUrl: '/uploads/master-narration.mp3',
    segments: [
      { id: 109, audioUrl: '/uploads/109.mp3', ttsStatus: 'ready' },
      {
        id: 110,
        audioUrl: '/uploads/missing-110.mp3',
        audioFileMissing: true,
        audioOverrun: true,
        ttsStatus: 'warning',
      },
    ],
  });

  assert.equal(plan.mode, 'master', 'a known-missing segment must not make segment mode silently skip its audio');
  assert.equal(plan.audioUrl, '/uploads/master-narration.mp3');
  assert.deepEqual(plan.segmentAudioUrls, []);
});

test('Auto-Align preserves split source offsets and speed-aware playback beside warning and overrun clips', async () => {
  const {
    computeSegmentAudioSyncTarget,
    getSegmentPlaybackEnginePlan,
    getSegmentRelativePlaybackRate,
  } = await import(pathToFileURL(sourcePath).href);
  const initialSegments = [
    {
      id: 120,
      _uid: 'split-source',
      startSec: 277,
      endSec: 281,
      audioStartSec: 277,
      audioEndSec: 281,
      audioDurationSec: 4,
      finalAudioDuration: 4,
      rawAudioDur: 4,
      audioUrl: '/uploads/120.mp3',
      audioFileSpeed: 1,
      speed: 1.5,
      audioOverrun: true,
      ttsStatus: 'warning',
    },
    { id: 121, startSec: 281, endSec: 282, audioDurationSec: 1, ttsStatus: 'warning' },
    { id: 122, startSec: 281.5, endSec: 282.5, audioDurationSec: 1, audioUrl: '/uploads/122.mp3' },
  ];

  const split = splitSegment(
    { videoClips: [], segments: initialSegments },
    { segKey: 'split-source', splitTime: 279 }
  );
  assert.equal(split.applied, true);
  const aligned = autoAlign(split.state, { totalDuration: 300 });
  assert.equal(aligned.applied, true);

  const rightSlice = aligned.state.segments.find((segment) => segment.userTrimmed && segment.audioOffset > 0);
  assert.ok(rightSlice, 'right split slice should survive Auto-Align');
  assert.equal(rightSlice.audioOffset, 3, 'two timeline seconds at 1.5x consume three source-file seconds');
  assert.equal(rightSlice.ttsStatus, 'warning');
  assert.equal(rightSlice.audioOverrun, true);
  const warningNeighbor = aligned.state.segments.find((segment) => segment.id === 3);
  const followingClip = aligned.state.segments.find((segment) => segment.id === 4);
  assert.equal(warningNeighbor.audioEndSec, 282, 'warning clip keeps its full audio instead of being trimmed');
  assert.equal(warningNeighbor.audioTrimmed, false);
  assert.equal(followingClip.audioStartSec, 282.04, 'following clip ripples past the full warning-clip audio');
  assert.ok(warningNeighbor.audioEndSec <= followingClip.audioStartSec);
  assert.equal(warningNeighbor.ttsStatus, 'warning');

  const enginePlan = getSegmentPlaybackEnginePlan(aligned.state.segments, true, true);
  assert.ok(enginePlan.htmlAudioSegments.includes(rightSlice), 'pending speed must stay on pitch-preserving HTML audio');
  const speed = getSegmentRelativePlaybackRate(rightSlice.speed, rightSlice.audioFileSpeed);
  const target = computeSegmentAudioSyncTarget({
    seg: rightSlice,
    now: 279.5,
    audioDuration: 4,
    playbackRate: speed,
  });
  assert.equal(target.expectedOffset, 3.75);
  assert.equal(target.segAudioEndLimit, 6);

  rightSlice.speed = 1.25;
  const updatedSpeed = getSegmentRelativePlaybackRate(rightSlice.speed, rightSlice.audioFileSpeed);
  const updatedTarget = computeSegmentAudioSyncTarget({
    seg: rightSlice,
    now: 279.5,
    audioDuration: 4,
    playbackRate: updatedSpeed,
  });
  assert.equal(updatedTarget.expectedOffset, 3.625, 'speed edits should update source-time progression without resetting the split offset');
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
  assert.match(source, /if \(!rawUrl\) \{\s+const missingAudioItem = activeSegmentAudiosRef\.current\[segKey\]/);
  assert.match(source, /if \(audio\.error \|\| \(!audio\.seeking && \(stalledTooLong/);
  assert.match(source, /audio\.addEventListener\('stalled', onAudioStalled\)/);
  assert.match(source, /audio\.addEventListener\('waiting', onAudioStalled\)/);
  assert.match(source, /audio\.removeEventListener\('waiting', onAudioStalled\)/);
  assert.match(source, /if \(activeItem\.playbackSignature !== playbackSignature\)/);
  assert.match(source, /activeItem\.hasEnded = false/);
});

test('steady Web Audio playback across 138 clips and a gap avoids redundant gain writes and node teardown', async () => {
  const { WebAudioScheduler } = await import('../../frontend/src/utils/webAudioScheduler.js');
  const hookSource = fs.readFileSync(hookPath, 'utf8');
  let masterGainWrites = 0;
  let sourceStops = 0;
  const mockContext = {
    currentTime: 0,
    state: 'running',
    destination: {},
    createGain() {
      return {
        gain: {
          cancelScheduledValues() {},
          setValueAtTime() {
            if (this === masterGain.gain) masterGainWrites += 1;
          },
        },
        connect() {},
        disconnect() {},
      };
    },
    createBufferSource() {
      return {
        playbackRate: { value: 1, setValueAtTime(value) { this.value = value; } },
        connect() {},
        disconnect() {},
        start() {},
        stop() { sourceStops += 1; },
      };
    },
  };
  const scheduler = new WebAudioScheduler();
  const masterGain = mockContext.createGain();
  scheduler.ctx = mockContext;
  scheduler.masterGain = masterGain;
  scheduler.isSupported = () => true;

  const segments = Array.from({ length: 138 }, (_, index) => ({
    id: `clip-${index}`,
    audioStartSec: index === 0 ? 1 : index === 1 ? 3 : 100 + ((index - 2) * 2),
    finalAudioDuration: 1,
    audioUrl: `/uploads/audio/clip-${index}.mp3`,
  }));
  scheduler.lruCache.set(segments[0].audioUrl, { duration: 1 }, 0);
  scheduler.lruCache.set(segments[1].audioUrl, { duration: 1 }, 0);

  assert.match(
    hookSource,
    /scheduler\.preloadUpcoming\(enginePlan\.webAudioSegments,\s*now,\s*lookAheadSec,\s*\{\s*seriesId,\s*episodeId\s*\}\)/
  );

  scheduler.syncAtTimelineTime({ timelineNow: 0.9, segments, lookaheadSec: 2.2 });
  const secondClipSource = scheduler.scheduledNodes.get('clip-1')?.sourceNode;
  assert.ok(secondClipSource, 'the clip after the gap should be scheduled ahead of the playhead');

  for (let tick = 1; tick <= 90; tick += 1) {
    const elapsed = tick * 0.032;
    mockContext.currentTime = elapsed;
    scheduler.syncAtTimelineTime({
      timelineNow: 0.9 + elapsed,
      segments,
      lookaheadSec: 2.2,
    });
  }

  assert.equal(masterGainWrites, 1, 'unchanged master volume should not enqueue gain automation each sync tick');
  assert.equal(sourceStops, 1, 'only the first clip should stop once at its end');
  assert.equal(scheduler.scheduledNodes.get('clip-1')?.sourceNode, secondClipSource);
  assert.equal(scheduler.scheduledNodes.size, 1, 'the second clip should remain scheduled through the gap and playback');
  scheduler.destroy();
});

test('Web Audio playback advances past a warning segment without audio and across overlapping clips', async () => {
  const { WebAudioScheduler } = await import('../../frontend/src/utils/webAudioScheduler.js');
  let sourceStarts = 0;
  let sourceStops = 0;
  const mockContext = {
    currentTime: 0,
    state: 'running',
    destination: {},
    createGain() {
      return {
        gain: {
          cancelScheduledValues() {},
          setValueAtTime() {},
          setValueCurveAtTime() {},
        },
        connect() {},
        disconnect() {},
      };
    },
    createBufferSource() {
      return {
        playbackRate: { value: 1, setValueAtTime(value) { this.value = value; } },
        connect() {},
        disconnect() {},
        start() { sourceStarts += 1; },
        stop() { sourceStops += 1; },
      };
    },
  };
  const scheduler = new WebAudioScheduler();
  scheduler.ctx = mockContext;
  scheduler.masterGain = mockContext.createGain();
  scheduler.isSupported = () => true;
  const segments = [
    { id: 'warning-clip', ttsStatus: 'warning', audioStartSec: 0.9, finalAudioDuration: 1 },
    { id: 'clip-a', audioStartSec: 1, finalAudioDuration: 1.2, audioUrl: '/uploads/audio/a.mp3' },
    { id: 'clip-b', audioStartSec: 2.1, finalAudioDuration: 1, audioUrl: '/uploads/audio/b.mp3' },
  ];
  scheduler.lruCache.set(segments[1].audioUrl, { duration: 1.2 }, 0);
  scheduler.lruCache.set(segments[2].audioUrl, { duration: 1 }, 0);

  scheduler.syncAtTimelineTime({ timelineNow: 0.8, segments, lookaheadSec: 2.2 });
  assert.equal(scheduler.scheduledNodes.has('warning-clip'), false);
  assert.ok(scheduler.scheduledNodes.has('clip-a'));
  assert.ok(scheduler.scheduledNodes.has('clip-b'));

  let previousTimelineTime = 0.8;
  let clipBSource = scheduler.scheduledNodes.get('clip-b').sourceNode;
  for (let tick = 1; tick <= 70; tick += 1) {
    const elapsed = tick * 0.032;
    mockContext.currentTime = elapsed;
    const timelineNow = 0.8 + elapsed;
    assert.ok(timelineNow > previousTimelineTime, 'timeline time must continue advancing');
    previousTimelineTime = timelineNow;
    scheduler.syncAtTimelineTime({ timelineNow, segments, lookaheadSec: 2.2 });
  }

  assert.equal(sourceStarts, 2, 'only playable clips should create sources');
  assert.equal(sourceStops, 1, 'the first overlapping clip should stop once at its end');
  assert.equal(scheduler.scheduledNodes.get('clip-b')?.sourceNode, clipBSource);
  scheduler.destroy();
});

test('active Web Audio clip reanchors once when speed, trim, offset, and duration change', async () => {
  const { WebAudioScheduler } = await import('../../frontend/src/utils/webAudioScheduler.js');
  let sourceStarts = 0;
  let sourceStops = 0;
  const mockContext = {
    currentTime: 0,
    state: 'running',
    destination: {},
    createGain() {
      return {
        gain: {
          cancelScheduledValues() {},
          setValueAtTime() {},
          setValueCurveAtTime() {},
        },
        connect() {},
        disconnect() {},
      };
    },
    createBufferSource() {
      return {
        playbackRate: { value: 1, setValueAtTime(value) { this.value = value; } },
        connect() {},
        disconnect() {},
        start(when, offset, duration) {
          sourceStarts += 1;
          this.started = { when, offset, duration };
        },
        stop() { sourceStops += 1; },
      };
    },
  };
  const scheduler = new WebAudioScheduler();
  scheduler.ctx = mockContext;
  scheduler.masterGain = mockContext.createGain();
  scheduler.isSupported = () => true;
  const segment = {
    id: 'edited-clip',
    audioStartSec: 9,
    finalAudioDuration: 2,
    audioUrl: '/uploads/audio/edited-clip.mp3',
    speed: 1,
    audioFileSpeed: 1,
  };
  scheduler.lruCache.set(segment.audioUrl, { duration: 2 }, 0);

  scheduler.syncAtTimelineTime({ timelineNow: 9.5, segments: [segment] });
  const originalSource = scheduler.scheduledNodes.get('edited-clip')?.sourceNode;
  assert.ok(originalSource);
  assert.equal(originalSource.started.offset, 0.5);

  segment.userTrimmed = true;
  segment.audioTrimmed = true;
  segment.audioOffset = 0.15;
  segment.audioEndSec = 10.4;
  segment.finalAudioDuration = 1.4;
  segment.speed = 1.25;
  segment.audioFileSpeed = 1.25;
  mockContext.currentTime = 0.1;
  scheduler.syncAtTimelineTime({ timelineNow: 9.6, segments: [segment] });

  const editedSource = scheduler.scheduledNodes.get('edited-clip')?.sourceNode;
  assert.ok(editedSource);
  assert.notEqual(editedSource, originalSource, 'changed timing metadata should replace the stale source');
  assert.ok(Math.abs(editedSource.started.offset - 0.75) < 1e-9, 'the replacement should align to the edited offset and current playhead');
  assert.ok(Math.abs(editedSource.started.duration - 0.8) < 1e-9, 'the replacement should honor the shortened segment window');
  assert.equal(sourceStarts, 2);
  assert.equal(sourceStops, 1);

  for (let tick = 1; tick <= 20; tick += 1) {
    const elapsed = 0.1 + (tick * 0.032);
    mockContext.currentTime = elapsed;
    scheduler.syncAtTimelineTime({ timelineNow: 9.6 + (tick * 0.032), segments: [segment] });
  }
  assert.equal(scheduler.scheduledNodes.get('edited-clip')?.sourceNode, editedSource);
  assert.equal(sourceStarts, 2, 'steady playback after the edit should not recreate the source each tick');
  scheduler.destroy();
});
