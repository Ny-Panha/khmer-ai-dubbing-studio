const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");
const express = require("express");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");

const {
  trimSegmentWindow,
  classifyPitchGender,
  analyzeSegmentPitchPcm,
  isSegmentManualGender,
  applyPitchScanResultToSegment,
} = require("../services/speakerGenderScanService");
const { registerSpeakerGenderScanRoutes } = require("../routes/audio/speakerGenderScanRoutes");
const { persistEpisodeTimelineOperation } = require("../services/episode/episodeTimelineOps");
const { readEpisodeMetadataAsync, saveSeriesMetadataAsync } = require("../services/episodeService");
const { generateSingleSegmentAudio } = require("../services/ttsService");

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const FFMPEG_BIN = ffmpegInstaller.path;

function synthesizeTonePcm(segmentsSpec, sampleRate = 16000) {
  const totalSec = segmentsSpec.reduce((acc, s) => acc + s.durSec, 0);
  const totalSamples = Math.round(totalSec * sampleRate);
  const pcm = new Int16Array(totalSamples);
  let cursor = 0;
  for (const part of segmentsSpec) {
    const len = Math.round(part.durSec * sampleRate);
    const amp = part.amp ?? 0.5;
    for (let i = 0; i < len && cursor + i < totalSamples; i++) {
      let val = 0;
      if (part.type === "tone" && part.freq > 0) {
        const t = i / sampleRate;
        // Voice-like fundamental + 2 harmonics
        val = amp * (0.65 * Math.sin(2 * Math.PI * part.freq * t) +
          0.25 * Math.sin(2 * Math.PI * part.freq * 2 * t) +
          0.10 * Math.sin(2 * Math.PI * part.freq * 3 * t));
      } else if (part.type === "noise") {
        // Deterministic pseudo-random unvoiced noise
        const seed = Math.sin((cursor + i + 1) * 12.9898) * 43758.5453;
        val = amp * ((seed - Math.floor(seed)) * 2 - 1);
      }
      pcm[cursor + i] = Math.max(-32767, Math.min(32767, Math.round(val * 32767)));
    }
    cursor += len;
  }
  return pcm;
}

function findRealVoiceBankSample(voiceFolder) {
  const dir = path.join(ROOT_DIR, "khmer_tts_voice_bank", voiceFolder);
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith(".mp3"))
    .map((f) => ({ file: path.join(dir, f), size: fs.statSync(path.join(dir, f)).size }))
    .filter((x) => x.size >= 14000 && x.size <= 60000)
    .sort((a, b) => b.size - a.size);
  return files.length > 0 ? files[0].file : null;
}

