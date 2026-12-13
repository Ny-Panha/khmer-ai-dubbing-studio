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
  assert.equal(VOICE_BANK_MIRROR_CONCURRENCY, 4);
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
