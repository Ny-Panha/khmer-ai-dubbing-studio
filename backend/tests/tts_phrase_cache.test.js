"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const {
  DEFAULT_VOICE_BANK_DIR,
  computePhraseKey,
  getCachedPhrase,
  getPhrasePaths,
  saveCachedPhrase,
} = require("../services/ttsPhraseCache");
const {
  generateSingleSegmentAudio,
  isVoiceBankAutoMirrorEnabled,
} = require("../services/ttsService");

function createValidMp3Fixture(filePath, durationSec = 1.2) {
  const result = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-f", "lavfi",
      "-i", `sine=frequency=440:duration=${durationSec}:sample_rate=24000`,
      "-c:a", "libmp3lame",
      "-b:a", "64k",
      filePath,
    ],
    { stdio: "ignore", windowsHide: true }
  );
  assert.equal(result.status, 0, "ffmpeg fixture creation failed");
}

async function createFixture() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "tts-phrase-bank-"));
  const sourcePath = path.join(root, "source.mp3");
  createValidMp3Fixture(sourcePath);
  return { root, sourcePath, bankDir: path.join(root, "bank") };
}

function phraseSegment(id, text = "សុំទោស") {
  return {
    id,
    start: "00:00:00.000",
    end: "00:00:05.000",
    khmer: text,
    voiceId: "km-KH-SreymomNeural",
    actualVoiceId: "km-KH-SreymomNeural",
    speakerGender: "FEMALE",
    gender: "female",
  };
}

