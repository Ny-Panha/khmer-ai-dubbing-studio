const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFileSync } = require("node:child_process");
const express = require("express");
const audioRoutes = require("../routes/audioRoutes");
const { uploadsDir } = require("../utils/pathUtils");
const { FFMPEG_PATH } = require("../services/ffmpeg/ffmpegProbeAndFrames");
const { renderSlotAudio } = require("../services/ffmpeg/autoFitSlotAudio");
const { writeAudioProvenance, verifyAudioFileProvenance, computeTextSha256 } = require("../services/ttsService");
const { readEpisodeMetadataAsync, buildSeriesSummary } = require("../services/episodeService");
const { autoShortenOverflowingSegments } = require("../services/pipeline/stages/stage9_generateSegmentTTS");

function makePaddedSpeechMp3(outPath, { leadSilenceSec = 0.045, speechSec = 0.69, tailSilenceSec = 0.060 } = {}) {
  const parts = [];
  const inputs = [];
  if (leadSilenceSec > 0) {
    inputs.push("-f", "lavfi", "-i", `anullsrc=r=44100:cl=stereo:d=${leadSilenceSec}`);
    parts.push(`[${parts.length}:a]`);
  }
  inputs.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=44100:duration=${speechSec}`);
  parts.push(`[${parts.length}:a]`);
  if (tailSilenceSec > 0) {
    inputs.push("-f", "lavfi", "-i", `anullsrc=r=44100:cl=stereo:d=${tailSilenceSec}`);
    parts.push(`[${parts.length}:a]`);
  }
  const filter = `${parts.join("")}concat=n=${parts.length}:v=0:a=1[a]`;
  execFileSync(
    FFMPEG_PATH,
    [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
      ...inputs,
      "-filter_complex", filter,
      "-map", "[a]",
      "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-q:a", "2",
      outPath,
    ],
    { windowsHide: true }
  );
}

test("Generate Voice tightens excess outer silence padding on overflowing short cues and publishes verified master", async (t) => {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use("/api", audioRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  const seriesId = `series_tight_trim_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, "projects", seriesId);
  const epAudioDir = path.join(seriesDir, "episodes", "ep_5", "audio");
  fs.mkdirSync(epAudioDir, { recursive: true });
  t.after(() => {
    server.close();
    fs.rmSync(seriesDir, { recursive: true, force: true });
  });

  // 45ms lead + 690ms tone + 60ms tail = ~795ms -> at 1.25x = ~636ms > 600ms slot (like EP5 #10)
  // Even with userOverridden: true (manual voice switch), tight outer-silence trim recovers it without editing text.
  const p10 = path.join(epAudioDir, "ep_ep_5_seg_10_km-KH-PisethNeural_voice_test10.mp3");
  const p11 = path.join(epAudioDir, "ep_ep_5_seg_11_km-KH-SreymomNeural_voice_test11.mp3");
  makePaddedSpeechMp3(p10, { leadSilenceSec: 0.045, speechSec: 0.69, tailSilenceSec: 0.060 });
  makePaddedSpeechMp3(p11, { leadSilenceSec: 0.045, speechSec: 0.50, tailSilenceSec: 0.060 });
  const origP10Bytes = fs.readFileSync(p10);

  const meta10 = writeAudioProvenance(p10, { text: "មកជួយផង", voiceId: "km-KH-PisethNeural", appliedSpeed: 1 });
  const meta11 = writeAudioProvenance(p11, { text: "បានហើយ", voiceId: "km-KH-SreymomNeural", appliedSpeed: 1 });

  const segments = [
    {
      id: 10, startSec: 16.6, endSec: 17.2,
      khmer: "មកជួយផង", khmerText: "មកជួយផង", khmerTranslatedText: "មកជួយផង",
      voiceId: "km-KH-PisethNeural", gender: "male", userOverridden: true,
      audioPath: p10, audioFile: path.basename(p10),
      audioUrl: `/uploads/projects/${seriesId}/episodes/ep_5/audio/${path.basename(p10)}`,
      textHash: meta10.textHash, ttsStatus: "ready",
    },
    {
      id: 11, startSec: 17.2, endSec: 18.0,
      khmer: "បានហើយ", khmerText: "បានហើយ", khmerTranslatedText: "បានហើយ",
      voiceId: "km-KH-SreymomNeural", gender: "female",
      audioPath: p11, audioFile: path.basename(p11),
      audioUrl: `/uploads/projects/${seriesId}/episodes/ep_5/audio/${path.basename(p11)}`,
      textHash: meta11.textHash, ttsStatus: "ready",
    },
  ];
  fs.writeFileSync(path.join(seriesDir, "series.json"), JSON.stringify({ id: seriesId, episodes: [{ id: "ep_5", episodeNumber: 5 }] }));
  fs.writeFileSync(path.join(seriesDir, "episodes", "ep_5", "episode-data.json"), JSON.stringify({ id: "ep_5", scriptData: { segments, updatedAt: 1 } }));

  const res = await fetch(`http://127.0.0.1:${port}/api/generate-audio`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seriesId, episodeId: "ep_5", segments, fitScriptSlots: true, disableAiAutoShorten: true }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true, data.summaryMessage || data.error);
  assert.equal(data.reviewNeeded, false);
  assert.equal(data.tooLongCount, 0);
  assert.equal(data.remainingOverlapsCount, 0);
  assert.ok(data.fullAudioUrl && data.fullAudioUrl.includes("slotVerified=1"));
  assert.ok(fs.existsSync(data.fullAudioPath));

  const s10 = data.segments[0];
  assert.equal(s10.autoFitStatus, "fit");
  assert.equal(s10.autoFitTightTrimmed, true);
  assert.equal(s10.khmerText, "មកជួយផង");
  assert.equal(s10.voiceId, "km-KH-PisethNeural");
  assert.ok(s10.speed <= 1.25 + 1e-9);
  assert.notEqual(s10.audioPath, p10, "Must save tight variant separately without mutating source file");
  assert.deepEqual(fs.readFileSync(p10), origP10Bytes, "Original MP3 must remain untouched");

  // Tight variant provenance must pass strict verification on reload (no needless re-TTS)
  const provCheck = verifyAudioFileProvenance(s10.audioPath, {
    voiceId: "km-KH-PisethNeural",
    textHash: computeTextSha256("មកជួយផង"),
    pitch: "+0Hz",
    deliveryType: "out_loud",
  });
  assert.equal(provCheck.valid, true, `Expected valid provenance, got ${provCheck.reason}`);

  // Independent decoded-PCM verification must pass with 0 blocked rows
  const verified = await renderSlotAudio(data.segments);
  assert.equal(verified.blocked, false);
  assert.deepEqual(verified.rows.map((r) => r.reasons), [[], []]);

  const saved = await readEpisodeMetadataAsync(seriesId, "ep_5", { skipDiskHydration: true });
  assert.equal(saved.scriptData.autoFitted, true);
  assert.equal(saved.scriptData.segments[0].autoFitTightTrimmed, true);
  const summary = buildSeriesSummary({ id: seriesId, episodes: [saved] }).episodes[0];
  assert.equal(summary.summaryStats.src, undefined);
  assert.equal(summary.summaryStats.sr, undefined);
});

