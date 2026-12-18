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
      // P1-BE-5: Non-forceRegen immutable content-hashed URLs stay clean (no ?t=) so Cache-Control: immutable hits 100%
      assert.equal(
        res.payload?.segment?.audioUrl,
        "/uploads/projects/demo_series/audio/ep_ep_1_seg_1_km-KH-PisethNeural_voice_aaa11111.mp3"
      );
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
    assert.ok(ttsSvcSrc.includes("const fallbackTimeoutMs = 7000;"), "Edge provider fallback attempts must cap at 7s");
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

  it("6. Delivery toggle (ក្នុងចិត្ត / inner_thought) invalidates cache cleanly and applies warm 3-tap reverb", async () => {
    const crypto = require("node:crypto");
    const { spawnSync } = require("node:child_process");
    const { FFMPEG_PATH } = require("../services/ffmpeg/ffmpegProbeAndFrames");
    const { applyInnerThoughtAudioEffect } = require("../services/ffmpeg/ffmpegAudioMixAndDucking");
    const { buildEffectConfigKey } = require("../services/ttsService");
    const { resolveInnerThoughtEffectConfig } = require("../models/segmentModel");

    const toggleSrc = fs.readFileSync(path.join(REPO_ROOT, "frontend/src/hooks/audio-dubbing/useDeliveryToggle.js"), "utf8");
    assert.ok(toggleSrc.includes("new CustomEvent('segment-audio-updated'"), "useDeliveryToggle must notify WebAudioScheduler/HTMLAudio pool on switch");
    assert.ok(toggleSrc.includes("replaceCacheBuster("), "useDeliveryToggle must attach/refresh ?t= cache-buster on delivery switch");
    assert.ok(!toggleSrc.includes("firstTruthy(cachedTargetVariant.audioPath, targetSeg.audioPath)"), "Cache hit must never fall back to prior out_loud audioPath");

    const handlerSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/routes/audio/ttsSingleSegmentHandler.js"), "utf8");
    assert.ok(handlerSrc.includes("resolveInnerThoughtEffectConfig"), "ttsSingleSegmentHandler must upgrade/normalize legacy effectConfig");

    assert.deepEqual(
      resolveInnerThoughtEffectConfig({ inGain: 0.85, outGain: 0.75, delays: "40|90", decays: "0.3|0.15" }),
      { inGain: 0.88, outGain: 0.65, delays: "35|75", decays: "0.24|0.12" }
    );
    assert.deepEqual(
      resolveInnerThoughtEffectConfig({ inGain: 0.78, outGain: 0.85, delays: "70|150|240", decays: "0.42|0.28|0.15" }),
      { inGain: 0.88, outGain: 0.65, delays: "35|75", decays: "0.24|0.12" }
    );
    assert.equal(
      buildEffectConfigKey("inner_thought", "inner_thought_reverb", null),
      "inner_thought_reverb_v2_0.88_0.65_35|75_0.24|0.12"
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd_thought_reverb_"));
    try {
      const dryPath = path.join(tmpDir, "dry.mp3");
      const thoughtPath = path.join(tmpDir, "thought.mp3");
      const synth = spawnSync(FFMPEG_PATH, [
        "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.8",
        "-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", dryPath,
      ], { windowsHide: true });
      assert.equal(synth.status, 0);

      const res = await applyInnerThoughtAudioEffect({ inputAudioPath: dryPath, outputPath: thoughtPath });
      assert.equal(res.effect, "inner_thought_reverb");
      assert.deepEqual(res.effectConfig, { inGain: 0.88, outGain: 0.65, delays: "35|75", decays: "0.24|0.12" });
      assert.ok(res.duration > 0.85, "Inner thought reverb should include trailing echo tail");
      const dryHash = crypto.createHash("sha256").update(fs.readFileSync(dryPath)).digest("hex");
      const thoughtHash = crypto.createHash("sha256").update(fs.readFileSync(thoughtPath)).digest("hex");
      assert.notEqual(thoughtHash, dryHash, "Effected inner_thought file must differ from dry input");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("7. 0ms delivery toggle never triggers TTS when valid audio exists, avoids double-reverb on _thought_, and matches export FFmpeg parity", async () => {
    const crypto = require("node:crypto");
    const { spawnSync } = require("node:child_process");
    const { FFMPEG_PATH } = require("../services/ffmpeg/ffmpegProbeAndFrames");
    const {
      isPreBakedThoughtAudioPath,
      shouldApplyInnerThoughtEffectToSegment,
      buildSegmentMixFilterChain,
      createSynchronizedNarrationAudio,
    } = require("../services/ffmpeg/ffmpegAudioMixAndDucking");
    const { computeMasterAudioSignature } = require("../services/ttsService");
    const { applyUpdateSegmentsOp } = require("../services/episode/episodeTimelineOps");
    const { applySafeDiskHydration } = require("../services/episode/episodeHydration");
    const { inspectEpisodeExportReadiness } = require("../services/batchExportService");
    const { uploadsDir } = require("../utils/pathUtils");

    // 7a. Verify frontend 0ms toggle & Web Audio wiring guards
    const toggleSrc = fs.readFileSync(path.join(REPO_ROOT, "frontend/src/hooks/audio-dubbing/useDeliveryToggle.js"), "utf8");
    const proxyHookSrc = fs.readFileSync(path.join(REPO_ROOT, "frontend/src/hooks/useProxyPreview.js"), "utf8");
    assert.ok(toggleSrc.includes("hasValidReusableAudioForDelivery"), "useDeliveryToggle must reuse valid audio in 0ms without calling Edge-TTS");
    assert.ok(toggleSrc.includes("resolveDryAudioFieldsForOutLoud"), "useDeliveryToggle must resolve dry audio fields without Edge-TTS when leaving legacy _thought_");
    assert.ok(toggleSrc.includes("deliveryOnly: true"), "useDeliveryToggle must signal deliveryOnly hot-swap to keep decoded WebAudio buffers warm");
    assert.ok(toggleSrc.includes("setFullAudioUrl?.(null)"), "useDeliveryToggle must clear stale baked master URL on 0ms toggle");
    assert.ok(proxyHookSrc.includes("'deliveryType'") && proxyHookSrc.includes("'audioEffect'"), "useProxyPreview must track deliveryType and audioEffect");

    // 7b. Backend filter chain & double-reverb guard
    assert.equal(isPreBakedThoughtAudioPath("/tmp/seg_1_thought_abc.mp3"), true);
    assert.equal(isPreBakedThoughtAudioPath("/tmp/seg_1_km-KH-PisethNeural.mp3"), false);
    assert.equal(
      shouldApplyInnerThoughtEffectToSegment({
        deliveryType: "inner_thought",
        audioEffect: "inner_thought_reverb",
        audioPath: "/tmp/seg_1_km-KH-PisethNeural.mp3",
      }),
      true
    );
    assert.equal(
      shouldApplyInnerThoughtEffectToSegment({
        deliveryType: "inner_thought",
        audioEffect: "inner_thought_reverb",
        audioPath: "/tmp/seg_1_km-KH-PisethNeural_thought_abc.mp3",
        effectConfigKey: "inner_thought_reverb_0.78_0.85_70|150|240_0.42|0.28|0.15",
      }),
      true,
      "Legacy thought files without the current effect revision must be effected in mix/export"
    );
    assert.equal(
      shouldApplyInnerThoughtEffectToSegment({
        deliveryType: "inner_thought",
        audioEffect: "inner_thought_reverb",
        audioPath: "/tmp/seg_1_km-KH-PisethNeural_thought_abc.mp3",
        effectConfigKey: "inner_thought_reverb_v2_0.88_0.65_35|75_0.24|0.12",
      }),
      false,
      "Current-version thought files must not be double-reverbed in mix/export"
    );

    const dryThoughtChain = buildSegmentMixFilterChain({
      startSec: 1.0,
      durSec: 1.5,
      deliveryType: "inner_thought",
      audioEffect: "inner_thought_reverb",
      audioPath: "/tmp/seg_1_dry.mp3",
    }, null, 1000, null);
    assert.ok(dryThoughtChain.includes("highpass=f=220"), "Dry inner_thought mix chain must apply 220Hz highpass");
    assert.ok(dryThoughtChain.includes("lowpass=f=5400"), "Dry inner_thought mix chain must apply 5400Hz lowpass");
    assert.ok(dryThoughtChain.includes("aecho=0.88:0.65:35|75:0.24|0.12"), "Dry inner_thought mix chain must match 35/75ms reverb");

    const legacyThoughtChain = buildSegmentMixFilterChain({
      startSec: 1.0,
      durSec: 1.5,
      deliveryType: "inner_thought",
      audioEffect: "inner_thought_reverb",
      effectConfigKey: "inner_thought_reverb_0.78_0.85_70|150|240_0.42|0.28|0.15",
      audioPath: "/tmp/seg_1_thought_legacy.mp3",
    }, null, 1000, null);
    assert.ok(legacyThoughtChain.includes("aecho="), "Legacy thought files with unverified effect keys must be re-effected in exports");

    const preBakedChain = buildSegmentMixFilterChain({
      startSec: 1.0,
      durSec: 1.5,
      deliveryType: "inner_thought",
      audioEffect: "inner_thought_reverb",
      effectConfigKey: "inner_thought_reverb_v2_0.88_0.65_35|75_0.24|0.12",
      audioPath: "/tmp/seg_1_thought_already.mp3",
    }, null, 1000, null);
    assert.ok(!preBakedChain.includes("aecho="), "Pre-baked _thought_ file must skip aecho in mix chain");

    // 7c. Real FFmpeg master narration export parity on dry out_loud vs dry inner_thought
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dd_export_parity_"));
    const testSeriesId = `parity_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const seriesUploadsDir = path.join(uploadsDir, "projects", testSeriesId);
    const epAudioDir = path.join(seriesUploadsDir, "episodes", "ep_1", "audio");
    const epVideoDir = path.join(seriesUploadsDir, "episodes", "ep_1", "videos");

    try {
      const drySegPath = path.join(tmpRoot, "seg_1_km-KH-PisethNeural.mp3");
      const synth = spawnSync(FFMPEG_PATH, [
        "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6",
        "-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", drySegPath,
      ], { windowsHide: true });
      assert.equal(synth.status, 0);

      const mixLoudPath = path.join(tmpRoot, "mix_out_loud.mp3");
      const mixThoughtPath = path.join(tmpRoot, "mix_inner_thought.mp3");
      await createSynchronizedNarrationAudio([{
        id: 1,
        audioStartSec: 0,
        startSec: 0,
        audioDurationSec: 0.6,
        deliveryType: "out_loud",
        audioEffect: "none",
        audioPath: drySegPath,
      }], mixLoudPath);
      await createSynchronizedNarrationAudio([{
        id: 1,
        audioStartSec: 0,
        startSec: 0,
        audioDurationSec: 0.6,
        deliveryType: "inner_thought",
        audioEffect: "inner_thought_reverb",
        audioPath: drySegPath,
      }], mixThoughtPath);

      const loudHash = crypto.createHash("sha256").update(fs.readFileSync(mixLoudPath)).digest("hex");
      const thoughtHash = crypto.createHash("sha256").update(fs.readFileSync(mixThoughtPath)).digest("hex");
      assert.notEqual(thoughtHash, loudHash, "FFmpeg synchronized mix must apply reverb onto dry inner_thought audio");

      // 7d. Master signature, timeline op invalidation, hydration & batch export parity
      const segLoud = {
        id: 1,
        _uid: "seg_1",
        audioStartSec: 0,
        startSec: 0,
        audioDurationSec: 0.6,
        khmerText: "សួស្តី",
        khmerVoiceId: "km-KH-PisethNeural",
        deliveryType: "out_loud",
        audioEffect: "none",
        audioPath: drySegPath,
      };
      const segThought = {
        ...segLoud,
        deliveryType: "inner_thought",
        audioEffect: "inner_thought_reverb",
      };
      const sigLoud = computeMasterAudioSignature([segLoud]);
      const sigThought = computeMasterAudioSignature([segThought]);
      assert.notEqual(sigThought, sigLoud, "computeMasterAudioSignature must reflect delivery toggle");

      // Simulate persisted out_loud master narration + 0ms delivery toggle -> hydration & batch export reject stale master
      fs.mkdirSync(epAudioDir, { recursive: true });
      fs.mkdirSync(epVideoDir, { recursive: true });
      const epSegPath = path.join(epAudioDir, "ep_1_seg_1_km-KH-PisethNeural.mp3");
      const epMasterPath = path.join(epAudioDir, "ep_1_narration_khmer.mp3");
      const epVideoPath = path.join(epVideoDir, "ep_1_source.mp4");
      fs.copyFileSync(drySegPath, epSegPath);
      fs.copyFileSync(mixLoudPath, epMasterPath);
      fs.writeFileSync(`${epMasterPath}.sig`, sigLoud, "utf8");
      fs.writeFileSync(epVideoPath, "dummy_video", "utf8");

      const ep = {
        id: "ep_1",
        episodeNumber: 1,
        sourceVideoPath: epVideoPath,
        audioGenerated: true,
        hasAudio: true,
        fullAudioUrl: `/uploads/projects/${testSeriesId}/episodes/ep_1/audio/ep_1_narration_khmer.mp3`,
        fullAudioPath: epMasterPath,
        masterAudioSignature: sigLoud,
        scriptData: {
          updatedAt: 100,
          segments: [{ ...segLoud, audioPath: epSegPath, audioFile: path.basename(epSegPath) }],
        },
      };

      const opRes = applyUpdateSegmentsOp(
        ep,
        [{ ...segThought, audioPath: epSegPath, audioFile: path.basename(epSegPath) }],
        (prevTs) => Math.max(Date.now(), Number(prevTs || 0) + 1)
      );
      assert.ok(opRes.updatedAt > 100);
      assert.equal(ep.fullAudioUrl, null, "Delivery toggle persistence must clear stale master fullAudioUrl");
      assert.equal(ep.fullAudioPath, null, "Delivery toggle persistence must clear stale master fullAudioPath");
      assert.equal(ep.masterAudioSignature, null, "Delivery toggle persistence must invalidate masterAudioSignature");

      applySafeDiskHydration(ep, testSeriesId, seriesUploadsDir);
      assert.equal(ep.fullAudioPath, null, "Hydration must NOT re-attach stale master narration after delivery toggle");

      const readiness = inspectEpisodeExportReadiness(testSeriesId, ep, 0);
      assert.equal(readiness.hasVideo, true);
      assert.equal(readiness.hasVoice, true);
      assert.equal(readiness.masterAudioPath, null, "Batch export must discard stale pre-toggle master MP3 and render segments with FFmpeg reverb");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(seriesUploadsDir, { recursive: true, force: true });
    }
  });

  it("8. Single-segment TTS persists both verified voice variants for reuse after reload", async () => {
    const { uploadsDir } = require("../utils/pathUtils");
    const seriesId = `voice_cache_persist_${process.pid}_${Date.now()}`;
    const seriesDir = path.join(uploadsDir, "projects", seriesId);
    const audioDir = path.join(seriesDir, "episodes", "ep_1", "audio");
    const oldVoiceId = "km-KH-PisethNeural";
    const newVoiceId = "km-KH-SreymomNeural";
    const oldAudioFile = `ep_ep_1_seg_56_${oldVoiceId}_voice_old12345.mp3`;
    const newAudioFile = `ep_ep_1_seg_56_${newVoiceId}_voice_new12345.mp3`;
    const oldAudioPath = path.join(audioDir, oldAudioFile);
    const newAudioPath = path.join(audioDir, newAudioFile);
    const segmentText = "សូមសាកល្បង";
    const oldVariant = {
      voiceId: oldVoiceId,
      actualVoiceId: oldVoiceId,
      audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/${oldAudioFile}`,
      audioFile: oldAudioFile,
      audioPath: oldAudioPath,
      audioDurationSec: 1.8,
      speed: "normal",
      appliedSpeed: 1.11,
      autoStretch: true,
      text: segmentText,
      provenanceVerified: true,
    };
    const initialSegment = {
      id: 56,
      segmentId: 56,
      _uid: "uid_56",
      startSec: 8,
      endSec: 10,
      khmer: segmentText,
      khmerText: segmentText,
      voiceId: oldVoiceId,
      khmerVoiceId: oldVoiceId,
      voice: oldVoiceId,
      actualVoiceId: oldVoiceId,
      audioUrl: oldVariant.audioUrl,
      audioFile: oldAudioFile,
      audioPath: oldAudioPath,
      audioDurationSec: 1.8,
      speed: "normal",
      appliedSpeed: 1.11,
      audioOutdated: false,
      ttsStatus: "ready",
      voiceAudioVariants: { [oldVoiceId]: oldVariant },
    };

    fs.mkdirSync(audioDir, { recursive: true });
    fs.writeFileSync(oldAudioPath, Buffer.alloc(512, 0x11));
    await saveSeriesMetadataAsync({
      id: seriesId,
      title: seriesId,
      episodes: [{
        id: "ep_1",
        episodeNumber: 1,
        title: "EP 1",
        scriptData: { segments: [initialSegment] },
      }],
    });

    const { req, res } = createMockReqRes({
      segment: initialSegment,
      voiceId: newVoiceId,
      speed: "normal",
      autoStretch: true,
      interactive: true,
      skipPeerDiskScan: true,
    });

    try {
      await handleSingleSegmentTts(req, res, {
        segment: initialSegment,
        rawBodyVoiceId: newVoiceId,
        rawBodySpeed: "normal",
        rawBodyRate: undefined,
        rawBodyUserCustomSpeed: false,
        hasBodySpeed: true,
        hasBodyRate: false,
        autoStretch: true,
        maxSpeed: 1.35,
        forceRegen: false,
        dirCtx: {
          audioDir,
          cleanName: seriesId,
          cleanSeries: seriesId,
          cleanEpisode: "ep_1",
          isEpisode: true,
        },
        generateSingleSegmentAudio: async (seg) => {
          const newVariant = {
            voiceId: newVoiceId,
            actualVoiceId: newVoiceId,
            audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/${newAudioFile}`,
            audioFile: newAudioFile,
            audioPath: newAudioPath,
            audioDurationSec: 2,
            speed: "normal",
            appliedSpeed: 1.11,
            autoStretch: true,
            text: segmentText,
            provenanceVerified: true,
          };
          return {
            ...seg,
            voiceId: newVoiceId,
            khmerVoiceId: newVoiceId,
            actualVoiceId: newVoiceId,
            audioUrl: newVariant.audioUrl,
            audioFile: newAudioFile,
            audioPath: newAudioPath,
            audioDurationSec: 2,
            ttsStatus: "ready",
            voiceAudioVariants: {
              ...(seg.voiceAudioVariants || {}),
              [newVoiceId]: newVariant,
            },
            _provenanceVerified: true,
          };
        },
      });

      assert.equal(res.statusCode, 200);
      const reloadedEpisode = await readEpisodeMetadataAsync(seriesId, "ep_1", { skipDiskHydration: true });
      const persistedVariants = reloadedEpisode.scriptData.segments[0].voiceAudioVariants;
      assert.equal(persistedVariants[oldVoiceId]?.provenanceVerified, true);
      assert.equal(persistedVariants[newVoiceId]?.provenanceVerified, true);

      const episodeDataPath = path.join(seriesDir, "episodes", "ep_1", "episode-data.json");
      const diskEpisode = JSON.parse(fs.readFileSync(episodeDataPath, "utf8"));
      assert.equal(diskEpisode.scriptData.segments[0].voiceAudioVariants[oldVoiceId]?.provenanceVerified, true);
      assert.equal(diskEpisode.scriptData.segments[0].voiceAudioVariants[newVoiceId]?.provenanceVerified, true);
    } finally {
      fs.rmSync(seriesDir, { recursive: true, force: true });
    }
  });

  it("9. Non-manual single-segment regen honors resolved targetVoice even when pitch_scan gender differs (prevents 502 VOICE_MISMATCH)", async () => {
    const { handleSingleSegmentTts } = require("../routes/audio/ttsSingleSegmentHandler");
    const ttsServiceSrc = fs.readFileSync(path.join(REPO_ROOT, "backend/services/ttsService.js"), "utf8");
    assert.ok(
      ttsServiceSrc.includes("if ((options.forceVoice || options.honorResolvedVoice) && options.voiceId)"),
      "ttsService must honor options.honorResolvedVoice so single-segment text edits never 502 VOICE_MISMATCH"
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd_voice_honor_"));
    let capturedOpts = null;
    try {
      const fakeAudio = path.join(tmpDir, "seg_1.mp3");
      fs.writeFileSync(fakeAudio, Buffer.from("fake-mp3"));
      const req = {
        body: {
          voiceId: "km-KH-SreymomNeural",
          forceVoice: false,
          skipPeerDiskScan: true,
        },
        aborted: false,
        once: () => {},
        removeListener: () => {},
      };
      const res = {
        statusCode: 200,
        body: null,
        writableEnded: false,
        destroyed: false,
        once: () => {},
        removeListener: () => {},
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; this.writableEnded = true; return this; },
      };

      await handleSingleSegmentTts(req, res, {
        segment: {
          id: 1,
          khmerText: "សួស្តីអ្នកទាំងអស់គ្នា",
          gender: "male",
          voiceGender: "male",
          voiceAssignmentSource: "pitch_scan",
          voiceId: "km-KH-SreymomNeural",
        },
        rawBodyVoiceId: "km-KH-SreymomNeural",
        rawBodySpeed: undefined,
        rawBodyRate: undefined,
        rawBodyUserCustomSpeed: false,
        hasBodySpeed: false,
        hasBodyRate: false,
        autoStretch: true,
        maxSpeed: 1.35,
        forceRegen: false,
        dirCtx: {
          audioDir: tmpDir,
          cleanName: "",
          cleanSeries: "",
          cleanEpisode: "",
          isEpisode: false,
        },
        generateSingleSegmentAudio: async (seg, _dir, opts) => {
          capturedOpts = opts;
          return {
            ...seg,
            voiceId: opts.voiceId,
            khmerVoiceId: opts.voiceId,
            actualVoiceId: opts.voiceId,
            audioPath: fakeAudio,
            audioFile: "seg_1.mp3",
            audioUrl: "/uploads/seg_1.mp3",
            audioDurationSec: 1.5,
            ttsStatus: "ready",
            _provenanceVerified: true,
          };
        },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.body?.success, true);
      assert.equal(capturedOpts?.forceVoice, false);
      assert.equal(capturedOpts?.honorResolvedVoice, true);
      assert.equal(capturedOpts?.voiceId, "km-KH-SreymomNeural");
      assert.equal(res.body?.segment?.actualVoiceId, "km-KH-SreymomNeural");
      assert.equal(res.body?.segment?.voiceAssignmentSource, "pitch_scan");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
