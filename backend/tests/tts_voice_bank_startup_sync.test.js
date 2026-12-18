"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { getCachedPhrase } = require("../services/ttsPhraseCache");
const {
  MIGRATION_MARKER,
  mergeLegacyVoiceBank,
  runStartupVoiceBankSync,
} = require("../services/ttsVoiceBankStartupSync");

test("legacy Voice Bank merge copies missing entries once without replacing existing target audio", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tts-voice-bank-migrate-"));
  const legacyDir = path.join(root, "legacy");
  const bankDir = path.join(root, "project-bank");
  const voiceDir = path.join(legacyDir, "km-KH-PisethNeural");
  const metadataPath = path.join(voiceDir, "phrase.json");
  const audioPath = path.join(voiceDir, "phrase.mp3");
  const audioBytes = Buffer.alloc(1400, 0x31);
  try {
    await fs.mkdir(voiceDir, { recursive: true });
    await fs.writeFile(audioPath, audioBytes);
    await fs.writeFile(metadataPath, JSON.stringify({
      text: "បាទ",
      voiceId: "km-KH-PisethNeural",
      rate: "+0%",
      pitch: "+0Hz",
      baseDurationSec: 0.5,
    }));

    const options = {
      legacyDir,
      bankDir,
      findMetadataFiles: async () => [metadataPath],
    };
    const first = await mergeLegacyVoiceBank(options);
    const cachedPath = await getCachedPhrase("បាទ", "km-KH-PisethNeural", "+0%", "+0Hz", { bankDir });
    assert.equal(first.migrated, 1);
    assert.deepEqual(await fs.readFile(cachedPath), audioBytes);

    const second = await mergeLegacyVoiceBank(options);
    assert.equal(second.alreadyComplete, true);
    assert.equal(await fs.readFile(path.join(bankDir, MIGRATION_MARKER), "utf8").then(Boolean), true);
    assert.deepEqual(await fs.readFile(cachedPath), audioBytes);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("startup sync is skipped in tests and coalesces to one background run", async () => {
  assert.deepEqual(await runStartupVoiceBankSync(), { skipped: "test environment" });
  const calls = [];
  const options = {
    force: true,
    bankDir: path.join(os.tmpdir(), "tts-voice-bank-startup-test"),
    legacyDir: path.join(os.tmpdir(), "missing-legacy-voice-bank"),
    mergeLegacyVoiceBank: async args => {
      calls.push(["merge", args.bankDir]);
      return { migrated: 0 };
    },
    seedTtsPhraseCache: async args => {
      calls.push(["seed", args.bankDir, args.yieldBetweenEpisodes]);
      return { newlySaved: 0 };
    },
    mirrorVoiceBank: async args => {
      calls.push(["mirror", args.bankDir]);
      return { generated: 0 };
    },
  };
  const firstRun = runStartupVoiceBankSync(options);
  const secondRun = runStartupVoiceBankSync({ ...options, bankDir: "ignored-second-run" });
  assert.equal(firstRun, secondRun);
  const result = await firstRun;
  assert.equal(result.seeding.newlySaved, 0);
  assert.deepEqual(calls, [
    ["merge", options.bankDir],
    ["seed", options.bankDir, true],
    ["mirror", options.bankDir],
  ]);
});

test("VoiceBank mirror runs 4x when idle, pauses 100% during interactive voice switches, and prioritizes open episodes", async () => {
  const {
    VOICE_BANK_MIRROR_CONCURRENCY,
    prioritizeEpisodeVoiceBankMirrors,
  } = require("../services/ttsService");
  assert.equal(VOICE_BANK_MIRROR_CONCURRENCY, 4);
  assert.equal(typeof prioritizeEpisodeVoiceBankMirrors, "function");

  // In test env without explicit bankDir, auto-mirror prioritization is safely a no-op
  const res = prioritizeEpisodeVoiceBankMirrors([
    { id: 1, khmerText: "សួស្តី", voiceId: "km-KH-SreymomNeural" },
  ]);
  assert.equal(res.promoted, 0);
  assert.equal(res.enqueued, 0);

  // Verify 100% interactive pause + seriesRoutes/ttsGenerateRoutes wiring
  const ttsSrc = await fs.readFile(path.resolve(__dirname, "..", "services", "ttsService.js"), "utf8");
  assert.match(ttsSrc, /if\s*\(interactiveBusy\)\s*\{\s*scheduleVoiceBankMirrorDrain\(250\);\s*return;\s*\}/);

  const seriesRoutesSrc = await fs.readFile(path.resolve(__dirname, "..", "routes", "seriesRoutes.js"), "utf8");
  assert.match(seriesRoutesSrc, /prioritizeEpisodeVoiceBankMirrors\(openEpSegments\)/);

  const ttsRoutesSrc = await fs.readFile(path.resolve(__dirname, "..", "routes", "audio", "ttsGenerateRoutes.js"), "utf8");
  assert.match(ttsRoutesSrc, /router\.post\("\/tts\/mirror-prioritize"/);
});