function buildCombinedTestWav(outWavPath, { maleSource = null, femaleSource = null } = {}) {
  const tempDir = fs.dirname ? path.dirname(outWavPath) : path.dirname(outWavPath);
  const maleClip = path.join(tempDir, "clip_male.wav");
  const femaleClip = path.join(tempDir, "clip_female.wav");
  const uncertainClip = path.join(tempDir, "clip_uncertain.wav");

  const makeClip = (srcPath, fallbackFreq, destWav) => {
    const args = srcPath && fs.existsSync(srcPath)
      ? ["-y", "-i", srcPath, "-af", "apad", "-t", "2.4", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", destWav]
      : ["-y", "-f", "lavfi", "-i", `sine=frequency=${fallbackFreq}:sample_rate=16000:duration=2.4`, "-c:a", "pcm_s16le", destWav];
    const res = spawnSync(FFMPEG_BIN, args, { windowsHide: true, encoding: "utf8" });
    assert.equal(res.status, 0, `FFmpeg failed generating ${destWav}: ${res.stderr}`);
  };

  makeClip(maleSource, 125, maleClip);
  makeClip(femaleSource, 235, femaleClip);
  makeClip(null, 167, uncertainClip);

  const concatRes = spawnSync(FFMPEG_BIN, [
    "-y",
    "-i", maleClip,
    "-i", femaleClip,
    "-i", uncertainClip,
    "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]",
    "-map", "[out]",
    "-ar", "16000",
    "-ac", "1",
    "-c:a", "pcm_s16le",
    outWavPath,
  ], { windowsHide: true, encoding: "utf8" });
  assert.equal(concatRes.status, 0, `FFmpeg concat failed: ${concatRes.stderr}`);
}

test("1. Trims 15% from both ends and ignores silent & unvoiced frames", () => {
  const win = trimSegmentWindow(10, 20, 0.15);
  assert.equal(win.startSec, 11.5);
  assert.equal(win.endSec, 18.5);
  assert.equal(win.durationSec, 7);

  // Put 260 Hz (female) ONLY inside the outer 12% edges, and 120 Hz (male) in the middle 76%
  const edgeTrimPcm = synthesizeTonePcm([
    { type: "tone", freq: 260, durSec: 0.24 }, // 0..12% (trimmed off!)
    { type: "tone", freq: 120, durSec: 1.52 }, // 12..88% (kept!)
    { type: "tone", freq: 260, durSec: 0.24 }, // 88..100% (trimmed off!)
  ]);
  const trimRes = analyzeSegmentPitchPcm(edgeTrimPcm, 16000, 0, 2.0);
  assert.equal(trimRes.gender, "male", "Outer 15% edges must be trimmed before F0 measurement");
  assert.ok(trimRes.medianHz >= 115 && trimRes.medianHz <= 125, `Expected ~120 Hz, got ${trimRes.medianHz}`);

  // Pure silence -> uncertain, 0 voiced frames, 0 confidence
  const silentPcm = synthesizeTonePcm([{ type: "silence", durSec: 2.0 }]);
  const silentRes = analyzeSegmentPitchPcm(silentPcm, 16000, 0, 2.0);
  assert.equal(silentRes.gender, "uncertain");
  assert.equal(silentRes.medianHz, null);
  assert.equal(silentRes.voicedFrames, 0);
  assert.equal(silentRes.confidence, 0);

  // Unvoiced white noise -> uncertain
  const noisePcm = synthesizeTonePcm([{ type: "noise", durSec: 2.0, amp: 0.3 }]);
  const noiseRes = analyzeSegmentPitchPcm(noisePcm, 16000, 0, 2.0);
  assert.equal(noiseRes.gender, "uncertain");
});

test("2. Exact classification thresholds (<160 male, >175 female, 160-175 uncertain) & confidence formula", () => {
  const clearMale = classifyPitchGender(120, 60, 80);
  const borderMale = classifyPitchGender(155, 60, 80);
  const edgeLowUncertain = classifyPitchGender(160, 60, 80);
  const midUncertain = classifyPitchGender(167.5, 60, 80);
  const edgeHighUncertain = classifyPitchGender(175, 60, 80);
  const borderFemale = classifyPitchGender(180, 60, 80);
  const clearFemale = classifyPitchGender(230, 60, 80);
  const lowVoicedMale = classifyPitchGender(120, 12, 80);

  assert.equal(clearMale.gender, "male");
  assert.equal(clearMale.voiceId, "km-KH-PisethNeural");
  assert.equal(borderMale.gender, "male");
  assert.ok(clearMale.confidence > borderMale.confidence, "Confidence must increase with distance from 160 Hz threshold");
  assert.ok(clearMale.confidence > lowVoicedMale.confidence, "Confidence must increase with voiced-frame ratio");

  for (const unc of [edgeLowUncertain, midUncertain, edgeHighUncertain]) {
    assert.equal(unc.gender, "uncertain", `F0=${unc.medianHz} Hz must be uncertain`);
    assert.equal(unc.voiceId, null, "Uncertain segments must never silently guess a voice");
    assert.ok(unc.confidence <= 0.35, "Uncertain confidence must stay low");
  }

  assert.equal(borderFemale.gender, "female");
  assert.equal(borderFemale.voiceId, "km-KH-SreymomNeural");
  assert.equal(clearFemale.gender, "female");
  assert.ok(clearFemale.confidence > borderFemale.confidence, "Confidence must increase with distance from 175 Hz threshold");
});

test("3. Known male cue, known female cue, uncertain cue, and manual toggle surviving re-scan (isolated HTTP API)", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gender_scan_api_test_"));
  const projectsDir = path.join(tempRoot, "projects");
  const seriesId = "series_pitch_verify";
  const episodeId = "ep_1";
  const epVideoDir = path.join(projectsDir, seriesId, "episodes", episodeId, "video");
  fs.mkdirSync(epVideoDir, { recursive: true });

  const testWavPath = path.join(epVideoDir, "ep_1_source.wav");
  const realMaleSample = findRealVoiceBankSample("km-KH-PisethNeural");
  const realFemaleSample = findRealVoiceBankSample("km-KH-SreymomNeural");
  buildCombinedTestWav(testWavPath, { maleSource: realMaleSample, femaleSource: realFemaleSample });

  const initialSeries = {
    id: seriesId,
    title: "Pitch Scan Verify",
    episodes: [
      {
        id: episodeId,
        episodeNumber: 1,
        title: "EP 1",
        sourceVideoPath: testWavPath,
        video: { videoPath: testWavPath, fileName: "ep_1_source.wav" },
        scriptData: {
          updatedAt: 1000,
          segments: [
            { id: "cue_male", startSec: 0.0, endSec: 2.4, textZh: "我来了", textKh: "ខ្ញុំមកដល់ហើយ" },
            { id: "cue_female", startSec: 2.4, endSec: 4.8, textZh: "你是谁", textKh: "តើអ្នកជានរណា?" },
            { id: "cue_uncertain", startSec: 4.8, endSec: 7.2, textZh: "等一下", textKh: "ចាំបន្តិច" },
          ],
        },
      },
    ],
  };

  await saveSeriesMetadataAsync(initialSeries, { projectsDir });

  const app = express();
  app.use(express.json());
  const apiRouter = express.Router();
  registerSpeakerGenderScanRoutes(apiRouter, { projectsDir });
  app.use("/api", apiRouter);

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Run 1: Initial user-clicked scan
    const scanRes1 = await fetch(`${baseUrl}/api/audio/speaker-gender-scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seriesId, episodeId }),
    });
    assert.equal(scanRes1.status, 200);
    const body1 = await scanRes1.json();
    assert.equal(body1.success, true);
    assert.equal(body1.cancelled, false);
    assert.equal(body1.summary.maleCount, 1);
    assert.equal(body1.summary.femaleCount, 1);
    assert.equal(body1.summary.uncertainCount, 1);

    const [maleCue, femaleCue, uncertainCue] = body1.segments;
    console.log("[VERIFY] Known Male Cue:", { id: maleCue.id, medianHz: maleCue.medianHz, gender: maleCue.gender, confidence: maleCue.confidence, voiceId: maleCue.voiceId, genderSource: maleCue.genderSource });
    console.log("[VERIFY] Known Female Cue:", { id: femaleCue.id, medianHz: femaleCue.medianHz, gender: femaleCue.gender, confidence: femaleCue.confidence, voiceId: femaleCue.voiceId, genderSource: femaleCue.genderSource });
    console.log("[VERIFY] Uncertain Cue:", { id: uncertainCue.id, medianHz: uncertainCue.medianHz, gender: uncertainCue.gender, confidence: uncertainCue.confidence, voiceId: uncertainCue.voiceId, genderSource: uncertainCue.genderSource });

    assert.equal(maleCue.gender, "male");
    assert.equal(maleCue.voiceId, "km-KH-PisethNeural");
    assert.equal(maleCue.genderSource, "auto");
    assert.ok(maleCue.medianHz < 160, `Known male cue medianHz (${maleCue.medianHz}) must be < 160 Hz`);
    assert.ok(maleCue.confidence > 0 && maleCue.confidence <= 1);

    assert.equal(femaleCue.gender, "female");
    assert.equal(femaleCue.voiceId, "km-KH-SreymomNeural");
    assert.equal(femaleCue.genderSource, "auto");
    assert.ok(femaleCue.medianHz > 175, `Known female cue medianHz (${femaleCue.medianHz}) must be > 175 Hz`);
    assert.ok(femaleCue.confidence > 0 && femaleCue.confidence <= 1);

    assert.equal(uncertainCue.gender, "uncertain");
    assert.equal(uncertainCue.genderSource, "auto");
    assert.ok(uncertainCue.medianHz >= 160 && uncertainCue.medianHz <= 175);
    assert.equal(uncertainCue.voiceId, undefined, "Uncertain cue must not silently assign a voice");

    // Manual toggle on Male cue -> switch to Female & lock as manual via frontend helper + timeline patch
    const genderUtils = await import(
      pathToFileURL(path.join(ROOT_DIR, "frontend/src/utils/speakerGenderUtils.js")).href
    );
    const manualPatch = genderUtils.buildManualGenderTogglePatch(maleCue);
    assert.equal(manualPatch.gender, "female");
    assert.equal(manualPatch.voiceId, "km-KH-SreymomNeural");
    assert.equal(manualPatch.genderSource, "manual");
    assert.equal(manualPatch.userOverridden, true);

    await persistEpisodeTimelineOperation({
      seriesId,
      episodeId,
      operation: "patch_segment",
      segmentId: maleCue.id,
      segmentIndex: 0,
      patch: manualPatch,
      projectsDir,
    });

    // Run 2: Re-scan must NEVER overwrite the manual segment!
    const scanRes2 = await fetch(`${baseUrl}/api/audio/speaker-gender-scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seriesId, episodeId }),
    });
    assert.equal(scanRes2.status, 200);
    const body2 = await scanRes2.json();
    assert.equal(body2.summary.skippedManualCount, 1);

    const diskEp = await readEpisodeMetadataAsync(seriesId, episodeId, { projectsDir, skipDiskHydration: true });
    const persistedCue0 = diskEp.scriptData.segments[0];
    assert.equal(persistedCue0.gender, "female", "Manual toggle must survive re-scan");
    assert.equal(persistedCue0.voiceId, "km-KH-SreymomNeural", "Manual voice must survive re-scan");
    assert.equal(persistedCue0.genderSource, "manual", "Manual lock must survive re-scan");
    assert.equal(isSegmentManualGender(persistedCue0), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("4. Stop endpoint aborts an active scan cleanly without overwriting saved segments", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gender_scan_stop_test_"));
  const projectsDir = path.join(tempRoot, "projects");
  const seriesId = "series_stop_test";
  const episodeId = "ep_1";
  const epVideoDir = path.join(projectsDir, seriesId, "episodes", episodeId, "video");
  fs.mkdirSync(epVideoDir, { recursive: true });
  const dummyVideo = path.join(epVideoDir, "ep_1_source.wav");
  fs.writeFileSync(dummyVideo, Buffer.alloc(128, 0));

  await saveSeriesMetadataAsync({
    id: seriesId,
    title: "Stop Test",
    episodes: [
      {
        id: episodeId,
        episodeNumber: 1,
        sourceVideoPath: dummyVideo,
        scriptData: {
          updatedAt: 1000,
          segments: [{ id: 1, startSec: 0, endSec: 2, gender: "male", voiceId: "km-KH-PisethNeural" }],
        },
      },
    ],
  }, { projectsDir });

  let scanStartedResolve;
  const scanStarted = new Promise((r) => { scanStartedResolve = r; });

  const slowScanner = async ({ segments, onProgress, signal }) => {
    onProgress?.({ stage: "scanning", current: 0, total: segments.length, percent: 25, message: "Scanning..." });
    scanStartedResolve();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 10000);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      }, { once: true });
    });
    return { segments, summary: { total: segments.length, cancelled: false } };
  };

  const app = express();
  app.use(express.json());
  const apiRouter = express.Router();
  registerSpeakerGenderScanRoutes(apiRouter, { projectsDir, scannerFn: slowScanner });
  app.use("/api", apiRouter);

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const startPromise = fetch(`${baseUrl}/api/audio/speaker-gender-scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seriesId, episodeId }),
    }).then((r) => r.json());

    await scanStarted;

    const progRes = await fetch(`${baseUrl}/api/audio/speaker-gender-scan/progress?seriesId=${seriesId}&episodeId=${episodeId}`);
    const prog = await progRes.json();
    assert.equal(prog.isRunning, true);
    assert.equal(prog.percent, 25);

    const stopRes = await fetch(`${baseUrl}/api/audio/speaker-gender-scan/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seriesId, episodeId }),
    });
    const stopBody = await stopRes.json();
    assert.equal(stopBody.success, true);
    assert.equal(stopBody.stopped, true);

    const finalBody = await startPromise;
    assert.equal(finalBody.success, true);
    assert.equal(finalBody.cancelled, true);

    const diskEp = await readEpisodeMetadataAsync(seriesId, episodeId, { projectsDir, skipDiskHydration: true });
    assert.equal(diskEp.scriptData.segments[0].gender, "male");
    assert.equal(diskEp.scriptData.segments[0].genderSource, undefined, "Cancelled scan must not mutate disk");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("5. Voice generation uses pitch-scanned segment gender to pick Piseth / Sreymom", async () => {
  // Verify ttsService resolution honors genderSource='auto' male/female even over stale speakerRegistry
  const ttsSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/ttsService.js"), "utf8");
  assert.match(ttsSrc, /isPitchScanGender/);
  assert.match(ttsSrc, /segment\.genderSource === "manual"/);
  assert.match(ttsSrc, /knownSegGender === "female" \? "km-KH-SreymomNeural" : "km-KH-PisethNeural"/);

  // Also test applyPitchScanResultToSegment directly for voiceId mapping
  const maleApplied = applyPitchScanResultToSegment(
    { id: 1, startSec: 0, endSec: 2, voiceId: "km-KH-SreymomNeural", audioUrl: "/uploads/a.mp3", ttsStatus: "ready" },
    classifyPitchGender(122, 50, 70)
  );
  assert.equal(maleApplied.segment.gender, "male");
  assert.equal(maleApplied.segment.voiceId, "km-KH-PisethNeural");
  assert.equal(maleApplied.segment.audioOutdated, true);
  assert.equal(maleApplied.segment.ttsStatus, "outdated");

  const femaleApplied = applyPitchScanResultToSegment(
    { id: 2, startSec: 2, endSec: 4, voiceId: "km-KH-PisethNeural" },
    classifyPitchGender(228, 50, 70)
  );
  assert.equal(femaleApplied.segment.gender, "female");
  assert.equal(femaleApplied.segment.voiceId, "km-KH-SreymomNeural");

  // Confirm manual segment is skipped cleanly even in unit helper
  const lockedSeg = { id: 3, gender: "female", voiceId: "km-KH-SreymomNeural", genderSource: "manual" };
  const skipped = applyPitchScanResultToSegment(lockedSeg, classifyPitchGender(115, 60, 70));
  assert.equal(skipped.skippedManual, true);
  assert.equal(skipped.segment.gender, "female");
  assert.equal(skipped.segment.voiceId, "km-KH-SreymomNeural");
  assert.equal(typeof generateSingleSegmentAudio, "function");
});

