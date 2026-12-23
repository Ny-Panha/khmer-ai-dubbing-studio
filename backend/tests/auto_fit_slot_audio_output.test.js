const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { FFMPEG_PATH } = require("../services/ffmpeg/ffmpegProbeAndFrames");
const { renderSlotAudio } = require("../services/ffmpeg/autoFitSlotAudio");
const { createSynchronizedNarrationAudio, renderDubbedVideoWithDucking } = require("../services/ffmpegService");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-slot-audio-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audioPath = path.join(dir, "voice.wav");
  const output = path.join(dir, "master.wav");
  const ff = args => execFileSync(FFMPEG_PATH, ["-nostdin", "-loglevel", "error", ...args], { windowsHide: true });
  ff(["-f", "lavfi", "-i", "sine=frequency=550:sample_rate=48000:duration=0.2", "-ac", "2", audioPath]);
  return { dir, output, ff, seg: { id: 1, startSec: 0.1, endSec: 0.3, autoFitStatus: "fit", audioPath, speed: 1.25, audioFileSpeed: 1.25 } };
}

test("slot master contains every decoded sample at its own offset, including adjacent cues at baked speed", async t => {
  const { output, ff, seg } = fixture(t);
  const before = fs.readFileSync(seg.audioPath);
  const next = { ...seg, id: 2, startSec: 0.3, endSec: 0.5 };
  await createSynchronizedNarrationAudio([next, seg], output);
  const decode = p => ff(["-i", p, "-f", "s16le", "-"]);
  const source = decode(seg.audioPath);
  assert.equal(source.length, 9600 * 4);
  assert.deepEqual(decode(output), Buffer.concat([Buffer.alloc(4800 * 4), source, source]));
  assert.deepEqual(fs.readFileSync(seg.audioPath), before);
});

test("one sample past slot blocks mix and export even with clamped metadata and a cached master", async t => {
  const { dir, output, ff, seg } = fixture(t);
  const short = { ...seg, endSec: 0.3 - 1 / 48000, finalAudioDuration: 0.01, audioEndSec: 0.11, audioTrimmed: true };
  const next = { ...seg, id: 2, startSec: short.endSec, endSec: 1 };
  const original = Buffer.from("existing master");
  fs.writeFileSync(output, original);
  const result = await renderSlotAudio([next, short]);
  assert.deepEqual(result.rows.map(r => [r.id, r.reasons]), [[1, ["past_slot"]], [2, ["overlap"]]]);
  assert.equal(result.rows[1].overlapSec, 1 / 48000);
  await assert.rejects(createSynchronizedNarrationAudio([short, next], output), /#1 past_slot.*#2 overlap/);
  assert.deepEqual(fs.readFileSync(output), original);
  const video = path.join(dir, "source.mp4");
  ff(["-f", "lavfi", "-i", "color=s=32x32:d=1", video]);
  const exportPath = path.join(dir, "export.mp4");
  await assert.rejects(renderDubbedVideoWithDucking({ inputVideoPath: video, outputVideoPath: exportPath,
    segments: [short, next], masterAudioPath: output }), /Auto-Fit review required/);
  assert.equal(fs.existsSync(exportPath), false);
});

test("missing files, manual offsets, excessive speed and effect tails require cue-level review", async t => {
  const { dir, seg } = fixture(t);
  const rows = (await renderSlotAudio([
    { ...seg, id: 1, audioPath: path.join(dir, "missing.wav") },
    { ...seg, id: 2, audioOffset: 0.1 },
    { ...seg, id: 3, speed: 1.2501 },
    { ...seg, id: 4, deliveryType: "inner_thought" },
    { ...seg, id: 5, muted: true },
  ])).rows;
  assert.deepEqual(rows.map(r => r.id), [1, 2, 3, 4]);
  assert.deepEqual(rows[0].reasons, ["unmeasured_audio"]);
  assert.ok(rows[1].reasons.includes("manual_trim_requires_review"));
  assert.deepEqual(rows[2].reasons, ["invalid_speed"]);
  assert.ok(rows[3].duration > 0.2 && rows[3].reasons.includes("past_slot"));
});
