"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");

const {
  isPureNonSpeechSegment,
  extractNonSpeechVocalWindows,
  buildNonSpeechVocalsGateFilter,
} = require("../utils/nonSpeechVocalsOverlay");

const rootDir = path.resolve(__dirname, "../..");

function measureMeanDb(filePath, startSec, durationSec) {
  const res = spawnSync(ffmpegInstaller.path, [
    "-ss", String(startSec),
    "-t", String(durationSec),
    "-i", filePath,
    "-af", "volumedetect",
    "-f", "null", "-",
  ], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const match = String(res.stderr || "").match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
  return match ? Number(match[1]) : -100;
}

test("1. extractNonSpeechVocalWindows preserves pure laughter and trims spoken dialogue & manual mutes", () => {
  const segments = [
    // Spoken Khmer dialogue -> NEVER unmuted
    { id: 68, startSec: 114.0, endSec: 115.5, khmerText: "ឯងគិតថាអញខ្លាចឬ?", audioUrl: "/68.mp3" },
    // Pure laughter (#69 សំឡេងសើច) -> PRESERVED!
    { id: 69, startSec: 117.9, endSec: 118.9, khmerText: "សំឡេងសើច", ttsStatus: "skipped_non_speech" },
    // Mixed laugh + spoken Chinese -> NEVER unmuted!
    { id: 70, startSec: 120.0, endSec: 121.5, chineseText: "哈哈哈，你真笨", khmerText: "ហាហា ឯងល្ងង់មែន" },
    // Pure laughter partially overlapped by spoken line -> trimmed away from spoken dialogue
    { id: 71, startSec: 125.0, endSec: 127.0, chineseText: "哈哈哈", khmerText: "សំឡេងសើច", skipTts: true },
    { id: 72, startSec: 126.2, endSec: 128.0, khmerText: "បានហើយឈប់សើចទៅ!", audioUrl: "/72.mp3" },
    // Pure laughter inside manually muted video clip -> excluded!
    { id: 73, startSec: 130.0, endSec: 131.5, khmerText: "សំឡេងសើច", ttsStatus: "skipped_non_speech" },
  ];

  assert.equal(isPureNonSpeechSegment(segments[0]), false);
  assert.equal(isPureNonSpeechSegment(segments[1]), true);
  assert.equal(isPureNonSpeechSegment(segments[2]), false);
  assert.equal(isPureNonSpeechSegment(segments[3]), true);

  const windows = extractNonSpeechVocalWindows(segments, {
    mutedClips: [
      { start: 117.9, end: 118.9, autoMutedForDialogue: true }, // auto-muted by Auto-Cut -> still allowed
      { start: 129.8, end: 132.0, autoMutedForDialogue: false }, // manually muted -> blocked!
    ],
  });

  assert.deepEqual(windows, [
    { start: 117.9, end: 118.9 },
    { start: 125.0, end: 126.16 }, // trimmed 40ms before spoken #72 at 126.2
  ]);
});

test("2. buildNonSpeechVocalsGateFilter runs cleanly in real FFmpeg: audible inside laughter window, pure silence outside", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "non-speech-gate-"));
  const vocalsWav = path.join(tempDir, "vocals.wav");
  const gatedWav = path.join(tempDir, "gated.wav");

  try {
    const gen = spawnSync(ffmpegInstaller.path, [
      "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3",
      "-c:a", "pcm_s16le", vocalsWav,
    ], { encoding: "utf8" });
    assert.equal(gen.status, 0, gen.stderr);

    const filter = buildNonSpeechVocalsGateFilter([{ start: 1.0, end: 2.0 }], 0.85);
    assert.ok(filter && filter.startsWith("volume=eval=frame:volume="));

    const apply = spawnSync(ffmpegInstaller.path, [
      "-y", "-i", vocalsWav,
      "-af", filter,
      "-c:a", "pcm_s16le", gatedWav,
    ], { encoding: "utf8" });
    assert.equal(apply.status, 0, apply.stderr);

    const beforeDb = measureMeanDb(gatedWav, 0.1, 0.8);
    const insideDb = measureMeanDb(gatedWav, 1.15, 0.7);
    const afterDb = measureMeanDb(gatedWav, 2.1, 0.8);

    assert.ok(beforeDb <= -70, `Expected silence before laugh window, got ${beforeDb} dB`);
    assert.ok(insideDb >= -26 && insideDb > beforeDb + 40 && insideDb > afterDb + 40, `Expected audible laugh inside window (>40dB above gated silence), got inside=${insideDb} dB, before=${beforeDb} dB, after=${afterDb} dB`);
    assert.ok(afterDb <= -70, `Expected silence after laugh window, got ${afterDb} dB`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("3. Frontend Live Preview unmutes original laughter during Demucs Clean BGM and keeps spoken dialogue muted", async () => {
  const {
    buildSpeakingIntervals,
    buildNonSpeechVocalIntervals,
    findIntervalAtTime,
  } = await import(pathToFileURL(path.join(rootDir, "frontend/src/utils/speechIntervals.js")).href);
  const { computeLiveVideoAudioPlan } = await import(
    pathToFileURL(path.join(rootDir, "frontend/src/utils/audioSyncUtils.js")).href
  );

  const segments = [
    { id: 68, startSec: 114.0, endSec: 115.5, khmerText: "ឈប់សិន!", audioUrl: "/68.mp3" },
    { id: 69, startSec: 117.9, endSec: 118.9, khmerText: "សំឡេងសើច", ttsStatus: "skipped_non_speech" },
  ];

  const speaking = buildSpeakingIntervals(segments);
  const nonSpeech = buildNonSpeechVocalIntervals(segments);

  assert.equal(findIntervalAtTime(speaking, 114.5), true);
  assert.equal(findIntervalAtTime(speaking, 118.4), false, "Pure non-speech laughter must not count as spoken Khmer");
  assert.equal(findIntervalAtTime(nonSpeech, 118.4), true);

  // Inside #69 laughter under Demucs Clean BGM -> original laugh plays, cleanBg muted so BGM doesn't double
  const duringLaugh = computeLiveVideoAudioPlan({
    time: 118.4,
    duckVal: 0.35,
    isSpeaking: false,
    hasSpeakingIntervals: true,
    isDemucsActive: true,
    isNonSpeechAudioWindow: true,
  });
  assert.equal(duringLaugh.keepOriginalNonSpeech, true);
  assert.equal(duringLaugh.videoMuted, false);
  assert.ok(duringLaugh.videoGain >= 0.75);
  assert.equal(duringLaugh.bgMuted, true);

  // During spoken Khmer (#68) under Demucs -> original video stays 100% muted (zero Chinese leak)
  const duringSpeech = computeLiveVideoAudioPlan({
    time: 114.5,
    duckVal: 0.35,
    isSpeaking: true,
    hasSpeakingIntervals: true,
    isDemucsActive: true,
    isNonSpeechAudioWindow: false,
  });
  assert.equal(duringSpeech.videoMuted, true);
  assert.equal(duringSpeech.bgMuted, false);

  // Under YouTube Safe Audio -> ALWAYS muted even during laughter
  const ytSafe = computeLiveVideoAudioPlan({
    time: 118.4,
    duckVal: 0.35,
    isSpeaking: false,
    hasSpeakingIntervals: true,
    isDemucsActive: false,
    isYoutubeSafeAudio: true,
    isNonSpeechAudioWindow: true,
  });
  assert.equal(ytSafe.videoMuted, true);
  assert.equal(ytSafe.bgMuted, true);
});