test("6. Frontend UI & helpers: never auto-runs, exposes Scan boy/girl + Stop + badges + Uncertain filter", async () => {
  const genderUtils = await import(
    pathToFileURL(path.join(ROOT_DIR, "frontend/src/utils/speakerGenderUtils.js")).href
  );

  const maleBadge = genderUtils.resolveSegmentGenderBadgeState({
    gender: "male",
    medianHz: 124.4,
    confidence: 0.88,
    genderSource: "auto",
  });
  assert.equal(maleBadge.gender, "male");
  assert.equal(maleBadge.medianHz, 124);
  assert.equal(maleBadge.confidencePct, 88);
  assert.equal(maleBadge.isManual, false);
  assert.equal(maleBadge.isUncertain, false);

  const uncertainBadge = genderUtils.resolveSegmentGenderBadgeState({
    gender: "uncertain",
    medianHz: 168.2,
    confidence: 0.24,
    genderSource: "auto",
  });
  assert.equal(uncertainBadge.gender, "uncertain");
  assert.equal(uncertainBadge.isUncertain, true);
  assert.equal(uncertainBadge.medianHz, 168);
  assert.equal(uncertainBadge.confidencePct, 24);
  assert.equal(uncertainBadge.voiceId, null);

  const summary = genderUtils.summarizeEpisodeGenderScan([
    { gender: "male", genderSource: "auto" },
    { gender: "female", genderSource: "manual" },
    { gender: "uncertain", medianHz: 166, genderSource: "auto" },
  ]);
  assert.deepEqual(summary, { total: 3, scanned: 3, male: 1, female: 1, uncertain: 1, manual: 1 });

  const scanBarSrc = fs.readFileSync(
    path.join(ROOT_DIR, "frontend/src/components/media/SpeakerGenderScanBar.jsx"),
    "utf8"
  );
  assert.match(scanBarSrc, /Scan boy\/girl/);
  assert.match(scanBarSrc, /btn-scan-boy-girl/);
  assert.match(scanBarSrc, /btn-stop-scan-boy-girl/);
  assert.match(scanBarSrc, /gender-scan-progress/);
  // Ensure useEffect NEVER auto-runs scanSpeakerGenderApi
  const effectBlocks = scanBarSrc.match(/useEffect\([\s\S]*?\}\s*,\s*\[[^\]]*\]\)/g) || [];
  for (const block of effectBlocks) {
    assert.doesNotMatch(block, /scanSpeakerGenderApi|handleStartScan/, "Scan boy/girl must NEVER auto-run inside useEffect");
  }

  const scriptReviewSrc = fs.readFileSync(
    path.join(ROOT_DIR, "frontend/src/components/media/ScriptReviewTab.jsx"),
    "utf8"
  );
  assert.match(scriptReviewSrc, /SpeakerGenderScanBar/);
  assert.match(scriptReviewSrc, /segment-pitch-hz/);
  assert.match(scriptReviewSrc, /segment-pitch-confidence/);
  assert.match(scriptReviewSrc, /segment-gender-manual-lock/);
  assert.match(scriptReviewSrc, /mode: 'uncertain'/);
  assert.match(scriptReviewSrc, /uncertain-segments-callout/);
});

