const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const readFrontend = (rel) => fs.readFileSync(path.resolve(__dirname, '../../frontend/src', rel), 'utf8');

describe('Phase 1: Zero-React Playback & Memoized Virtualized Timeline', () => {
  test('1. useVideoPlayback keeps active playback ticks ref-only (zero 5Hz setCurrentTime in App)', () => {
    const src = readFrontend('hooks/useVideoPlayback.js');
    assert.ok(
      src.includes('if (v.paused) {\r\n        setCurrentTime(tlTime);') ||
        src.includes('if (v.paused) {\n        setCurrentTime(tlTime);'),
      'handleTimeUpdate must only commit setCurrentTime when paused'
    );
    assert.ok(
      src.includes('if (!isPlaying && Number.isFinite(currentTime)) {\r\n    currentTimeRef.current = currentTime;') ||
        src.includes('if (!isPlaying && Number.isFinite(currentTime)) {\n    currentTimeRef.current = currentTime;'),
      'currentTimeRef must not be overwritten by stale currentTime state during active playback'
    );
    assert.ok(
      src.includes('const curTimeVal = Number.isFinite(currentTimeRef.current) ? currentTimeRef.current : 0;'),
      'handlePlayPause must read currentTimeRef.current instead of closing over reactive currentTime'
    );
  });

  test('2. usePlayerAudioSync & VideoPlayerPreview sync ducking and overlays via subscribePlayhead', () => {
    const audioSyncSrc = readFrontend('components/player/usePlayerAudioSync.js');
    const previewSrc = readFrontend('components/player/VideoPlayerPreview.jsx');
    const controlsSrc = readFrontend('components/player/PlayerControls.jsx');

    assert.ok(audioSyncSrc.includes('subscribePlayhead'), 'usePlayerAudioSync must subscribe to playhead ticks');
    assert.ok(audioSyncSrc.includes('syncLiveDuckingAtTime'), 'usePlayerAudioSync must run ducking check from playhead callback');
    assert.ok(previewSrc.includes('setPlaybackDisplayTime(liveTime)'), 'VideoPlayerPreview must update overlay display time only on boundary changes');
    assert.ok(controlsSrc.includes('React.memo(function PlayerBottomBar'), 'PlayerBottomBar must be wrapped in React.memo');
  });

  test('3. TimelineEditor updates playhead pill DOM directly at 60fps and defers scrub state commit until mouseup', () => {
    const editorSrc = readFrontend('components/timeline/TimelineEditor.jsx');
    assert.ok(
      editorSrc.includes('if (playheadTimeTextRef.current) {'),
      'TimelineEditor RAF loop must update playheadTimeTextRef.current.textContent directly'
    );
    assert.ok(
      editorSrc.includes('{ skipStateCommit: true }'),
      'TimelineEditor scrub must skip React state commits until pointer release'
    );
  });

  test('4. TimelineTracksCanvas memoizes individual clip items and pre-indexes video/voice/subtitle lanes', () => {
    const canvasSrc = readFrontend('components/timeline/TimelineTracksCanvas.jsx');
    assert.ok(canvasSrc.includes('const MemoVoiceSegmentItem = React.memo('), 'Voice clips must be wrapped in React.memo');
    assert.ok(canvasSrc.includes('const MemoSubtitleSegmentItem = React.memo('), 'Subtitle clips must be wrapped in React.memo');
    assert.ok(canvasSrc.includes('const MemoVideoClipItem = React.memo('), 'Video clips must be wrapped in React.memo');
    assert.ok(canvasSrc.includes('subLaneIndices'), 'Subtitle lanes must be pre-indexed via useMemo');
    assert.ok(canvasSrc.includes('videoLaneIndices'), 'Video lanes must be pre-indexed via useMemo');
  });
});
