const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { ensureMp4Faststart, isMp4Faststart } = require("../services/mp4Faststart");

function atom(type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(header.length + payload.length, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, payload]);
}

test("detects moov after mdat and preserves the source when faststart remux fails", async (t) => {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mp4-faststart-"));
  const filePath = path.join(tempDir, "episode_source.mp4");
  const nonFaststart = Buffer.concat([atom("ftyp"), atom("mdat", Buffer.alloc(32)), atom("moov")]);
  const faststart = Buffer.concat([atom("ftyp"), atom("moov"), atom("mdat", Buffer.alloc(32))]);
  const originalWarn = console.warn;
  const warnings = [];

  t.after(async () => {
    console.warn = originalWarn;
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  console.warn = (...args) => warnings.push(args.join(" "));

  await fs.promises.writeFile(filePath, faststart);
  assert.equal(await isMp4Faststart(filePath), true);
  assert.equal(await ensureMp4Faststart(filePath, { ffmpegPath: "missing-ffmpeg-for-test" }), false);

  await fs.promises.writeFile(filePath, nonFaststart);
  assert.equal(await isMp4Faststart(filePath), false);
  assert.equal(await ensureMp4Faststart(filePath, { ffmpegPath: "missing-ffmpeg-for-test" }), false);
  assert.deepEqual(await fs.promises.readFile(filePath), nonFaststart);
  assert.ok(warnings.some((warning) => warning.includes("keeping original")));
});