test("7. Script Fast scans the last chunk of two-hour audio without visual calls", async (t) => {
  const { generateChunkPlan } = require("../services/pipeline/chunkOrchestrator");
  const { applyFastVoiceEvidence } = require("../services/pipeline/fastScriptVoice");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dragondub-long-pitch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wav = path.join(dir, "voices.wav");
  buildCombinedTestWav(wav);
  const media = path.join(dir, "long.flac");
  const encode = spawnSync(FFMPEG_BIN, [
    "-v", "error", "-f", "lavfi", "-t", "7192.8", "-i", "anullsrc=r=16000:cl=mono",
    "-i", wav, "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1", "-c:a", "flac", media,
  ], { windowsHide: true });
  assert.equal(encode.status, 0, String(encode.stderr));
  const last = generateChunkPlan(7200).at(-1);
  const { enrichAndIdentifySpeakers } = require("../services/pipeline/pipelineTailRunner");
  const { GENERATION_MODES } = require("../services/pipeline/pipelineTypes");

  let geminiCalls = 0;
  const mockClient = {
    models: {
      generateContent: async () => {
        geminiCalls += 1;
        throw new Error("Visual SpeakerID must NOT call Gemini in Script Fast");
      },
    },
  };

  const logs = [];
  const res = await enrichAndIdentifySpeakers({
    cues: [
      { id: 1, startSec: 7193, endSec: 7195, chineseText: "你好" },
      { id: 2, startSec: 7195.4, endSec: 7197.4, chineseText: "你是谁" },
      { id: 3, startSec: 7198, endSec: 7199.8, chineseText: "再见" },
    ],
    videoPath: media, startOffsetSec: last.startSec, durationSec: last.durationSec,
    aiClient: mockClient,
    mode: GENERATION_MODES.FAST_OCR,
    effectiveMode: GENERATION_MODES.FAST_OCR,
    onSpeakerLog: (msg) => logs.push(msg),
  });

  assert.equal(geminiCalls, 0, "Script Fast must make 0 Gemini visual SpeakerID calls");
  assert.equal(res.speakerIdentificationCalls, 0);
  assert.equal(res.speakerIdMs, 0);
  const [male, female, uncertain] = res.cues.map(applyFastVoiceEvidence);
  assert.equal(male.voiceId, "km-KH-PisethNeural");
  assert.equal(female.voiceId, "km-KH-SreymomNeural");
  assert.equal(uncertain.speakerReviewNeeded, true);
  assert.ok(logs.some(m => m.includes("pitch")));
});