test("the default Voice Bank is project-local, ignored by Git, and tests use isolated bank folders", async () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  assert.equal(DEFAULT_VOICE_BANK_DIR, path.join(repoRoot, "khmer_tts_voice_bank"));
  const gitignore = await fsp.readFile(path.join(repoRoot, ".gitignore"), "utf8");
  assert.match(gitignore, /^khmer_tts_voice_bank\/?$/m);

  const fixture = await createFixture();
  try {
    assert.ok(path.resolve(fixture.bankDir).startsWith(`${path.resolve(fixture.root)}${path.sep}`));
    assert.notEqual(path.resolve(fixture.bankDir), path.resolve(DEFAULT_VOICE_BANK_DIR));
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("opposite-voice auto-mirroring defaults on and is disabled in tests or by explicit false", () => {
  assert.equal(isVoiceBankAutoMirrorEnabled({}), true);
  assert.equal(isVoiceBankAutoMirrorEnabled({ TTS_VOICE_BANK_MIRROR_BOTH: "false" }), false);
  assert.equal(isVoiceBankAutoMirrorEnabled({
    NODE_ENV: "test",
    TTS_VOICE_BANK_MIRROR_BOTH: "true",
  }), false);
  assert.equal(isVoiceBankAutoMirrorEnabled({ NODE_TEST_CONTEXT: "child-v8" }), false);
});

test("the same phrase in different episodes hits the Voice Bank without Edge synthesis", async () => {
  const fixture = await createFixture();
  const epA = path.join(fixture.root, "episode-a", "audio");
  const epB = path.join(fixture.root, "episode-b", "audio");
  try {
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "សុំទោស",
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.2,
      bankDir: fixture.bankDir,
    });

    const timingA = { ttsMs: 0, ffprobeMs: 0, trimMs: 0 };
    const resultA = await generateSingleSegmentAudio(phraseSegment("a"), epA, {
      episodeId: "episode-a",
      voiceBankDir: fixture.bankDir,
      sharedCacheDir: false,
      autoStretch: false,
      forceVoice: true,
      _timing: timingA,
    });
    const timingB = { ttsMs: 0, ffprobeMs: 0, trimMs: 0 };
    const resultB = await generateSingleSegmentAudio(phraseSegment("b"), epB, {
      episodeId: "episode-b",
      voiceBankDir: fixture.bankDir,
      sharedCacheDir: false,
      autoStretch: false,
      forceVoice: true,
      _timing: timingB,
    });

    assert.equal(timingA.voiceBankHit, true);
    assert.equal(timingB.voiceBankHit, true);
    assert.equal(timingB.ttsMs, 0);
    assert.equal(resultB._wasNewlySynthesized, false);
    assert.notEqual(path.resolve(resultA.audioPath), path.resolve(resultB.audioPath));
    assert.equal(resultB.actualVoiceId, "km-KH-SreymomNeural");
    assert.equal(resultB.audioFileSpeed, 1);
    assert.ok(resultB.baseAudioDurationSec > 0);
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("existing cached phrases are not overwritten and text normalization is deterministic", async () => {
  const fixture = await createFixture();
  const otherSource = path.join(fixture.root, "other.mp3");
  createValidMp3Fixture(otherSource, 0.8);
  try {
    const first = await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "  សុំទោស \n ",
      voiceId: "km-KH-PisethNeural",
      rate: "+0%",
      pitch: "+0Hz",
      bankDir: fixture.bankDir,
    });
    const before = await fsp.readFile(first);
    const second = await saveCachedPhrase({
      sourcePath: otherSource,
      text: "សុំទោស",
      voiceId: "km-KH-PisethNeural",
      rate: "+0%",
      pitch: "+0Hz",
      bankDir: fixture.bankDir,
    });
    assert.equal(first, second);
    assert.deepEqual(await fsp.readFile(first), before);
    assert.equal(
      computePhraseKey("  សុំទោស \n ", "km-KH-PisethNeural", "+0%", "+0Hz"),
      computePhraseKey("សុំទោស", "km-KH-PisethNeural", "+0%", "+0Hz")
    );
    assert.equal(
      await getCachedPhrase("សុំទោស", "km-KH-PisethNeural", "+0%", "+0Hz", { bankDir: fixture.bankDir }),
      first
    );
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("Piseth and Sreymom phrases occupy separate voice folders", async () => {
  const fixture = await createFixture();
  try {
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "បាទ",
      voiceId: "km-KH-PisethNeural",
      rate: "+0%",
      pitch: "+0Hz",
      bankDir: fixture.bankDir,
    });
    const malePaths = getPhrasePaths("បាទ", "km-KH-PisethNeural", "+0%", "+0Hz", fixture.bankDir);
    const femalePaths = getPhrasePaths("បាទ", "km-KH-SreymomNeural", "+0%", "+0Hz", fixture.bankDir);
    assert.notEqual(path.dirname(malePaths.audioPath), path.dirname(femalePaths.audioPath));
    assert.equal(await getCachedPhrase("បាទ", "km-KH-SreymomNeural", "+0%", "+0Hz", { bankDir: fixture.bankDir }), null);
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("episode deletion and Auto-Fit cannot mutate the Voice Bank or another episode copy", async () => {
  const fixture = await createFixture();
  const episodeA = path.join(fixture.root, "episode-a", "audio");
  const episodeB = path.join(fixture.root, "episode-b", "audio");
  try {
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "សុំទោស",
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.2,
      bankDir: fixture.bankDir,
    });
    const bankPath = await getCachedPhrase("សុំទោស", "km-KH-SreymomNeural", "+0%", "+0Hz", { bankDir: fixture.bankDir });
    const bankBytes = await fsp.readFile(bankPath);
    const stretched = await generateSingleSegmentAudio({
      ...phraseSegment("stretch", "សុំទោស"),
      end: "00:00:00.800",
    }, episodeA, {
      episodeId: "episode-a",
      voiceBankDir: fixture.bankDir,
      sharedCacheDir: false,
      autoStretch: true,
      forceVoice: true,
      maxSpeed: 3,
    });
    const untouched = await generateSingleSegmentAudio(phraseSegment("plain"), episodeB, {
      episodeId: "episode-b",
      voiceBankDir: fixture.bankDir,
      sharedCacheDir: false,
      autoStretch: false,
      forceVoice: true,
    });

    assert.ok(stretched.appliedSpeed > 1.001, "Episode A should exercise local Auto-Fit");
    assert.deepEqual(await fsp.readFile(bankPath), bankBytes);
    assert.deepEqual(await fsp.readFile(untouched.audioPath), bankBytes);
    await fsp.unlink(stretched.audioPath);
    assert.deepEqual(await fsp.readFile(bankPath), bankBytes);
    assert.deepEqual(await fsp.readFile(untouched.audioPath), bankBytes);
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("VoiceBank canonicalizes rate/pitch keys and falls back to +0Hz on pitch mismatch", async () => {
  const {
    VOICE_BANK_MIRROR_CONCURRENCY,
    getEpisodeVoiceBankMirrorStatus,
  } = require("../services/ttsService");
  assert.equal(VOICE_BANK_MIRROR_CONCURRENCY, 2);
  assert.equal(
    computePhraseKey("សុំទោស", "km-KH-SreymomNeural", "default", "default"),
    computePhraseKey("សុំទោស", "km-KH-SreymomNeural", "+0%", "+0Hz")
  );
  assert.equal(
    computePhraseKey("សុំទោស", "km-KH-SreymomNeural", "0%", "0Hz"),
    computePhraseKey("សុំទោស", "km-KH-SreymomNeural", "+0%", "+0Hz")
  );

  const fixture = await createFixture();
  const epDir = path.join(fixture.root, "episode-pitch", "audio");
  try {
    // Save under canonical +0Hz
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "សុំទោស",
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.2,
      bankDir: fixture.bankDir,
    });
    // Lookup requesting +2Hz must still HIT via canonical +0Hz fallback (0ms synthesis)
    const timing = { ttsMs: 0 };
    const result = await generateSingleSegmentAudio(
      { ...phraseSegment("p1", "សុំទោស"), voicePitch: "+2Hz" },
      epDir,
      {
        episodeId: "episode-pitch",
        voiceBankDir: fixture.bankDir,
        sharedCacheDir: false,
        autoStretch: false,
        forceVoice: true,
        _timing: timing,
      }
    );
    assert.equal(timing.voiceBankHit, true);
    assert.equal(timing.ttsMs, 0);
    assert.equal(result._wasNewlySynthesized, false);

    // Mirror status counts opposite voice readiness accurately
    const status = getEpisodeVoiceBankMirrorStatus(
      [
        { id: 1, khmerText: "សុំទោស", voiceId: "km-KH-PisethNeural" },
        { id: 2, khmerText: "មិនទាន់មានទេ", voiceId: "km-KH-PisethNeural" },
      ],
      { bankDir: fixture.bankDir }
    );
    assert.equal(status.total, 2);
    assert.equal(status.mirrored, 1);
    assert.equal(status.ready, false);
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("persisted pending mirrors (.pending-mirrors.json) resume cleanly after simulated restart", async () => {
  const { resumePersistedVoiceBankMirrors } = require("../services/ttsService");
  const fixture = await createFixture();
  try {
    // Pre-cache one phrase and leave a second phrase in .pending-mirrors.json
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "សុំទោស",
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.2,
      bankDir: fixture.bankDir,
    });
    const pendingFile = path.join(fixture.bankDir, ".pending-mirrors.json");
    await fsp.writeFile(
      pendingFile,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        items: [
          {
            text: "សុំទោស",
            sourceVoiceId: "km-KH-PisethNeural",
            oppositeVoice: "km-KH-SreymomNeural",
            rate: "+0%",
            pitch: "+0Hz",
          },
        ],
      }),
      "utf8"
    );
    const resumed = await resumePersistedVoiceBankMirrors({ bankDir: fixture.bankDir });
    assert.equal(resumed.skipped, 1);
    assert.equal(resumed.resumed, 0);
    assert.equal(fs.existsSync(pendingFile), false, "Cleaned up empty .pending-mirrors.json");
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("Smart Mirror skips high/medium CSV/SRT gender cues and mirrors only low-confidence/mixed cues", async () => {
  const {
    shouldAutoMirrorSegment,
    getEpisodeVoiceBankMirrorStatus,
  } = require("../services/ttsService");
  const { mirrorVoiceBank } = require("../scripts/mirrorVoiceBank");

  const highCsvSeg = {
    id: 1,
    khmerText: "ទុករឿងផ្លូវអូនតាមមួយឡែកសិន",
    voiceId: "km-KH-SreymomNeural",
    voiceAssignmentSource: "csv_gender_import",
    csvConfidenceLevel: "high",
    speakerStatus: "verified",
    unverifiedSpeaker: false,
  };
  const mediumCsvSeg = {
    id: 2,
    khmerText: "មកមើលសិន",
    voiceId: "km-KH-SreymomNeural",
    voiceAssignmentSource: "csv_gender_import",
    csvConfidenceLevel: "medium",
    speakerStatus: "verified",
    unverifiedSpeaker: false,
  };
  const lowCsvSeg = {
    id: 3,
    khmerText: "បើកវាទៅ",
    voiceId: "km-KH-SreymomNeural",
    voiceAssignmentSource: "csv_gender_import",
    csvConfidenceLevel: "low",
    speakerStatus: "review_needed",
    unverifiedSpeaker: true,
  };
  const verifiedSrtTagSeg = {
    id: 4,
    khmerText: "ក្រាបទូលព្រះអង្គ",
    voiceId: "km-KH-PisethNeural",
    voiceAssignmentSource: "srt_gender_tag",
    speakerStatus: "verified",
    unverifiedSpeaker: false,
  };
  const standardOcrSeg = {
    id: 5,
    khmerText: "សួស្តី",
    voiceId: "km-KH-PisethNeural",
    voiceAssignmentSource: "automatic",
  };

  assert.equal(shouldAutoMirrorSegment(highCsvSeg), false);
  assert.equal(shouldAutoMirrorSegment(mediumCsvSeg), false);
  assert.equal(shouldAutoMirrorSegment(lowCsvSeg), true);
  assert.equal(shouldAutoMirrorSegment(verifiedSrtTagSeg), false);
  assert.equal(shouldAutoMirrorSegment(standardOcrSeg), true);

  const fixture = await createFixture();
  try {
    // Save high-confidence CSV phrase with skipAutoMirror: true -> startup mirrorVoiceBank must skip it
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: highCsvSeg.khmerText,
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.1,
      skipAutoMirror: true,
      bankDir: fixture.bankDir,
    });
    const startupRes = await mirrorVoiceBank({ bankDir: fixture.bankDir });
    assert.equal(startupRes.generated, 0);
    assert.equal(startupRes.skipped, 1);

    // Episode mirror status must count ONLY the 1 low-confidence cue (not high/medium)
    const status = getEpisodeVoiceBankMirrorStatus(
      [highCsvSeg, mediumCsvSeg, lowCsvSeg],
      { bankDir: fixture.bankDir }
    );
    assert.equal(status.total, 1);
    assert.equal(status.mirrored, 0);
    assert.equal(status.ready, false);
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("forceRegen (Redo Voice) still pulls clean 1.0x audio from Voice Bank unless bypassPhraseCache is true", async () => {
  const fixture = await createFixture();
  const epDir = path.join(fixture.root, "episode-redo", "audio");
  try {
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "សុំទោស",
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.2,
      bankDir: fixture.bankDir,
    });

    const timingNormal = { ttsMs: 0 };
    const redoRes = await generateSingleSegmentAudio(
      { ...phraseSegment("redo1", "សុំទោស"), end: "00:00:00.800" },
      epDir,
      {
        episodeId: "episode-redo",
        voiceBankDir: fixture.bankDir,
        sharedCacheDir: false,
        autoStretch: true,
        maxSpeed: 3,
        forceVoice: true,
        forceRegen: true,
        _timing: timingNormal,
      }
    );
    assert.equal(timingNormal.voiceBankHit, true, "forceRegen should still hit VoiceBank when bypassPhraseCache is not set");
    assert.equal(timingNormal.ttsMs, 0, "forceRegen VoiceBank hit must perform 0ms Edge TTS synthesis");
    assert.equal(redoRes._wasNewlySynthesized, false);
    assert.ok(redoRes.appliedSpeed > 1.001, "forceRegen should still rebuild stretched output freshly from clean 1.0x VoiceBank base");

    const timingThought = { ttsMs: 0 };
    const thoughtRedo = await generateSingleSegmentAudio(
      { ...phraseSegment("redo2", "សុំទោស"), deliveryType: "inner_thought" },
      epDir,
      {
        episodeId: "episode-redo",
        voiceBankDir: fixture.bankDir,
        sharedCacheDir: false,
        autoStretch: false,
        forceVoice: true,
        forceRegen: true,
        _timing: timingThought,
      }
    );
    assert.equal(timingThought.voiceBankHit, true, "inner_thought forceRegen should also hit VoiceBank");
    assert.equal(timingThought.ttsMs, 0);
    assert.equal(thoughtRedo._wasNewlySynthesized, false);
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("batch forceRegen reuses provenance-verified stretched MP3 (0ms FFmpeg) when slot/speed/voice match, and rebuilds from VoiceBank when slot changes", async () => {
  const fixture = await createFixture();
  const epDir = path.join(fixture.root, "episode-batch-redo", "audio");
  try {
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "សុំទោស",
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.2,
      bankDir: fixture.bankDir,
    });

    // First batch run builds stretched outputPath (1.2s -> 0.8s slot) from VoiceBank
    const segShort = { ...phraseSegment("b1", "សុំទោស"), end: "00:00:00.800" };
    const timingFirst = { ttsMs: 0, autoStretchMs: 0 };
    const firstRes = await generateSingleSegmentAudio(segShort, epDir, {
      episodeId: "episode-batch-redo",
      voiceBankDir: fixture.bankDir,
      sharedCacheDir: false,
      autoStretch: true,
      maxSpeed: 3,
      forceVoice: true,
      batch: true,
      forceRegen: true,
      _timing: timingFirst,
    });
    assert.equal(timingFirst.voiceBankHit, true);
    assert.equal(timingFirst.ttsMs, 0);
    assert.equal(firstRes._rebuiltOutputFile, true);
    assert.ok(firstRes.appliedSpeed > 1.001);

    // Second batch Redo with identical text/voice/slot/maxSpeed -> 0ms Edge TTS AND 0ms FFmpeg stretch!
    const timingSecond = { ttsMs: 0, autoStretchMs: 0 };
    const secondRes = await generateSingleSegmentAudio(segShort, epDir, {
      episodeId: "episode-batch-redo",
      voiceBankDir: fixture.bankDir,
      sharedCacheDir: false,
      autoStretch: true,
      maxSpeed: 3,
      forceVoice: true,
      batch: true,
      forceRegen: true,
      _timing: timingSecond,
    });
    assert.equal(timingSecond.cacheHit, true, "Identical batch forceRegen must reuse verified stretched outputPath");
    assert.equal(timingSecond.ttsMs, 0);
    assert.equal(timingSecond.autoStretchMs, 0, "Must skip redundant FFmpeg autoStretch when slot & speed match");
    assert.equal(secondRes._rebuiltOutputFile, false);
    assert.equal(secondRes._wasNewlySynthesized, false);
    assert.equal(secondRes.audioPath, firstRes.audioPath);

    // Third batch Redo with changed slot duration (0.8s -> 2.0s, no stretch needed) -> must NOT reuse stretched file; rebuilds from VoiceBank!
    const segLong = { ...phraseSegment("b1", "សុំទោស"), end: "00:00:02.000" };
    const timingThird = { ttsMs: 0, autoStretchMs: 0 };
    const thirdRes = await generateSingleSegmentAudio(segLong, epDir, {
      episodeId: "episode-batch-redo",
      voiceBankDir: fixture.bankDir,
      sharedCacheDir: false,
      autoStretch: true,
      maxSpeed: 3,
      forceVoice: true,
      batch: true,
      forceRegen: true,
      _timing: timingThird,
    });
    assert.equal(timingThird.voiceBankHit, true, "Changed slot must rebuild cleanly from VoiceBank 1.0x");
    assert.equal(timingThird.ttsMs, 0);
    assert.equal(thirdRes._rebuiltOutputFile, true);
    assert.equal(thirdRes.appliedSpeed, 1);
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});

test("Voice Bank ignores invisible Khmer ZWSP (\\u200B) and neutral trailing ។ without confusing ? or !", async () => {
  const fixture = await createFixture();
  try {
    await saveCachedPhrase({
      sourcePath: fixture.sourcePath,
      text: "ខ្ញុំ\u200Bអត់ដឹងទេ។",
      voiceId: "km-KH-SreymomNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 1.2,
      bankDir: fixture.bankDir,
    });

    assert.ok(
      await getCachedPhrase("ខ្ញុំអត់ដឹងទេ។", "km-KH-SreymomNeural", "+0%", "+0Hz", { bankDir: fixture.bankDir }),
      "Clean Khmer text without ZWSP must hit entry saved with ZWSP"
    );
    assert.ok(
      await getCachedPhrase("ខ្ញុំអត់ដឹងទេ", "km-KH-SreymomNeural", "+0%", "+0Hz", { bankDir: fixture.bankDir }),
      "Neutral period-less Khmer text must hit entry ending with ។"
    );
    assert.equal(
      await getCachedPhrase("ខ្ញុំអត់ដឹងទេ?", "km-KH-SreymomNeural", "+0%", "+0Hz", { bankDir: fixture.bankDir }),
      null,
      "Question mark intonation must NOT falsely hit neutral period entry"
    );
    assert.equal(
      await getCachedPhrase("ខ្ញុំអត់ដឹងទេ!", "km-KH-SreymomNeural", "+0%", "+0Hz", { bankDir: fixture.bankDir }),
      null,
      "Exclamation mark intonation must NOT falsely hit neutral period entry"
    );
  } finally {
    await fsp.rm(fixture.root, { recursive: true, force: true });
  }
});
