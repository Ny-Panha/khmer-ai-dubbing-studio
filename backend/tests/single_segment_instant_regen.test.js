const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const { handleSingleSegmentTts } = require("../routes/audio/ttsSingleSegmentHandler");
const { collectSharedAudioPathsForSingleAsync } = require("../routes/audio/ttsSingleSegmentHelpers");
const {
  scheduleBackgroundMasterResync,
  clearAllBackgroundMasterResyncs,
  configureMasterSyncForTest,
} = require("../routes/audio/singleSegmentMasterSync");
const {
  saveSeriesMetadataAsync,
  updateEpisodeMetadataAsync,
  readEpisodeMetadataAsync,
} = require("../services/episode/episodeStorageAsync");

const REPO_ROOT = path.resolve(__dirname, "../..");

function createMockReqRes(body) {
  const req = new EventEmitter();
  req.body = body;
  req.aborted = false;

  const res = new EventEmitter();
  res.statusCode = 200;
  res.writableEnded = false;
  res.destroyed = false;
  res.headersSent = false;
  res.payload = null;
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data) => {
    res.payload = data;
    res.headersSent = true;
    res.writableEnded = true;
    res.emit("finish");
    return res;
  };
  return { req, res };
}

async function waitForCondition(predicate, timeoutMs = 2000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

describe("Single-Segment Instant Regen: Decoupled Master Sync, Single Lock & Frontend Smoothness", () => {
  afterEach(() => {
    clearAllBackgroundMasterResyncs();
    configureMasterSyncForTest(null);
  });

  it("1. HTTP 200 returns immediately without awaiting createSynchronizedNarrationAudio and logs [TTS Single Timing]", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kads-single-regen-"));
    const audioDir = path.join(tmpDir, "audio");
    fs.mkdirSync(audioDir, { recursive: true });
    const mp3A = path.join(audioDir, "ep_ep_1_seg_1_km-KH-PisethNeural_voice_aaa11111.mp3");
    const mp3B = path.join(audioDir, "ep_ep_1_seg_2_km-KH-SreymomNeural_voice_bbb22222.mp3");
    fs.writeFileSync(mp3A, Buffer.alloc(600, 0xaa));
    fs.writeFileSync(mp3B, Buffer.alloc(600, 0xbb));

    let masterMixStarted = false;
    let releaseMasterMix;
    let masterMixCalls = 0;
    let capturedSyncSegs = null;
    const heldMasterMix = new Promise((resolve) => {
      releaseMasterMix = resolve;
    });

    configureMasterSyncForTest({
      debounceMs: 25,
      createSynchronizedNarrationAudio: async (syncSegments, outPath) => {
        masterMixStarted = true;
        masterMixCalls += 1;
        capturedSyncSegs = syncSegments;
        await heldMasterMix;
        fs.writeFileSync(outPath, Buffer.alloc(700, 0xcc));
        return outPath;
      },
      withSeriesMetadataLock: async (_series, fn) => fn(),
      updateEpisodeMetadataAsync: async () => true,
    });

    const allSegments = [
      { id: 1, khmer: "សួស្តីលោកគ្រូ", audioPath: mp3A, startSec: 0, endSec: 2 },
      { id: 2, khmer: "ជម្រាបសួរ", audioPath: mp3B, startSec: 2, endSec: 4 },
    ];
    const { req, res } = createMockReqRes({
      segment: allSegments[0],
      allSegments,
      voiceId: "km-KH-PisethNeural",
      interactive: true,
      skipPeerDiskScan: true,
    });

    const timingLogs = [];
    const origLog = console.log;
    console.log = (...args) => {
      const line = args.map(String).join(" ");
      if (line.includes("[TTS Single Timing]")) timingLogs.push(line);
    };

    try {
      const t0 = Date.now();
      await handleSingleSegmentTts(req, res, {
        segment: allSegments[0],
        rawBodyVoiceId: "km-KH-PisethNeural",
        rawBodySpeed: "normal",
        rawBodyRate: undefined,
        rawBodyUserCustomSpeed: false,
        hasBodySpeed: true,
        hasBodyRate: false,
        autoStretch: true,
        maxSpeed: 1.18,
        forceRegen: false,
        dirCtx: {
          audioDir,
          cleanName: "demo_series",
          cleanSeries: "demo_series",
          cleanEpisode: "ep_1",
          isEpisode: false,
        },
        generateSingleSegmentAudio: async (seg, _dir, opts) => {
          if (opts._timing) {
            opts._timing.ttsMs = 12;
            opts._timing.ffprobeMs = 5;
          }
          return {
            ...seg,
            voiceId: "km-KH-PisethNeural",
            actualVoiceId: "km-KH-PisethNeural",
            audioPath: mp3A,
            audioFile: path.basename(mp3A),
            audioUrl: `/uploads/projects/demo_series/audio/${path.basename(mp3A)}?t=${Date.now()}`,
            audioDurationSec: 1.45,
            ttsStatus: "ready",
            _wasNewlySynthesized: true,
            _provenanceVerified: true,
          };
        },
      });
      const elapsedMs = Date.now() - t0;

      // Response MUST return immediately while createSynchronizedNarrationAudio is still held!
      assert.equal(res.statusCode, 200);
      assert.equal(res.payload?.success, true);
      assert.equal(res.payload?.masterSyncScheduled, true);
      assert.equal(res.payload?.fullAudioUrl, null);
      assert.match(res.payload?.segment?.audioUrl || "", /\?t=\d+/);
      assert.equal(masterMixStarted, false, "FFmpeg master mix must not block HTTP 200 response");
      assert.ok(elapsedMs < 500, `Single-segment HTTP handler must return fast (actual: ${elapsedMs}ms)`);
      assert.equal(timingLogs.length, 1, "Must log [TTS Single Timing] once per single-segment request");
      assert.match(timingLogs[0], /\[TTS Single Timing\] seg=#1 ttsMs=12 ffprobeMs=5 persistMs=\d+ totalMs=\d+/);

      // Background debounced job starts after HTTP 200 without blocking caller
      const started = await waitForCondition(() => masterMixStarted, 1000);
      assert.equal(started, true, "Debounced background master sync should fire after debounce window");
      assert.equal(masterMixCalls, 1);
      assert.equal(capturedSyncSegs.length, 2);

      releaseMasterMix();
      await new Promise((resolve) => setTimeout(resolve, 40));
    } finally {
      console.log = origLog;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. Rapid consecutive single-segment edits coalesce into ONE background master sync per (seriesId, episodeId)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kads-coalesce-"));
    const ep1Dir = path.join(tmpDir, "ep_1", "audio");
    const ep2Dir = path.join(tmpDir, "ep_2", "audio");
    fs.mkdirSync(ep1Dir, { recursive: true });
    fs.mkdirSync(ep2Dir, { recursive: true });

    const ep1Segs = [1, 2, 3, 4, 5].map((id) => {
      const p = path.join(ep1Dir, `seg_${id}_v1.mp3`);
      fs.writeFileSync(p, Buffer.alloc(512, id));
      return { id, khmer: `ឃ្លា ${id}`, audioPath: p };
    });
    const ep2Seg = { id: 1, khmer: "ភាគ២", audioPath: path.join(ep2Dir, "ep2_seg_1.mp3") };
    fs.writeFileSync(ep2Seg.audioPath, Buffer.alloc(512, 9));

    const callsByOutPath = new Map();
    const mixedSnapshots = [];
    configureMasterSyncForTest({
      debounceMs: 60,
      createSynchronizedNarrationAudio: async (syncSegments, outPath) => {
        callsByOutPath.set(outPath, (callsByOutPath.get(outPath) || 0) + 1);
        mixedSnapshots.push({ outPath, paths: syncSegments.map((s) => path.basename(s.audioPath)) });
        return outPath;
      },
      withSeriesMetadataLock: async (_series, fn) => fn(),
      updateEpisodeMetadataAsync: async () => true,
    });

    try {
      const ep1Ctx = { audioDir: ep1Dir, cleanName: "s1", cleanSeries: "s1", cleanEpisode: "ep_1", isEpisode: true };
      const ep2Ctx = { audioDir: ep2Dir, cleanName: "s1", cleanSeries: "s1", cleanEpisode: "ep_2", isEpisode: true };

      // Rapidly edit all 5 clips in ep_1 (each passing the stale initial allSegments snapshot!)
      for (let i = 0; i < 5; i++) {
        const freshPath = path.join(ep1Dir, `seg_${i + 1}_v2.mp3`);
        fs.writeFileSync(freshPath, Buffer.alloc(512, i + 10));
        scheduleBackgroundMasterResync({
          dirCtx: ep1Ctx,
          allSegments: ep1Segs,
          updatedSegment: { ...ep1Segs[i], audioPath: freshPath },
        });
      }
      // Independently edit ep_2 at the same time
      scheduleBackgroundMasterResync({
        dirCtx: ep2Ctx,
        allSegments: [ep2Seg],
        updatedSegment: ep2Seg,
      });

      const done = await waitForCondition(() => mixedSnapshots.length >= 2, 1500);
      assert.equal(done, true);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const ep1Out = path.join(ep1Dir, "ep_1_narration_khmer.mp3");
      const ep2Out = path.join(ep2Dir, "ep_2_narration_khmer.mp3");
      assert.equal(callsByOutPath.get(ep1Out), 1, "5 rapid edits on ep_1 must coalesce into exactly 1 FFmpeg mix");
      assert.equal(callsByOutPath.get(ep2Out), 1, "ep_2 must run independently once");

      const ep1Mix = mixedSnapshots.find((m) => m.outPath === ep1Out);
      assert.deepEqual(
        ep1Mix.paths,
        ["seg_1_v2.mp3", "seg_2_v2.mp3", "seg_3_v2.mp3", "seg_4_v2.mp3", "seg_5_v2.mp3"],
        "Coalesced master mix must contain ALL 5 updated clip files"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("3. Single-episode async persist touches only target episode and shared-path scan avoids sync fs.existsSync loops", async () => {
    const tmpProjectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "kads-ep-async-"));
    try {
      const series = {
        id: "drama_fast",
        title: "Fast Drama",
        episodes: [
          { id: "ep_1", episodeNumber: 1, title: "EP 1", scriptData: { segments: [{ id: 1, khmer: "ដើម" }] } },
          { id: "ep_2", episodeNumber: 2, title: "EP 2", scriptData: { segments: [{ id: 1, khmer: "ភាគ២" }] } },
          { id: "ep_3", episodeNumber: 3, title: "EP 3", scriptData: { segments: [{ id: 1, khmer: "ភាគ៣" }] } },
        ],
      };
      await saveSeriesMetadataAsync(series, { projectsDir: tmpProjectsDir });

      const ep2DataPath = path.join(tmpProjectsDir, "drama_fast", "episodes", "ep_2", "episode-data.json");
      const ep3DataPath = path.join(tmpProjectsDir, "drama_fast", "episodes", "ep_3", "episode-data.json");
      const ep2Before = fs.statSync(ep2DataPath).mtimeMs;
      const ep3Before = fs.statSync(ep3DataPath).mtimeMs;

      await new Promise((resolve) => setTimeout(resolve, 25));

      await updateEpisodeMetadataAsync(
        "drama_fast",
        "ep_1",
        (ep) => {
          ep.scriptData.segments[0].khmer = "កែរួច";
          ep.audioGenerated = true;
          return true;
        },
        { projectsDir: tmpProjectsDir }
      );

      const ep1After = await readEpisodeMetadataAsync("drama_fast", "ep_1", {
        projectsDir: tmpProjectsDir,
        skipDiskHydration: true,
      });
      assert.equal(ep1After.scriptData.segments[0].khmer, "កែរួច");
      assert.equal(fs.statSync(ep2DataPath).mtimeMs, ep2Before, "Sibling ep_2 must NOT be rewritten");
      assert.equal(fs.statSync(ep3DataPath).mtimeMs, ep3Before, "Sibling ep_3 must NOT be rewritten");

      // Verify collectSharedAudioPathsForSingleAsync performs 0 fs.existsSync / fs.statSync calls
      const origExistsSync = fs.existsSync;
      const origStatSync = fs.statSync;
      let syncFsCalls = 0;
      fs.existsSync = () => {
        syncFsCalls += 1;
        return false;
      };
      fs.statSync = () => {
        syncFsCalls += 1;
        return { size: 0 };
      };
      try {
        const audioDir = path.join(tmpProjectsDir, "audio");
        const shared = await collectSharedAudioPathsForSingleAsync(
          {
            body: {
              allSegments: [
                { id: 1, audioFile: "seg_1.mp3" },
                { id: 2, audioFile: "seg_2.mp3", audioUrl: "/uploads/seg_2.mp3?t=123" },
                { id: 3, audioPath: path.join(audioDir, "seg_3.mp3") },
              ],
            },
          },
          { id: 1 },
          audioDir,
          true,
          "drama_fast",
          "ep_1"
        );
        assert.equal(syncFsCalls, 0, "Peer shared-path collection must not run sync existsSync/statSync loops");
        assert.equal(shared.has(path.resolve(audioDir, "seg_2.mp3")), true);
        assert.equal(shared.has(path.resolve(audioDir, "seg_3.mp3")), true);
        assert.equal(shared.has(path.resolve(audioDir, "seg_1.mp3")), false);
      } finally {
        fs.existsSync = origExistsSync;
        fs.statSync = origStatSync;
      }
    } finally {
      fs.rmSync(tmpProjectsDir, { recursive: true, force: true });
    }
  });

  it("4. Single-segment route avoids double metadata lock and tightens worker/socket timeouts (< 15s worst case)", () => {
    const handlerSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/routes/audio/ttsSingleSegmentHandler.js"), "utf8");
    const pyBridgeSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/services/pythonEdgeTts.js"), "utf8");
    const pyWorkerSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/workers/edge_tts_worker.py"), "utf8");
    const ttsSvcSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/services/ttsService.js"), "utf8");

    const lockCalls = handlerSrc.match(/withSeriesMetadataLock\(/g) || [];
    assert.equal(lockCalls.length, 1, "ttsSingleSegmentHandler must acquire withSeriesMetadataLock at most ONCE");
    assert.ok(!handlerSrc.includes("scheduleManualVoicePrePersist"), "Must not schedule a second pre-persist lock");
    assert.ok(!handlerSrc.includes("await createSynchronizedNarrationAudio"), "Must never await FFmpeg master mix inline");
    assert.ok(handlerSrc.includes("scheduleBackgroundMasterResync("), "Must offload master mix to debounced background coalescer");

    assert.ok(pyBridgeSrc.includes("WORKER_BOOT_TIMEOUT_MS = 7000"), "Worker boot timeout must be tightened to 7s");
    assert.ok(pyBridgeSrc.includes("state.consecutiveTimeouts >= 1"), "Stale worker must recycle immediately after first timeout");
    assert.ok(pyWorkerSrc.includes("receive_timeout = max(3, min(7, int(timeout_sec)))"), "Python worker receive timeout must cap at 7s");
    assert.ok(ttsSvcSrc.includes("interactiveWaitMs: 7000"), "TTS queue interactiveWaitMs must not block for 30s");
    assert.ok(ttsSvcSrc.includes("const fallbackTimeoutMs = isBatch ? 12000 : 7000;"), "Interactive fallback timeout must cap at 7s");
  });

  it("5. Frontend AbortController per-segment map, 45s safety timeout, and WebAudioScheduler hotSwapSegmentAudio", async () => {
    const regenSrc = fs.readFileSync(path.join(REPO_ROOT, "frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js"), "utf8");
    const audioApiSrc = fs.readFileSync(path.join(REPO_ROOT, "frontend/src/services/api/audioApi.js"), "utf8");
    const playerSyncSrc = fs.readFileSync(path.join(REPO_ROOT, "frontend/src/components/player/usePlayerAudioSync.js"), "utf8");

    assert.ok(regenSrc.includes("segmentRegenAbortRef = useRef({})"), "useSingleSegmentRegen must keep per-segment AbortController map");
    assert.ok(regenSrc.includes("segmentRegenAbortRef.current[segKey]?.abort()"), "Re-clicking regen on same segment must abort stale request");
    assert.ok(regenSrc.includes("signal: abortController.signal"), "Abort signal must be forwarded to generateSingleSegmentAudio");
    assert.ok(regenSrc.includes("skipPeerDiskScan: true"), "Single-segment regen must skip peer disk scan");
    assert.ok(regenSrc.includes("new CustomEvent('segment-audio-updated'"), "Must immediately dispatch hot-swap event for updated clip audioUrl");
    assert.ok(audioApiSrc.includes("INTERACTIVE_TTS_SAFETY_TIMEOUT_MS = 45000"), "audioApi safety timeout must be 45s");
    assert.ok(playerSyncSrc.includes("window.addEventListener('segment-audio-updated'"), "usePlayerAudioSync must hot-swap WebAudio/HTMLAudio cache on segment update");

    const { WebAudioScheduler } = await import("../../frontend/src/utils/webAudioScheduler.js");
    const scheduler = new WebAudioScheduler({ maxCachedBuffers: 10 });
    scheduler.lruCache.set("/uploads/seg_5.mp3?t=100", { duration: 1.5 }, 0.05);
    let stopped = 0;
    scheduler.scheduledNodes.set("5", {
      sourceNode: { stop: () => { stopped += 1; }, disconnect: () => {} },
      gainNode: { disconnect: () => {} },
      url: "/uploads/seg_5.mp3?t=100",
    });

    scheduler.hotSwapSegmentAudio({
      segmentId: 5,
      oldAudioUrl: "/uploads/seg_5.mp3?t=100",
      newAudioUrl: "/uploads/seg_5.mp3?t=200",
    });
    assert.equal(scheduler.lruCache.has("/uploads/seg_5.mp3?t=100"), false, "Stale decoded buffer must be evicted immediately");
    assert.equal(stopped, 1, "Active BufferSourceNode for superseded clip must stop immediately");
    assert.equal(scheduler.scheduledNodes.has("5"), false, "Superseded scheduled node must be removed for instant reschedule");
  });
});