test("8. Script Fast Stage 6 uses gemini-3.5-flash-lite first (no 20-RPD Flash cooldown stall)", async () => {
  const { generateModeSpecificScript } = require("../services/pipeline/stages/stage6_generateModeSpecificScript");
  const { buildStage6OrderedModels, STAGE6_CASCADE_MODELS } = require("../services/pipeline/stages/stage6PromptAndConsistency");
  const { GENERATION_MODES } = require("../services/pipeline/pipelineTypes");

  const liteOrdered = buildStage6OrderedModels("gemini-3.5-flash-lite", STAGE6_CASCADE_MODELS, null, null, [], { preferFlashLite: true });
  assert.equal(liteOrdered[0], "gemini-3.5-flash-lite", "preferFlashLite must put gemini-3.5-flash-lite first");
  assert.ok(liteOrdered.indexOf("gemini-3.5-flash-lite") < liteOrdered.indexOf("gemini-3.5-flash"));

  const attempted = [];
  const res = await generateModeSpecificScript({
    mode: GENERATION_MODES.MODE_A_DIALOGUE,
    generationMode: GENERATION_MODES.FAST_OCR,
    reconciledSegments: [
      { id: 1, segmentId: 1, sourceCueId: "cue_1", startSec: 0.5, endSec: 2.5, duration: 2.0, originalChineseText: "快点过来" },
    ],
    durationSec: 5,
    aiClient: {
      models: {
        generateContent: async ({ model }) => {
          attempted.push(model);
          return {
            text: JSON.stringify({
              summary: "សង្ខេប",
              detectedGenre: "modern",
              segments: [{ index: 1, speaker: "តួអង្គ", gender: "male", khmerText: "ប្រញាប់មកទីនេះ!" }],
            }),
          };
        },
      },
    },
    modelName: "gemini-3.5-flash-lite",
    useTranslationCache: false,
    retryDelayMs: 0,
  });

  assert.deepEqual(attempted, ["gemini-3.5-flash-lite"], "Script Fast must translate directly on gemini-3.5-flash-lite first");
  assert.equal(res.scriptSegments[0].khmerTranslatedText, "ប្រញាប់មកទីនេះ!");
});