test("Genuinely overflowing speech stays reviewNeeded and exposes cue IDs in progress + summaryStats", async (t) => {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use("/api", audioRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  const seriesId = `series_real_overflow_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, "projects", seriesId);
  const epAudioDir = path.join(seriesDir, "episodes", "ep_22", "audio");
  fs.mkdirSync(epAudioDir, { recursive: true });
  t.after(() => {
    server.close();
    fs.rmSync(seriesDir, { recursive: true, force: true });
  });

  // 1.15s continuous tone (no outer silence) in 0.54s slot -> cannot fit at 1.25x even after tight trim
  const p21 = path.join(epAudioDir, "ep_ep_22_seg_21_km-KH-SreymomNeural_voice_long21.mp3");
  makePaddedSpeechMp3(p21, { leadSilenceSec: 0, speechSec: 1.15, tailSilenceSec: 0 });
  const meta21 = writeAudioProvenance(p21, { text: "អញទៅវាំងឥឡូវនេះហើយ", voiceId: "km-KH-SreymomNeural", appliedSpeed: 1 });

  const segments = [
    {
      id: 21, startSec: 38.37, endSec: 38.91,
      khmer: "អញទៅវាំងឥឡូវនេះហើយ", khmerText: "អញទៅវាំងឥឡូវនេះហើយ",
      voiceId: "km-KH-SreymomNeural", gender: "female",
      audioPath: p21, audioFile: path.basename(p21),
      audioUrl: `/uploads/projects/${seriesId}/episodes/ep_22/audio/${path.basename(p21)}`,
      textHash: meta21.textHash, ttsStatus: "ready",
    },
  ];
  fs.writeFileSync(path.join(seriesDir, "series.json"), JSON.stringify({ id: seriesId, episodes: [{ id: "ep_22", episodeNumber: 22 }] }));
  fs.writeFileSync(path.join(seriesDir, "episodes", "ep_22", "episode-data.json"), JSON.stringify({ id: "ep_22", scriptData: { segments, updatedAt: 1 } }));

  const res = await fetch(`http://127.0.0.1:${port}/api/generate-audio`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seriesId, episodeId: "ep_22", segments, fitScriptSlots: true, disableAiAutoShorten: true }),
  });
  const data = await res.json();
  assert.equal(data.success, false);
  assert.equal(data.reviewNeeded, true);
  assert.equal(data.failedCount, 0);
  assert.equal(data.fullAudioUrl, null);
  assert.deepEqual(data.reviewCues, [{ id: 21, reasons: ["past_slot"] }]);

  const progRes = await fetch(`http://127.0.0.1:${port}/api/tts/progress?seriesId=${seriesId}&episodeId=ep_22&total=1`);
  const prog = await progRes.json();
  assert.equal(prog.reviewNeeded, true);
  assert.equal(prog.stage, "review");
  assert.match(prog.message, /#21 past_slot/);

  const saved = await readEpisodeMetadataAsync(seriesId, "ep_22", { skipDiskHydration: true });
  const summary = buildSeriesSummary({ id: seriesId, episodes: [saved] }).episodes[0];
  assert.equal(summary.summaryStats.src, 1);
  assert.deepEqual(summary.summaryStats.sr, [21]);
});

