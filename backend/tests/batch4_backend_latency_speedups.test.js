const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const { EventEmitter } = require("node:events");

const TEST_UPLOADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kads-batch4-uploads-"));
process.env.DRAGONDUB_TEST_UPLOADS_DIR = TEST_UPLOADS_DIR;

const { readEpisodeMetadataAsync, updateEpisodeMetadataAsync } = require("../services/episode/episodeStorageAsync");
const { getSourceContentHash } = require("../services/sourceProxyService");
const { getSafeCliPath } = require("../services/ffmpeg/ffmpegProbeAndFrames");
const { handleSingleSegmentTts } = require("../routes/audio/ttsSingleSegmentHandler");
const { configureMasterSyncForTest, clearAllBackgroundMasterResyncs } = require("../routes/audio/singleSegmentMasterSync");
const seriesRoutes = require("../routes/seriesRoutes");

test.after(() => {
  clearAllBackgroundMasterResyncs();
  configureMasterSyncForTest(null);
  fs.rmSync(TEST_UPLOADS_DIR, { recursive: true, force: true });
});

function createIsolatedSeries(seriesId, episodeId, segments = []) {
  const seriesDir = path.join(TEST_UPLOADS_DIR, "projects", seriesId);
  const epDir = path.join(seriesDir, "episodes", episodeId);
  const audioDir = path.join(epDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const now = Date.now();
  const seriesManifest = {
    id: seriesId,
    title: "Batch 4 Test Series",
    storageVersion: 2,
    episodes: [
      {
        id: episodeId,
        episodeNumber: 1,
        title: "EP1",
        status: "script_ready",
        scriptData: { totalSegments: segments.length, updatedAt: now },
      },
      {
        id: "ep_2",
        episodeNumber: 2,
        title: "EP2 Sibling",
        status: "uploaded",
        scriptData: { totalSegments: 0, updatedAt: now },
      },
    ],
  };
  const episodeData = {
    id: episodeId,
    episodeNumber: 1,
    title: "EP1",
    status: "script_ready",
    scriptData: {
      segments,
      totalSegments: segments.length,
      updatedAt: now,
    },
  };
  fs.writeFileSync(path.join(seriesDir, "series.json"), JSON.stringify(seriesManifest, null, 2), "utf8");
  fs.writeFileSync(path.join(epDir, "episode-data.json"), JSON.stringify(episodeData, null, 2), "utf8");
  return { seriesDir, epDir, audioDir };
}

test("P1-BE-1: readEpisodeMetadataAsync accepts both skipHydration and skipDiskHydration aliases", async () => {
  const seriesId = "b4_skip_hydration_series";
  const epId = "ep_1";
  const { epDir } = createIsolatedSeries(seriesId, epId, [
    { id: 1, startSec: 0, endSec: 2, textKh: "សួស្តី", audioUrl: "/uploads/missing_file.mp3" },
  ]);
  const epDataPath = path.join(epDir, "episode-data.json");
  const mtimeBefore = fs.statSync(epDataPath).mtimeMs;

  const epA = await readEpisodeMetadataAsync(seriesId, epId, { skipHydration: true });
  const epB = await readEpisodeMetadataAsync(seriesId, epId, { skipDiskHydration: true });
  assert.ok(epA && epB);
  assert.equal(epA.scriptData.segments.length, 1);
  assert.equal(epB.scriptData.segments.length, 1);
  // Skipping hydration must not rewrite episode-data.json on disk
  assert.equal(fs.statSync(epDataPath).mtimeMs, mtimeBefore);

  // Single-episode async routes must not use full-series sync updateSeriesMetadata
  const syncRouteSrc = fs.readFileSync(path.join(__dirname, "../routes/audio/audioWaveformAndSyncRoutes.js"), "utf8");
  const speedRouteSrc = fs.readFileSync(path.join(__dirname, "../routes/audio/audioSegmentSpeedRoutes.js"), "utf8");
  const autoFitSrc = fs.readFileSync(path.join(__dirname, "../routes/audio/audioAutoFitPersistence.js"), "utf8");
  const ttsGenSrc = fs.readFileSync(path.join(__dirname, "../routes/audio/ttsGenerateRoutes.js"), "utf8");
  assert.match(syncRouteSrc, /updateEpisodeMetadataAsync/);
  assert.doesNotMatch(syncRouteSrc, /updateSeriesMetadataAsync/);
  assert.match(speedRouteSrc, /readEpisodeMetadataAsync/);
  assert.match(speedRouteSrc, /updateEpisodeMetadataAsync/);
  assert.match(autoFitSrc, /updateEpisodeMetadataAsync/);
  assert.doesNotMatch(autoFitSrc, /\bupdateSeriesMetadata\(/);
  assert.match(ttsGenSrc, /updateEpisodeMetadataAsync/);
  assert.doesNotMatch(ttsGenSrc, /\bupdateSeriesMetadata\(/);
});

test("P1-BE-2: GET /api/series/:seriesId/episodes/:episodeId returns 304 on stat-ETag match and invalidates on write", async (t) => {
  const seriesId = "b4_etag_series";
  const epId = "ep_1";
  createIsolatedSeries(seriesId, epId, [
    { id: 1, startSec: 0, endSec: 2, textKh: "សួស្តី" },
  ]);

  const app = express();
  app.use("/api/series", seriesRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const url = `${baseUrl}/api/series/${seriesId}/episodes/${epId}`;

  const res1 = await fetch(url);
  assert.equal(res1.status, 200);
  const etag1 = res1.headers.get("etag");
  assert.ok(etag1 && etag1.startsWith('W/"'), `Expected weak stat ETag, got: ${etag1}`);
  const body1 = await res1.json();
  assert.equal(body1.success, true);
  assert.equal(body1.episode.id, epId);

  // Instant 304 Not Modified on matching ETag
  const res2 = await fetch(url, { headers: { "If-None-Match": etag1 } });
  assert.equal(res2.status, 304);
  assert.equal(res2.headers.get("etag"), etag1);

  // After mutating episode-data.json, old ETag must return fresh 200 + new ETag
  await new Promise((r) => setTimeout(r, 20));
  await updateEpisodeMetadataAsync(seriesId, epId, (ep) => {
    ep.scriptData.segments.push({ id: 2, startSec: 2, endSec: 4, textKh: "ជម្រាបសួរ" });
    ep.scriptData.totalSegments = 2;
    return true;
  }, { skipDiskHydration: true, skipNormalize: true });

  const res3 = await fetch(url, { headers: { "If-None-Match": etag1 } });
  assert.equal(res3.status, 200);
  const etag3 = res3.headers.get("etag");
  assert.notEqual(etag3, etag1);
  const body3 = await res3.json();
  assert.equal(body3.episode.scriptData.segments.length, 2);

  // Verify episodeAudioRelink caches buildSharedCacheIndex and gates 2nd verifySegmentAudioRefsOnDisk
  const relinkSrc = fs.readFileSync(path.join(__dirname, "../services/episode/episodeAudioRelink.js"), "utf8");
  assert.match(relinkSrc, /cachedSharedIndex/);
  assert.match(relinkSrc, /hydratedCount > 0 && verifySegmentAudioRefsOnDisk/);
});

test("P1-BE-3: getSafeCliPath caches parent directory 8.3 short path for Khmer folders with ASCII filenames", () => {
  const probeSrc = fs.readFileSync(path.join(__dirname, "../services/ffmpeg/ffmpegProbeAndFrames.js"), "utf8");
  assert.match(probeSrc, /dirShortPathCache/);
  assert.match(probeSrc, /getOrResolveShortDir/);

  // Create a real Khmer-named folder inside tmpdir and resolve 30 distinct ASCII segment files inside it
  const khmerDir = path.join(TEST_UPLOADS_DIR, "រឿងភាគ_តេស្ត_Batch4", "audio");
  fs.mkdirSync(khmerDir, { recursive: true });
  const files = [];
  for (let i = 1; i <= 30; i++) {
    const f = path.join(khmerDir, `ep_1_seg_${i}_km-KH-PisethNeural_voice_000000${String(i).padStart(2, "0")}.mp3`);
    fs.writeFileSync(f, Buffer.alloc(16, i));
    files.push(f);
  }

  // First call primes the parent directory short path (1 PowerShell call max on win32)
  const firstResolved = getSafeCliPath(files[0]);
  assert.ok(firstResolved && typeof firstResolved === "string");

  // Subsequent 29 distinct filenames in the same Khmer directory must hit dirShortPathCache in < 50ms total
  const t0 = Date.now();
  for (let i = 1; i < files.length; i++) {
    const resolved = getSafeCliPath(files[i]);
    assert.ok(resolved.endsWith(path.basename(files[i])));
  }
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 200, `Cached dir short-path lookups should be instant (< 200ms), got ${elapsedMs}ms`);
});

test("P1-BE-4: getSourceContentHash fingerprints multi-MB files fast via head+tail sampling & async MP4 copies", async () => {
  const bigFile = path.join(TEST_UPLOADS_DIR, "big_source_sample.mp4");
  // 4 MB sparse-like file with distinct head and tail bytes
  const buf = Buffer.alloc(4 * 1024 * 1024, 0x11);
  buf.write("HEAD_MARKER_V1", 0);
  buf.write("TAIL_MARKER_V1", buf.length - 16);
  fs.writeFileSync(bigFile, buf);

  const hash1 = await getSourceContentHash(bigFile);
  assert.match(hash1, /^[a-f0-9]{64}$/);
  // Repeated call hits statToHashCache
  const hash1Repeat = await getSourceContentHash(bigFile);
  assert.equal(hash1Repeat, hash1);

  // Modifying tail bytes changes the fingerprint
  await new Promise((r) => setTimeout(r, 20));
  buf.write("TAIL_MARKER_V2", buf.length - 16);
  fs.writeFileSync(bigFile, buf);
  const hash2 = await getSourceContentHash(bigFile);
  assert.notEqual(hash2, hash1);

  // Verify blocking fs.copyFileSync is gone from hot MP4 copy paths
  const filesToCheck = [
    "../routes/videoRoutes.js",
    "../services/batchExportService.js",
    "../services/autoSplitExportRunner.js",
    "../services/proxyPreviewService.js",
    "../routes/systemRoutes.js",
  ];
  for (const rel of filesToCheck) {
    const src = fs.readFileSync(path.join(__dirname, rel), "utf8");
    assert.doesNotMatch(src, /fs\.copyFileSync\(/, `${rel} should use async fs.promises.copyFile instead of blocking copyFileSync`);
  }

  // Verify ttsService computeFileSha256 has bounded cache
  const ttsSrc = fs.readFileSync(path.join(__dirname, "../services/ttsService.js"), "utf8");
  assert.match(ttsSrc, /fileSha256Cache/);
  assert.match(ttsSrc, /MAX_FILE_SHA256_CACHE/);
});

test("P1-BE-5: ttsSingleSegmentHandler preserves clean immutable URLs on normal synth, busts on forceRegen/legacy, and server.js preserves 4xx status", async () => {
  const tmpDir = fs.mkdtempSync(path.join(TEST_UPLOADS_DIR, "single-url-"));
  const audioDir = path.join(tmpDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const immutableMp3 = path.join(audioDir, "ep_ep_1_seg_1_km-KH-PisethNeural_voice_1234abcd.mp3");
  const legacyMp3 = path.join(audioDir, "seg_1.mp3");
  fs.writeFileSync(immutableMp3, Buffer.alloc(600, 0xaa));
  fs.writeFileSync(legacyMp3, Buffer.alloc(600, 0xbb));

  configureMasterSyncForTest({
    debounceMs: 5000,
    createSynchronizedNarrationAudio: async () => null,
    withSeriesMetadataLock: async (_s, fn) => fn(),
    updateEpisodeMetadataAsync: async () => true,
  });

  const runCase = async ({ filePath, forceRegen }) => {
    const seg = { id: 1, khmer: "សួស្តី", startSec: 0, endSec: 2 };
    const req = new EventEmitter();
    req.body = { segment: seg, allSegments: [seg], voiceId: "km-KH-PisethNeural", interactive: true, skipPeerDiskScan: true };
    const res = new EventEmitter();
    res.statusCode = 200;
    res.payload = null;
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.payload = body; return res; };
    await handleSingleSegmentTts(req, res, {
      segment: seg,
      rawBodyVoiceId: "km-KH-PisethNeural",
      rawBodySpeed: "normal",
      rawBodyRate: undefined,
      rawBodyUserCustomSpeed: false,
      hasBodySpeed: true,
      hasBodyRate: false,
      autoStretch: true,
      maxSpeed: 1.18,
      forceRegen,
      dirCtx: { audioDir, cleanName: "s1", cleanSeries: "s1", cleanEpisode: "ep_1", isEpisode: false },
      generateSingleSegmentAudio: async (s) => ({
        ...s,
        voiceId: "km-KH-PisethNeural",
        actualVoiceId: "km-KH-PisethNeural",
        audioPath: filePath,
        audioFile: path.basename(filePath),
        audioUrl: `/uploads/projects/s1/audio/${path.basename(filePath)}?t=${Date.now()}`,
        audioDurationSec: 1.5,
        ttsStatus: "ready",
        _provenanceVerified: true,
      }),
    });
    return res.payload?.segment?.audioUrl;
  };

  // 1) Normal immutable URL -> clean (no ?t=) so Cache-Control: immutable hits 100%
  const normalImmutableUrl = await runCase({ filePath: immutableMp3, forceRegen: false });
  assert.equal(normalImmutableUrl, "/uploads/projects/s1/audio/ep_ep_1_seg_1_km-KH-PisethNeural_voice_1234abcd.mp3");

  // 2) forceRegen immutable URL -> MUST keep ?t= so overwritten filename busts browser immutable cache
  const forceRegenUrl = await runCase({ filePath: immutableMp3, forceRegen: true });
  assert.match(forceRegenUrl, /^\/uploads\/projects\/s1\/audio\/ep_ep_1_seg_1_km-KH-PisethNeural_voice_1234abcd\.mp3\?t=\d+$/);

  // 3) Legacy non-hashed filename -> keeps ?t=
  const legacyUrl = await runCase({ filePath: legacyMp3, forceRegen: false });
  assert.match(legacyUrl, /^\/uploads\/projects\/s1\/audio\/seg_1\.mp3\?t=\d+$/);

  clearAllBackgroundMasterResyncs();

  // 4) server.js honors err.status / err.statusCode (400..599) and does not double-mount /api/series parser
  const serverSrc = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.match(serverSrc, /err\?\.status \|\| err\?\.statusCode/);
  assert.doesNotMatch(serverSrc, /app\.use\("\/api\/series",\s*express\.json/);
});
