const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");

const {
  computeSharedTrimmedCacheHash,
  writeSharedTrimmedTtsCache,
  readSharedTrimmedTtsCache,
  generateSingleSegmentAudio,
} = require("../services/ttsService");

function createValidMp3Fixture(filePath) {
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.6:sample_rate=24000",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "48k",
      filePath,
    ],
    { stdio: "ignore", windowsHide: true }
  );
  assert.equal(res.status, 0, "ffmpeg fixture creation failed");
}

test("computeSharedTrimmedCacheHash distinguishes text, voiceId, pitch, and rate", () => {
  const h1 = computeSharedTrimmedCacheHash("បាទ លោកគ្រូ", "km-KH-PisethNeural", "+0Hz", "+0%");
  const h2 = computeSharedTrimmedCacheHash("បាទ លោកគ្រូ", "km-KH-PisethNeural", "+0Hz", "+0%");
  const hVoice = computeSharedTrimmedCacheHash("បាទ លោកគ្រូ", "km-KH-SreymomNeural", "+0Hz", "+0%");
  const hPitch = computeSharedTrimmedCacheHash("បាទ លោកគ្រូ", "km-KH-PisethNeural", "+5Hz", "+0%");
  const hRate = computeSharedTrimmedCacheHash("បាទ លោកគ្រូ", "km-KH-PisethNeural", "+0Hz", "+10%");

  assert.equal(h1, h2);
  assert.notEqual(h1, hVoice);
  assert.notEqual(h1, hPitch);
  assert.notEqual(h1, hRate);
});

test("writeSharedTrimmedTtsCache and readSharedTrimmedTtsCache reuse trimmed speech across episodes and block voice mismatch", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "tts-shared-cache-"));
  const sharedCacheDir = path.join(tmpRoot, "_tts_shared_cache");
  const ep2AudioDir = path.join(tmpRoot, "ep_2_audio");
  const fixtureMp3 = path.join(tmpRoot, "sample_trimmed.mp3");
  await fsp.mkdir(ep2AudioDir, { recursive: true });

  try {
    createValidMp3Fixture(fixtureMp3);

    const writtenPath = writeSharedTrimmedTtsCache({
      sourcePath: fixtureMp3,
      text: "បាទ លោកគ្រូ",
      voiceId: "km-KH-PisethNeural",
      actualVoiceId: "km-KH-PisethNeural",
      pitch: "+0Hz",
      rate: "+0%",
      audioDurationSec: 0.6,
      sharedCacheDir,
    });
    assert.ok(writtenPath && fs.existsSync(writtenPath));

    // Exact match hits
    const hit = readSharedTrimmedTtsCache({
      text: "បាទ លោកគ្រូ",
      voiceId: "km-KH-PisethNeural",
      pitch: "+0Hz",
      rate: "+0%",
      sharedCacheDir,
    });
    assert.equal(hit.hit, true);
    assert.equal(hit.filePath, writtenPath);
    assert.equal(hit.meta.audioDurationSec, 0.6);

    // Different voice misses
    const missVoice = readSharedTrimmedTtsCache({
      text: "បាទ លោកគ្រូ",
      voiceId: "km-KH-SreymomNeural",
      pitch: "+0Hz",
      rate: "+0%",
      sharedCacheDir,
    });
    assert.equal(missVoice.hit, false);

    // End-to-end generateSingleSegmentAudio for a brand-new segment in ep_2 reuses shared cache (0ms, no Edge TTS call)
    const timing = { ttsMs: 0, trimMs: 0, ffprobeMs: 0, sharedCacheHit: false };
    const result = await generateSingleSegmentAudio(
      {
        id: 42,
        start: "00:00:05.000",
        end: "00:00:07.000",
        khmer: "បាទ លោកគ្រូ",
        voiceId: "km-KH-PisethNeural",
        speakerGender: "MALE",
      },
      ep2AudioDir,
      {
        episodeId: "ep_2",
        sharedCacheDir,
        autoStretch: false,
        _timing: timing,
      }
    );

    assert.equal(timing.sharedCacheHit, true);
    assert.equal(timing.ttsMs, 0);
    assert.equal(timing.trimMs, 0);
    assert.ok(result.audioPath && fs.existsSync(result.audioPath));
    assert.equal(result.actualVoiceId, "km-KH-PisethNeural");
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});
