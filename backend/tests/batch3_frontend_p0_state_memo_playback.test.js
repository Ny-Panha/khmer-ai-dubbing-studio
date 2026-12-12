const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT_DIR = path.resolve(__dirname, '../..');

test('P0-FE-5: resolveSequentialStepContinuation enforces backend-down circuit breaker for translate', async () => {
  const adapterUrl = pathToFileURL(
    path.join(ROOT_DIR, 'frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js')
  ).href;
  const { resolveSequentialStepContinuation, createStepResult, STEP_STATUS } = await import(adapterUrl);

  const failedRes = createStepResult({ status: STEP_STATUS.FAILED, error: 'ECONNREFUSED' });
  assert.equal(
    resolveSequentialStepContinuation('translate', failedRes, false, {
      continueTransientFailure: true,
      consecutiveBackendDown: 2,
    }),
    'continue_failed'
  );
  assert.equal(
    resolveSequentialStepContinuation('translate', failedRes, false, {
      continueTransientFailure: true,
      consecutiveBackendDown: 3,
    }),
    'halt_failed',
    'translate batch must halt after 3 consecutive backend-down failures'
  );

  const ctxSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx'),
    'utf8'
  );
  assert.match(ctxSrc, /isBatchRun:\s*Boolean\(execCtx\?\.isBatchRun\)/);
  assert.match(ctxSrc, /isBatchRun:\s*Boolean\(jobMeta\?\.isBatchRun\)/);
  assert.doesNotMatch(ctxSrc, /queue\.forEach\(\(ep\)\s*=>\s*markEpisodeInactiveForSeries/);
});

test('P0-FE-6: TimelineToolbar, TimelineTracksCanvas, and MemoMediaLibrary compare selection/drag/status props', () => {
  const toolbarSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'frontend/src/components/timeline/TimelineToolbar.jsx'),
    'utf8'
  );
  const memoSection = toolbarSrc.slice(toolbarSrc.indexOf('export default React.memo(TimelineToolbar'));
  assert.match(memoSection, /prev\.selectedSegmentId !== next\.selectedSegmentId/);
  assert.match(memoSection, /prev\.activeClipId !== next\.activeClipId/);

  const canvasSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'),
    'utf8'
  );
  const canvasMemo = canvasSrc.slice(canvasSrc.indexOf('function areTimelineTracksCanvasPropsEqual'));
  assert.match(canvasMemo, /prev\.dragState !== next\.dragState/);
  assert.match(canvasMemo, /prev\.selectedClipKind !== next\.selectedClipKind/);
  assert.match(canvasMemo, /prev\.videoThumbnails !== next\.videoThumbnails/);

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/App.jsx'), 'utf8');
  const mediaMemo = appSrc.slice(appSrc.indexOf('const MemoMediaLibrary'), appSrc.indexOf('const MemoVoiceSettings'));
  assert.match(mediaMemo, /prev\.isRescanningCharacters === next\.isRescanningCharacters/);
  assert.match(mediaMemo, /prev\.videoThumbnails === next\.videoThumbnails/);
});

test('P0-FE-7: useShortcuts reads live playheadTimeRef and App gates shortcuts on Home/Download/Shortcuts modal', () => {
  const shortcutsSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/hooks/useShortcuts.js'), 'utf8');
  assert.match(shortcutsSrc, /playheadTimeRef = null/);
  assert.match(shortcutsSrc, /Number\.isFinite\(playheadTimeRef\?\.current\)/);

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/App.jsx'), 'utf8');
  assert.match(appSrc, /isModalOpen:\s*isAnyModalOpen \|\| showShortcutsModal \|\| isHomeRoute \|\| isDownloadRoute/);
  assert.match(appSrc, /playheadTimeRef:\s*playback\.playheadTimeRef/);
});

test('P0-FE-8: VideoPlayerPreview & usePlayerAudioSync fix StrictMode refs, Ad muting, and Custom BGM deps', () => {
  const playerSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'frontend/src/components/player/VideoPlayerPreview.jsx'),
    'utf8'
  );
  assert.match(playerSrc, /useLayoutEffect\(\(\) => \{\s*prevPreviewModeRef\.current = previewMode;\s*prevIsAdClipRef\.current = isPlayingAdClip;/);
  assert.match(playerSrc, /!isPlayingAdClip && isPreviewingRawSource/);
  assert.doesNotMatch(playerSrc, /\(scriptData\?\.framingKeyframes \|\| \[\]\)\.sort\(/);

  const syncSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'frontend/src/components/player/usePlayerAudioSync.js'),
    'utf8'
  );
  assert.match(syncSrc, /const wasAlreadyFailed = failedSegmentAudioUrlsRef\.current\.has\(rawUrl\)/);
  assert.match(syncSrc, /voiceSettings\?\.enableCustomBgm,\s*voiceSettings\?\.customBgmUrl/);
  assert.match(syncSrc, /applyVideoOriginalGain\(clampedAdVol, adMuted\);\s*applyCleanBgGain\(0, \{ muted: true \}\);\s*applyNarrationGain\(0, true\);/);
});

test('P0-FE-9: Context providers avoid duplicate hook runs, SponsorOverlay renders 1 video, and SSE clears CLOSED EventSource', () => {
  const modalCtx = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/context/ModalContext.jsx'), 'utf8');
  assert.match(modalCtx, /if \(value !== undefined\)/);

  const wsCtx = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/context/WorkspaceContext.jsx'), 'utf8');
  assert.match(wsCtx, /if \(value !== undefined\)/);

  const sponsorSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/components/player/SponsorOverlay.jsx'), 'utf8');
  const videoTagMatches = sponsorSrc.match(/<video\b/g) || [];
  assert.equal(videoTagMatches.length, 1, 'SponsorOverlay must mount at most one <video> element');

  const sseSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/services/stepProgressStream.js'), 'utf8');
  assert.match(sseSrc, /eventSource\.readyState === EventSource\.CLOSED/);
  assert.match(sseSrc, /eventSource = null/);

  const seriesMgr = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/hooks/useSeriesManager.js'), 'utf8');
  assert.match(seriesMgr, /ep\.video\?\.videoUrl \|\| ep\.videoFile/);
});