test("autoShortenOverflowingSegments skips punctuation-only no-op rewrites like 'ឆ្កួតមែន' -> 'ឆ្កួតមែន!'", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shorten-punct-noop-"));
  try {
    let synthCalls = 0;
    const mockAi = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({ segments: [{ index: 1, segmentId: 11, khmerText: "ឆ្កួតមែន!" }] }),
        }),
      },
    };
    const res = await autoShortenOverflowingSegments({
      audioDir: tmpDir,
      aiClient: mockAi,
      maxOverflowThresholdSec: 0,
      ttsOptions: { compareBaseDur: true, autoStretch: false },
      segments: [
        {
          id: 11, startSec: 12.6, endSec: 13.19, availableSlotDuration: 0.59,
          khmerText: "ឆ្កួតមែន", voiceId: "km-KH-SreymomNeural",
          baseAudioDurationSec: 0.78, finalAudioDuration: 0.62, ttsStatus: "ready",
        },
      ],
      generateSingleFn: async () => {
        synthCalls += 1;
        return {};
      },
    });
    assert.equal(synthCalls, 0);
    assert.equal(res.shortenedCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Runner review classification distinguishes slot-overflow review from missing-TTS Re-TTS", async () => {
  const {
    classifyVoiceReviewResult,
    formatRunnerReviewLog,
    resolveRunnerReviewSummaryLabel,
    createStepResult,
    STEP_STATUS,
  } = await import("../../frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js");

  const slotOnlyRes = createStepResult({
    status: STEP_STATUS.REVIEW_NEEDED,
    error: "Voice needs review: #10 past_slot, #12 past_slot, #16 past_slot",
    data: {
      placementChecked: true,
      reviewNeeded: true,
      failedCount: 0,
      tooLongCount: 3,
      reviewCues: [
        { id: 10, reasons: ["past_slot"] },
        { id: 12, reasons: ["past_slot"] },
        { id: 16, reasons: ["past_slot"] },
      ],
      summaryMessage: "Voice needs review: #10 past_slot, #12 past_slot, #16 past_slot",
    },
  });
  const slotClass = classifyVoiceReviewResult(slotOnlyRes);
  assert.equal(slotClass.kind, "slot_review");
  const slotLog = formatRunnerReviewLog("voice", "EP5", slotOnlyRes);
  assert.doesNotMatch(slotLog, /Re-TTS ឃ្លាដែលខ្វះ/);
  assert.match(slotLog, /ពិនិត្យសំឡេងលើស slot/);
  assert.match(slotLog, /#10 past_slot/);
  assert.equal(resolveRunnerReviewSummaryLabel("voice", new Set(["slot_review"])), "ពិនិត្យសំឡេងលើស slot");

  const missingTtsRes = createStepResult({
    status: STEP_STATUS.REVIEW_NEEDED,
    error: "2 segments failed TTS synthesis",
    data: { failedCount: 2 },
  });
  const missingClass = classifyVoiceReviewResult(missingTtsRes);
  assert.equal(missingClass.kind, "missing_tts");
  const missingLog = formatRunnerReviewLog("voice", "EP9", missingTtsRes);
  assert.match(missingLog, /Re-TTS ឃ្លាដែលខ្វះ/);
  assert.match(missingLog, /2 ឃ្លាបរាជ័យ/);
  assert.equal(resolveRunnerReviewSummaryLabel("voice", new Set(["missing_tts"])), "Re-TTS ឃ្លាដែលខ្វះ");

  const mixedRes = createStepResult({
    status: STEP_STATUS.REVIEW_NEEDED,
    data: { failedCount: 1, tooLongCount: 1, reviewCues: [{ id: 8, reasons: ["past_slot"] }] },
  });
  assert.equal(classifyVoiceReviewResult(mixedRes).kind, "mixed");
  assert.equal(resolveRunnerReviewSummaryLabel("voice", new Set(["slot_review", "missing_tts"])), "Re-TTS ឃ្លាខ្វះ / ពិនិត្យឃ្លាលើស slot");

  // Guard DubbingRunnerContext against hardcoded misleading Re-TTS message
  const ctxSrc = fs.readFileSync(path.join(__dirname, "../../frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx"), "utf8");
  assert.doesNotMatch(ctxSrc, /stepType === 'voice'\s*\?\s*'Re-TTS ឃ្លាដែលខ្វះ'/);
  assert.match(ctxSrc, /formatRunnerReviewLog\(/);
  assert.match(ctxSrc, /resolveRunnerReviewSummaryLabel\(/);
});
