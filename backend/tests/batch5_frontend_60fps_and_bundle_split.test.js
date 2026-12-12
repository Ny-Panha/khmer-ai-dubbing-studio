const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const ROOT_DIR = path.resolve(__dirname, "../..");
const FRONTEND_SRC = path.join(ROOT_DIR, "frontend/src");

const readFrontend = (relPath) => fs.readFileSync(path.join(FRONTEND_SRC, relPath), "utf8");

test("P1-FE-1: sliderDraftPreview O(1) draft checks, WebAudioScheduler nextSpokenStartMap reuse, and dead crossfade removal", async () => {
  const sliderMod = await import(pathToFileURL(path.join(FRONTEND_SRC, "utils/sliderDraftPreview.js")).href);
  assert.equal(sliderMod.hasActiveSegmentSpeedDraftPreviews(), false);
  const v0 = sliderMod.getDraftPreviewVersion();
  sliderMod.dispatchDraftPreview("sponsorScale", 30);
  assert.equal(sliderMod.hasActiveSegmentSpeedDraftPreviews(), false, "Non-speed drafts must not trigger segment speed recomputation");
  assert.ok(sliderMod.getDraftPreviewVersion() > v0);
  sliderMod.dispatchDraftPreview("segment-speed:seg_1", 1.25);
  assert.equal(sliderMod.hasActiveSegmentSpeedDraftPreviews(), true);
  sliderMod.clearDraftPreview("segment-speed:seg_1");
  sliderMod.clearDraftPreview("sponsorScale");
  assert.equal(sliderMod.hasActiveSegmentSpeedDraftPreviews(), false);

  const audioSyncSrc = readFrontend("components/player/usePlayerAudioSync.js");
  assert.match(audioSyncSrc, /buildMemoizedPlaybackPlan/);
  assert.match(audioSyncSrc, /const basePlaybackPlan = useMemo\(/);
  assert.match(audioSyncSrc, /getActivePlaybackPlan/);
  assert.match(audioSyncSrc, /nextSpokenStartMap,/);
  assert.doesNotMatch(audioSyncSrc, /void rawCrossfadeVol/);
  assert.doesNotMatch(audioSyncSrc, /computeOverlapCrossfadePlan/);

  const schedulerSrc = readFrontend("utils/webAudioScheduler.js");
  assert.match(schedulerSrc, /nextSpokenStartMap:\s*providedNextSpokenStartMap/);
  assert.match(schedulerSrc, /this\._cachedNextSpokenSegments === segments/);
});

test("P1-FE-2: SponsorOverlay pauses RAF & downsamples chroma-key, LiveSubtitleOverlay isolated, useSourceProxy memoized, Clean BGM virtualized", () => {
  const sponsorSrc = readFrontend("components/player/SponsorOverlay.jsx");
  assert.match(sponsorSrc, /if \(!shouldRender \|\| !sponsorChromaKey\) return;/);
  assert.match(sponsorSrc, /MAX_CHROMA_WIDTH = 480/);
  assert.match(sponsorSrc, /if \(isPlaying && isTimeVisible\)/);

  const proxyHookSrc = readFrontend("hooks/useSourceProxy.js");
  assert.match(proxyHookSrc, /return useMemo\(/);

  const subOverlaySrc = readFrontend("components/player/LiveSubtitleOverlay.jsx");
  assert.match(subOverlaySrc, /subscribePlayhead/);
  assert.match(subOverlaySrc, /React\.memo\(LiveSubtitleOverlay\)/);

  const playerSrc = readFrontend("components/player/VideoPlayerPreview.jsx");
  assert.match(playerSrc, /findActiveSegmentAt=\{findActiveSegmentAt\}/);
  assert.match(playerSrc, /subscribePlayhead=\{subscribePlayhead\}/);
  assert.doesNotMatch(playerSrc, /const subText = /);

  const timelineSrc = readFrontend("components/timeline/TimelineTracksCanvas.jsx");
  assert.match(timelineSrc, /sharedWaveformResizeObserver/);
  assert.match(timelineSrc, /MAX_CANVAS_PIXEL_WIDTH/);
  assert.match(timelineSrc, /mountedFilmstripThumbUrls/);
  assert.match(timelineSrc, /visibleStart=\{visibleRange\.start\}/);
  assert.match(timelineSrc, /peaksStartFrac=\{peaksStartFrac\}/);
});

test("P1-FE-3: Single shared EventSource('/api/jobs/stream') serves both useJobQueue and stepProgressStream", async () => {
  // Verify only stepProgressStream instantiates EventSource('/api/jobs/stream')
  const useJobQueueSrc = readFrontend("components/dashboard/useJobQueue.js");
  assert.doesNotMatch(useJobQueueSrc, /new EventSource\(/);
  assert.match(useJobQueueSrc, /subscribeToJobsStream/);

  // Behavioral test with mocked global window.EventSource: 2 concurrent subscribers open MAX 1 socket
  let createdSockets = [];
  class MockEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.readyState = MockEventSource.OPEN;
      this.listeners = new Map();
      this.closed = false;
      createdSockets.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, payload) {
      const fns = this.listeners.get(type);
      if (!fns) return;
      for (const fn of fns) fn(payload);
    }
    close() {
      this.closed = true;
      this.readyState = MockEventSource.CLOSED;
    }
  }

  const prevWindow = globalThis.window;
  const prevEventSource = globalThis.EventSource;
  globalThis.EventSource = MockEventSource;
  globalThis.window = { EventSource: MockEventSource };

  try {
    const sseMod = await import(`${pathToFileURL(path.join(FRONTEND_SRC, "services/stepProgressStream.js")).href}?t=${Date.now()}`);
    let initReceived = null;
    let stepReceived = null;

    const unsubQueue = sseMod.subscribeToJobsStream({
      onInit: (data) => { initReceived = data; },
    });
    const unsubStep = sseMod.subscribeToStepProgress({
      step: "tts",
      seriesId: "s1",
      episodeId: "ep_1",
      onProgress: (data) => { stepReceived = data; },
    });

    assert.equal(createdSockets.length, 1, "Both subscribers MUST share exactly 1 EventSource('/api/jobs/stream') socket");
    assert.equal(createdSockets[0].url, "/api/jobs/stream");

    createdSockets[0].emit("init", { data: JSON.stringify({ jobs: [{ jobId: "j1", status: "running" }], stats: { totalJobs: 1 } }) });
    createdSockets[0].emit("step_progress", { data: JSON.stringify({ step: "tts", seriesId: "s1", episodeId: "ep_1", percent: 55, updatedAt: Date.now() }) });

    assert.equal(initReceived?.jobs?.length, 1);
    assert.equal(stepReceived?.percent, 55);

    // Unsubscribing one keeps socket open; unsubscribing both closes socket cleanly
    unsubStep();
    assert.equal(createdSockets[0].closed, false);
    unsubQueue();
    assert.equal(createdSockets[0].closed, true);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
  }
});

test("P1-FE-4: Route/modal lazy splitting, conditional closed modal mounts, parallel series switch, and ScriptReviewTab shared queue", () => {
  const appSrc = readFrontend("App.jsx");
  assert.match(appSrc, /const HomeDashboard = lazy\(/);
  assert.match(appSrc, /const DownloadPage = lazy\(/);
  assert.match(appSrc, /const JobDashboardModal = lazy\(/);
  assert.match(appSrc, /const GeminiRouteModal = lazy\(/);
  assert.match(appSrc, /const GeminiQuotaModal = lazy\(/);
  assert.match(appSrc, /const BatchExportStudioModal = lazy\(/);
  assert.match(appSrc, /\{showJobDashboard && \(/);
  assert.match(appSrc, /\{showBatchExportStudioModal && \(/);
  assert.match(appSrc, /\{showGeminiQuotaModal && \(/);
  assert.match(appSrc, /\{hasOpenedGeminiRoute && \(/);

  const viteCfg = fs.readFileSync(path.join(ROOT_DIR, "frontend/vite.config.js"), "utf8");
  assert.match(viteCfg, /manualChunks\(id\)/);
  assert.match(viteCfg, /vendor-react/);
  assert.match(viteCfg, /vendor-icons/);

  const seriesMgrSrc = readFrontend("hooks/useSeriesManager.js");
  assert.match(seriesMgrSrc, /const switchController = new AbortController\(\)/);
  assert.match(seriesMgrSrc, /fetchEpisode\(targetSeriesId,\s*optimisticEpId,\s*switchController\.signal/);

  const scriptReviewSrc = readFrontend("components/media/ScriptReviewTab.jsx");
  assert.match(scriptReviewSrc, /useOptionalSharedJobQueue/);
  assert.match(scriptReviewSrc, /if \(ctx && !ctx\.isLoading\)/);
});
