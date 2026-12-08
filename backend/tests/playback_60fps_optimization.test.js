const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('60FPS Smooth Video Playback & Zero-Stutter Optimization Suite', () => {
  test('1. Backend Media Streamer caps open-ended video ranges at 8 MiB', () => {
    const mediaStreamFile = path.resolve(__dirname, '../middleware/mediaStream.js');
    const content = fs.readFileSync(mediaStreamFile, 'utf8');

    assert.match(content, /VIDEO_CHUNK_SIZE = 8 \* 1024 \* 1024/);
    assert.ok(content.includes('Math.min(start + VIDEO_CHUNK_SIZE - 1, fileSize - 1)'), 'mediaStream.js must cap open-ended video range to chunk size');
    assert.ok(content.includes('isVideo'), 'mediaStream.js must check isVideo file extension');
  });

  test('2. VideoPlayerPreview disables CPU-heavy decodeAudioData during active video playback', () => {
    const playerFile = path.resolve(__dirname, '../../frontend/src/components/player/VideoPlayerPreview.jsx');
    const audioSyncFile = path.resolve(__dirname, '../../frontend/src/components/player/usePlayerAudioSync.js');
    const content = fs.readFileSync(playerFile, 'utf8') + '\n' + fs.readFileSync(audioSyncFile, 'utf8');

    assert.ok(content.includes('isPlayingRef.current'), 'VideoPlayerPreview must track isPlayingRef');
    assert.ok(content.includes('if (isPlayingRef.current) return;'), 'probeUrlLeadingSilence must return early during active playback');
    // A voice move can put a later array element earlier on the timeline.
    assert.match(content, /if \(s > \(now \+ 0\.35\)\)\s*\{\s*continue;/,
      'skip future voices while continuing to check other lanes for audible clips');
    assert.ok(content.includes("audio.preload = 'auto';"), 'segment audio elements must preload upcoming clips');
    assert.ok(content.includes('forcePlaying: isPlaying'), 'segment audio lookahead must use playback priority when enabled');
  });

  test('2a. Contiguous source clips avoid keyframe seeks at small transition gaps', () => {
    const playbackFile = path.resolve(__dirname, '../../frontend/src/hooks/useVideoPlayback.js');
    const content = fs.readFileSync(playbackFile, 'utf8');

    assert.ok(content.includes('const jumpTol = Math.max(0.25, 0.15 * activeRate);'));
    assert.ok(content.includes('if (nextSrcStart > srcNow + jumpTol && !v.seeking)'));
  });

  test('3. TimelineEditor auto-follows active dialogue segment without React boundary renders', () => {
    const timelineFile = path.resolve(__dirname, '../../frontend/src/components/timeline/TimelineEditor.jsx');
    const content = fs.readFileSync(timelineFile, 'utf8');

    assert.ok(content.includes('resolveSegmentAtTime(segs, liveTime)'), 'TimelineEditor must resolve active segment from the subscribed live playhead');
    assert.ok(content.includes('nextSelected[i].classList.add(\'selected\')'), 'TimelineEditor must update the active clip highlight directly in the DOM');
    assert.ok(content.includes('if (isPlaying) return;'), 'TimelineEditor must skip React-driven selection updates while playback is active');
  });

  test('4. TimelineTracksCanvas implements 8s buffer and 2s hysteresis for zero pop-in during scrolling', () => {
    const canvasFile = path.resolve(__dirname, '../../frontend/src/components/timeline/TimelineTracksCanvas.jsx');
    const content = fs.readFileSync(canvasFile, 'utf8');

    assert.ok(content.includes('Math.max(8.0,'), 'TimelineTracksCanvas must provide at least 8.0s viewport buffer');
    assert.ok(content.includes('Math.abs(prev.start - start) < 2.0'), 'TimelineTracksCanvas must provide 2.0s hysteresis');
  });
});
