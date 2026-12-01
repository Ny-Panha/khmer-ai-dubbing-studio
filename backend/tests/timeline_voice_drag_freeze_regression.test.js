const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('Voice Clip Drag Freeze Regression Suite', () => {
  const rootDir = path.resolve(__dirname, '../..');

  const proxyHookPath = path.resolve(rootDir, 'frontend/src/hooks/useProxyPreview.js');
  const playerPreviewPath = path.resolve(rootDir, 'frontend/src/components/player/VideoPlayerPreview.jsx');
  const timelineEditorPath = path.resolve(rootDir, 'frontend/src/components/timeline/TimelineEditor.jsx');
  const videoPlaybackPath = path.resolve(rootDir, 'frontend/src/hooks/useVideoPlayback.js');

  assert.ok(fs.existsSync(proxyHookPath), 'useProxyPreview.js must exist');
  assert.ok(fs.existsSync(playerPreviewPath), 'VideoPlayerPreview.jsx must exist');
  assert.ok(fs.existsSync(timelineEditorPath), 'TimelineEditor.jsx must exist');
  assert.ok(fs.existsSync(videoPlaybackPath), 'useVideoPlayback.js must exist');

  const playerAudioSyncPath = path.resolve(rootDir, 'frontend/src/components/player/usePlayerAudioSync.js');
  const proxyCode = fs.readFileSync(proxyHookPath, 'utf8').replace(/\r\n/g, '\n');
  const playerCode = (
    fs.readFileSync(playerPreviewPath, 'utf8') +
    '\n' +
    fs.readFileSync(playerAudioSyncPath, 'utf8')
  ).replace(/\r\n/g, '\n');
  const editorCode = fs.readFileSync(timelineEditorPath, 'utf8').replace(/\r\n/g, '\n');
  const playbackCode = fs.readFileSync(videoPlaybackPath, 'utf8').replace(/\r\n/g, '\n');

  // 1. Pin the complete active preview snapshot, not just a stale URL.
  const selectStart = proxyCode.indexOf('export function selectProxyPlaybackSnapshot(');
  const selectEnd = proxyCode.indexOf('export function useProxyPreview(', selectStart);
  assert.ok(selectStart >= 0 && selectEnd > selectStart);
  const select = new Function(proxyCode.slice(selectStart, selectEnd).replace('export function', 'function') + '\nreturn selectProxyPlaybackSnapshot;')();
  const raw = { sourceKey: 'ep1', base: '/ep1', value: { state: 'queued' }, media: null };
  const fresh = { ...raw, value: { state: 'fresh' }, media: { outputVideoUrl: '/new.mp4', isProxyPreview: true } };
  assert.equal(select(raw, fresh, true), raw, 'Keep live source and mapping while playing');
  assert.equal(select(raw, fresh, false), fresh, 'Adopt the proxy only at pause');
  assert.equal(select(fresh, raw, true), fresh, 'Keep active proxy and baked audio status together');
  assert.equal(select(fresh, { ...raw, sourceKey: 'ep2' }, true).sourceKey, 'ep2', 'Never carry proxy across episodes');

  // 2. VideoPlayerPreview: wasPlaying preservation across source switch
  assert.ok(
    playerCode.includes('const wasPlaying = Boolean(isPlayingRef.current || (videoRef?.current && !videoRef.current.paused))'),
    'VideoPlayerPreview must capture wasPlaying state before source switch'
  );
  assert.ok(
    playerCode.includes('shouldResumePlay && v && v.paused'),
    'VideoPlayerPreview must resume playback via v.play() if video was playing prior to src switch'
  );

  // 3. VideoPlayerPreview: timeupdate trap prevention
  assert.ok(
    playerCode.includes('isStale = (performance.now() - (pending.setAt || 0)) > 600'),
    'VideoPlayerPreview must have staleness escape so pendingSrcSwitchSeekRef never traps timeupdate indefinitely'
  );

  // 4. TimelineEditor: Video decoder seek-storm prevention during drag scrub
  assert.ok(
    editorCode.includes('if (videoRef?.current?.seeking)'),
    'TimelineEditor scheduleVoiceDragScrub must skip seek if video decoder is already seeking'
  );

  // 5. TimelineEditor: wasPlayingOnDrop playhead preservation
  assert.ok(
    editorCode.includes('const wasPlayingOnDrop = Boolean(isPlayingRef.current || (videoRef?.current && !videoRef.current.paused))'),
    'TimelineEditor handleMouseUp must record wasPlayingOnDrop before onUpdateSegments'
  );
  assert.ok(
    editorCode.includes('if (!wasPlayingOnDrop && onSeek && typeof droppedStart === \'number\')'),
    'TimelineEditor handleMouseUp must NOT seek playhead to droppedStart if video was playing'
  );

  // 6. useVideoPlayback: ReadyState 0 seek guard
  assert.ok(
    playbackCode.includes('if (videoRef.current.readyState === 0)'),
    'useVideoPlayback handleSeek must guard against seeking uninitialized video element'
  );

  // 7. TimelineEditor: Direct RAF coalesced GPU pointer translation
  assert.ok(
    editorCode.includes('mouseRafRef.current = requestAnimationFrame('),
    'TimelineEditor must coalesce pointer moves via mouseRafRef'
  );
  assert.ok(
    editorCode.includes('draggedElementRef.current.style.transform = `translate3d(${dx}px, ${dy}px, 0)`'),
    'TimelineEditor must use direct GPU translate3d on dragged DOM element'
  );

  // 8. TimelineEditor: Layout-thrashing prevention via cached lane bounds
  assert.ok(
    editorCode.includes('cachedVoiceLaneBoundsRef.current = measureVoiceLaneBounds(segRow)'),
    'TimelineEditor must cache voice lane bounds on mousedown to prevent layout thrashing on mousemove'
  );

  // 9. TimelineEditor.css: Dragged blocks must have transitions disabled and will-change: transform
  const cssPath = path.resolve(rootDir, 'frontend/src/components/timeline/TimelineEditor.css');
  assert.ok(fs.existsSync(cssPath), 'TimelineEditor.css must exist');
  const cssCode = fs.readFileSync(cssPath, 'utf8');
  assert.ok(
    cssCode.includes('.voice-segment-block.is-dragging'),
    'TimelineEditor.css must style .voice-segment-block.is-dragging'
  );
  assert.ok(
    cssCode.includes('will-change: transform;'),
    'TimelineEditor.css must set will-change: transform on dragging blocks'
  );

  // 10. useVideoPlayback: skipStateCommit option to avoid top-level React re-renders during active drag
  assert.ok(
    playbackCode.includes('const { skipStateCommit = false } = options || {}'),
    'useVideoPlayback handleSeek must support skipStateCommit option'
  );
  assert.ok(
    playbackCode.includes('if (!skipStateCommit) {\n      setCurrentTime(clampedTime);\n    }'),
    'useVideoPlayback handleSeek must bypass setCurrentTime when skipStateCommit is true'
  );

  // 11. TimelineEditor: Non-blocking drag scrub without recursive RAF polling loop
  assert.ok(
    editorCode.includes('onSeekRef.current?.(pending.time, { skipStateCommit: true })'),
    'TimelineEditor scheduleVoiceDragScrub must forward skipStateCommit: true to onSeek without polling RAF'
  );

  // 12. useVideoPlayback: Stale seek timeout recovery after 1200ms
  assert.ok(
    playbackCode.includes('performance.now() - pendingSeekStartedMsRef.current > 1200'),
    'useVideoPlayback must include 1200ms stale seek recovery to prevent permanent decoder seek lock'
  );

  // 13. VideoPlayerPreview: Paused seek guard to eliminate unnecessary audio seeks during drag
  assert.ok(
    playerCode.includes('if (!a || renderedVideo || !audioGenerated || !fullAudioUrl || hasSegmentAudios || v.paused) return;'),
    'VideoPlayerPreview handleSeeked must skip audio seeking while video is paused'
  );
});
