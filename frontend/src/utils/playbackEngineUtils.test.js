import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classifyVideoStall,
  computeForwardRecoveryTarget,
  isRealEpisodeEnd,
  resolveMonotonicPlayhead,
  getStudioPlaybackDebug,
  resetStudioPlaybackDebug,
  updateStudioPlaybackDebug,
  recordMonotonicViolation,
  recordStallRecovery,
  recordSrcSwitch,
} from './playbackEngineUtils.js';
import { NextEpisodeVideoPreloader } from './videoPreloadUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const frontendSrcDir = path.resolve(__dirname, '..');

describe('playbackEngineUtils — video stall, forward recovery, monotonic playhead & diagnostics', () => {
  it('classifyVideoStall detects decoded-frame freeze while clock advances and caps recovery to 1 attempt', () => {
    // Healthy progressing playback
    const healthy = classifyVideoStall({
      isPlaying: true,
      paused: false,
      ended: false,
      seeking: false,
      readyState: 4,
      currentTime: 25.0,
      lastHealthyTime: 24.8,
      stuckElapsedMs: 0,
      decodedFrames: 600,
      lastDecodedFrames: 595,
      lastFrameProgressMs: 10000,
      timeAtLastDecodedFrame: 24.8,
      nowMs: 10250,
      attempts: 0,
    });
    assert.deepEqual(healthy, { shouldRecover: false, reason: null, isStalled: false });

    // Video frame frozen for 2.2s while video.currentTime keeps advancing (+1.5s)
    const frozen = classifyVideoStall({
      isPlaying: true,
      paused: false,
      ended: false,
      seeking: false,
      readyState: 4,
      currentTime: 30.5,
      lastHealthyTime: 30.4,
      stuckElapsedMs: 0,
      decodedFrames: 720,
      lastDecodedFrames: 720,
      lastFrameProgressMs: 10000,
      timeAtLastDecodedFrame: 29.0,
      nowMs: 12200,
      attempts: 0,
    });
    assert.deepEqual(frozen, { shouldRecover: true, reason: 'frame-freeze', isStalled: true });

    // Second check in same stall episode is bounded (no recovery loop)
    const frozenBounded = classifyVideoStall({
      isPlaying: true,
      paused: false,
      ended: false,
      seeking: false,
      readyState: 4,
      currentTime: 32.0,
      lastHealthyTime: 31.9,
      stuckElapsedMs: 0,
      decodedFrames: 720,
      lastDecodedFrames: 720,
      lastFrameProgressMs: 10000,
      timeAtLastDecodedFrame: 29.0,
      nowMs: 14000,
      attempts: 1,
    });
    assert.deepEqual(frozenBounded, { shouldRecover: false, reason: 'frame-freeze', isStalled: true });
  });

  it('classifyVideoStall allows short buffering without seeking, holds playhead at >= 1200ms, recovers at >= 3500ms', () => {
    const briefBuffer = classifyVideoStall({
      isPlaying: true,
      paused: false,
      ended: false,
      seeking: false,
      readyState: 2,
      currentTime: 18.0,
      lastHealthyTime: 18.0,
      stuckElapsedMs: 800,
      lastStallEventReason: 'waiting',
      attempts: 0,
    });
    assert.deepEqual(briefBuffer, { shouldRecover: false, reason: null, isStalled: false });

    const holdingBuffer = classifyVideoStall({
      isPlaying: true,
      paused: false,
      ended: false,
      seeking: false,
      readyState: 2,
      currentTime: 18.0,
      lastHealthyTime: 18.0,
      stuckElapsedMs: 1800,
      lastStallEventReason: 'waiting',
      attempts: 0,
    });
    assert.deepEqual(holdingBuffer, { shouldRecover: false, reason: 'waiting', isStalled: true });

    const sustainedStall = classifyVideoStall({
      isPlaying: true,
      paused: false,
      ended: false,
      seeking: false,
      readyState: 2,
      currentTime: 18.0,
      lastHealthyTime: 18.0,
      stuckElapsedMs: 3600,
      lastStallEventReason: 'stalled',
      attempts: 0,
    });
    assert.deepEqual(sustainedStall, { shouldRecover: true, reason: 'stalled', isStalled: true });

    // Never recovers when paused
    const paused = classifyVideoStall({
      isPlaying: true,
      paused: true,
      ended: false,
      seeking: false,
      readyState: 1,
      currentTime: 18.0,
      lastHealthyTime: 18.0,
      stuckElapsedMs: 10000,
      attempts: 0,
    });
    assert.deepEqual(paused, { shouldRecover: false, reason: null, isStalled: false });
  });

  it('computeForwardRecoveryTarget never seeks backward and returns null near end', () => {
    const t1 = computeForwardRecoveryTarget({
      currentTime: 22.0,
      playheadTime: 24.5,
      lastHealthyTime: 21.0,
      duration: 60.0,
      nudgeSec: 0.05,
    });
    assert.equal(t1, 24.55);
    assert.ok(t1 >= 24.5 && t1 >= 22.0, 'Must never seek backward');

    // Near end of episode -> returns null rather than overshooting
    const nearEnd = computeForwardRecoveryTarget({
      currentTime: 59.9,
      playheadTime: 59.9,
      lastHealthyTime: 59.8,
      duration: 60.0,
      nudgeSec: 0.05,
    });
    assert.equal(nearEnd, null);

    // Clamps cleanly to duration - 0.05
    const clamped = computeForwardRecoveryTarget({
      currentTime: 59.8,
      playheadTime: 59.8,
      lastHealthyTime: 59.8,
      duration: 60.0,
      nudgeSec: 0.5,
    });
    assert.equal(clamped, 59.95);
  });

  it('isRealEpisodeEnd rejects premature ended events and accepts real episode endings', () => {
    assert.equal(isRealEpisodeEnd({ currentTime: 24.0, duration: 60.0, timelineTime: 24.0, timelineDuration: 60.0 }), false);
    assert.equal(isRealEpisodeEnd({ currentTime: 58.6, duration: 60.0, timelineTime: 58.6, timelineDuration: 60.0 }), true);
    assert.equal(isRealEpisodeEnd({ currentTime: 60.0, duration: 60.0 }), true);
    assert.equal(isRealEpisodeEnd({ currentTime: 1.2, duration: 1.5 }), true);
  });

  it('resolveMonotonicPlayhead blocks unexpected backward jumps during Play but unlocks on seekEpoch change (replay-from-0 & backward seek)', () => {
    // Unexpected backward jump during continuous playback (same seekEpoch) -> clamped + violation flagged
    const jitter = resolveMonotonicPlayhead({
      mappedTime: 22.1,
      lastMappedTime: 43.2,
      seekEpoch: 3,
      lastSeenSeekEpoch: 3,
    });
    assert.equal(jitter.nextTime, 43.2);
    assert.equal(jitter.monotonicViolation, true);
    assert.equal(jitter.didResetClamp, false);
    assert.ok(jitter.deltaSec < -20);

    // Explicit backward seek during Play (seekEpoch incremented 3 -> 4) -> clamp resets to 10.0
    const backSeek = resolveMonotonicPlayhead({
      mappedTime: 10.0,
      lastMappedTime: 43.2,
      seekEpoch: 4,
      lastSeenSeekEpoch: 3,
    });
    assert.equal(backSeek.nextTime, 10.0);
    assert.equal(backSeek.monotonicViolation, false);
    assert.equal(backSeek.didResetClamp, true);

    // Replay from end (60.0 -> 0.0 with seekEpoch incremented 4 -> 5) -> clamp resets to 0.0
    const replay = resolveMonotonicPlayhead({
      mappedTime: 0.0,
      lastMappedTime: 60.0,
      seekEpoch: 5,
      lastSeenSeekEpoch: 4,
    });
    assert.equal(replay.nextTime, 0.0);
    assert.equal(replay.monotonicViolation, false);
    assert.equal(replay.didResetClamp, true);
  });

  it('playback diagnostics helper records monotonic violations, stall recoveries, and src switches with bounded buffers', () => {
    resetStudioPlaybackDebug();
    updateStudioPlaybackDebug({ isPlaying: true, playheadTime: 12.5, seekEpoch: 2 });
    recordMonotonicViolation({ prevTime: 43, nextTime: 22, deltaSec: -21, source: 'test' });
    recordStallRecovery({ reason: 'frame-freeze', fromTime: 48, targetTime: 48.05 });
    recordSrcSwitch({ prevSrc: '/a.mp4', nextSrc: '/b.mp4', timelineTime: 12.5, wasPlaying: true });

    const dbg = getStudioPlaybackDebug();
    assert.equal(dbg.isPlaying, true);
    assert.equal(dbg.playheadTime, 12.5);
    assert.equal(dbg.seekEpoch, 2);
    assert.equal(dbg.monotonicViolationCount, 1);
    assert.equal(dbg.stallRecoveryCount, 1);
    assert.equal(dbg.srcSwitchCount, 1);

    for (let i = 0; i < 60; i++) {
      recordStallRecovery({ reason: 'test', idx: i });
    }
    assert.equal(dbg.stallRecoveryCount, 61);
    assert.equal(dbg.stallRecoveries.length, 50);
  });

  it('NextEpisodeVideoPreloader does not spawn infinite detached probe retries after a failed poster capture', async () => {
    let fetchCalls = 0;
    let videoCreateCalls = 0;
    const preloader = new NextEpisodeVideoPreloader({
      probeTimeoutMs: 50,
      fetchFn: async () => {
        fetchCalls += 1;
        return { ok: true, body: { cancel: async () => {} } };
      },
      createVideoElFn: () => {
        videoCreateCalls += 1;
        const listeners = new Map();
        return {
          muted: false,
          playsInline: false,
          preload: 'metadata',
          crossOrigin: '',
          addEventListener(evt, fn) { listeners.set(evt, fn); },
          removeEventListener(evt) { listeners.delete(evt); },
          setAttribute() {},
          removeAttribute() {},
          pause() {},
          load() {
            // Simulate immediate decode failure
            const onErr = listeners.get('error');
            if (onErr) onErr();
          },
        };
      },
      captureFrameFn: () => null,
    });

    await preloader.warm('/uploads/ep_next.mp4', { capturePoster: true });
    assert.equal(fetchCalls, 1);
    assert.equal(videoCreateCalls, 1);

    // Calling warm again with capturePoster: true must short-circuit instead of retrying endlessly
    await preloader.warm('/uploads/ep_next.mp4', { capturePoster: true });
    assert.equal(fetchCalls, 1, 'Must not re-fetch already warmed URL after poster capture failed');
    assert.equal(videoCreateCalls, 1, 'Must not re-spawn detached video probe after poster capture failed');
    preloader.destroy();
  });

  it('static regression contracts: no loop attr, layout-effect src swap sync, seekEpoch/stall wiring, and guarded clip seeks', () => {
    const playerCode = fs.readFileSync(path.join(frontendSrcDir, 'components/player/VideoPlayerPreview.jsx'), 'utf8');
    const playbackCode = fs.readFileSync(path.join(frontendSrcDir, 'hooks/useVideoPlayback.js'), 'utf8');
    const engineCode = fs.readFileSync(path.join(frontendSrcDir, 'hooks/usePlaybackEngine.js'), 'utf8');
    const proxyCode = fs.readFileSync(path.join(frontendSrcDir, 'hooks/useSourceProxy.js'), 'utf8');
    const timelineCode = fs.readFileSync(path.join(frontendSrcDir, 'components/timeline/TimelineEditor.jsx'), 'utf8');
    const canvasCode = fs.readFileSync(path.join(frontendSrcDir, 'components/timeline/TimelineTracksCanvas.jsx'), 'utf8');

    // 1. No loop attribute on preview <video>
    assert.ok(!/<video[\s\S]{0,600}\bloop\b/.test(playerCode), 'Preview <video> must never have loop attribute');
    // 2. VideoPlayerPreview passes seekEpochRef & isVideoStalledRef into usePlayerAudioSync
    assert.ok(playerCode.includes('seekEpochRef,') && playerCode.includes('isVideoStalledRef,'));
    // 3. VideoPlayerPreview passes capturePoster: !isPlayingNow to NextEpisodeVideoPreloader
    assert.ok(playerCode.includes('capturePoster: !isPlayingNow'));
    // 4. VideoPlayerPreview handles onWaiting / onStalled / onError on <video>
    assert.ok(playerCode.includes('onWaiting={handleVideoStallOrWaiting}') && playerCode.includes('onStalled={handleVideoStallOrWaiting}'));
    // 5. useVideoPlayback uses classifyVideoStall, computeForwardRecoveryTarget, isRealEpisodeEnd, and logs [VideoStallRecovery]
    assert.ok(playbackCode.includes('classifyVideoStall('));
    assert.ok(playbackCode.includes('computeForwardRecoveryTarget('));
    assert.ok(playbackCode.includes('isRealEpisodeEnd('));
    assert.ok(playbackCode.includes("console.warn('[VideoStallRecovery]'"));
    // 6. usePlaybackEngine watches seekEpochRef and holds on isVideoStalledRef
    assert.ok(engineCode.includes('lastSeenSeekEpochRef') && engineCode.includes('!isVideoStalledRef?.current'));
    // 7. useSourceProxy defers mid-play resolves until timeline-playback-paused
    assert.ok(proxyCode.includes('isPlayingOnResolve') && proxyCode.includes("'timeline-playback-paused'"));
    // 8. TimelineEditor & TimelineTracksCanvas guard clip click seeks during Play
    assert.ok(timelineCode.includes("mode === 'move' && onSeek && !isPlaying && typeof clip.start === 'number'"));
    assert.ok(canvasCode.includes('if (!h.isPlaying && h.onSeek)'));
  });
});
