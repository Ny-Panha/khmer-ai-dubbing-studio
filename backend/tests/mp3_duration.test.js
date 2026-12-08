'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseMp3DurationFast, validateTtsAudioFile } = require('../services/ttsService');

const MPEG1_LAYER3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_LAYER3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES = [44100, 48000, 32000];

function makeFrame({ version = 3, bitrateIndex = 9, sampleRateIndex = 0, padding = 0 } = {}) {
  const isMpeg1 = version === 3;
  const bitrate = (isMpeg1 ? MPEG1_LAYER3_BITRATES : MPEG2_LAYER3_BITRATES)[bitrateIndex];
  const sampleRate = SAMPLE_RATES[sampleRateIndex] / (isMpeg1 ? 1 : (version === 2 ? 2 : 4));
  const frameLength = Math.floor((isMpeg1 ? 144000 : 72000) * bitrate / sampleRate) + padding;
  const header = Buffer.from([
    0xff,
    0xe0 | (version << 3) | 0x03,
    (bitrateIndex << 4) | (sampleRateIndex << 2) | (padding << 1),
    0x64,
  ]);
  const frame = Buffer.alloc(frameLength);
  header.copy(frame);
  return frame;
}

function withId3Tag(audio) {
  const body = Buffer.from('metadata');
  const header = Buffer.from([
    0x49, 0x44, 0x33, 0x04, 0x00, 0x00,
    0x00, 0x00, 0x00, body.length,
  ]);
  return Buffer.concat([header, body, audio]);
}

test('parseMp3DurationFast sums valid MPEG-1, MPEG-2.5, CBR, and VBR frame durations', () => {
  const mpeg1Vbr = Buffer.concat([
    ...Array.from({ length: 5 }, () => makeFrame({ bitrateIndex: 9 })),
    ...Array.from({ length: 5 }, () => makeFrame({ bitrateIndex: 5 })),
  ]);
  assert.ok(Math.abs(parseMp3DurationFast(mpeg1Vbr) - (10 * 1152 / 44100)) < 1e-9);

  const mpeg25 = Buffer.concat(Array.from({ length: 8 }, () => makeFrame({
    version: 0,
    bitrateIndex: 8,
    sampleRateIndex: 0,
  })));
  assert.ok(Math.abs(parseMp3DurationFast(mpeg25) - (8 * 576 / 11025)) < 1e-9);

  const tagged = withId3Tag(mpeg1Vbr);
  assert.ok(Math.abs(parseMp3DurationFast(tagged) - (10 * 1152 / 44100)) < 1e-9);

  const withId3v1 = Buffer.concat([mpeg1Vbr, Buffer.from('TAG'), Buffer.alloc(125)]);
  assert.ok(Math.abs(parseMp3DurationFast(withId3v1) - (10 * 1152 / 44100)) < 1e-9);
  assert.equal(parseMp3DurationFast(Buffer.concat([mpeg1Vbr, makeFrame().subarray(0, 40)])), null);
  assert.equal(parseMp3DurationFast(Buffer.concat([mpeg1Vbr, Buffer.alloc(100, 0x41)])), null);
});

test('parseMp3DurationFast applies Xing frame counts and LAME-compatible gapless delay', () => {
  const frames = Buffer.concat(Array.from({ length: 10 }, () => makeFrame()));
  const firstFrame = Buffer.from(frames.subarray(0, 417));
  const xingOffset = 4 + 32;
  firstFrame.write('Xing', xingOffset, 'ascii');
  firstFrame.writeUInt32BE(0x0f, xingOffset + 4);
  firstFrame.writeUInt32BE(10, xingOffset + 8);
  firstFrame.writeUInt32BE(frames.length, xingOffset + 12);
  firstFrame.fill(0, xingOffset + 16, xingOffset + 116);
  firstFrame.writeUInt32BE(0, xingOffset + 116);
  const encoderOffset = xingOffset + 120;
  firstFrame.write('Lavc63.15', encoderOffset, 'ascii');
  firstFrame.set([0x24, 0x04, 0x64], encoderOffset + 21);
  firstFrame.copy(frames, 0);

  const expectedDuration = (10 * 1152 - 576 - 1124) / 44100;
  assert.ok(Math.abs(parseMp3DurationFast(frames) - expectedDuration) < 1e-9);
});

test('validateTtsAudioFile uses parsed duration without ffprobe and falls back for invalid MP3 data', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-mp3-duration-'));
  try {
    const validPath = path.join(tmpDir, 'valid.mp3');
    const invalidPath = path.join(tmpDir, 'invalid.mp3');
    fs.writeFileSync(validPath, withId3Tag(Buffer.concat(Array.from({ length: 10 }, () => makeFrame()))));
    fs.writeFileSync(invalidPath, Buffer.alloc(512, 0x41));

    const timing = { ffprobeMs: 0 };
    const valid = await validateTtsAudioFile(validPath, timing);
    assert.equal(valid.size, fs.statSync(validPath).size);
    assert.ok(Math.abs(valid.duration - (10 * 1152 / 44100)) < 1e-9);
    assert.equal(timing.ffprobeMs, 0, 'Valid MP3 frame parsing should bypass ffprobe');

    assert.equal(parseMp3DurationFast(invalidPath), null);
    await assert.rejects(validateTtsAudioFile(invalidPath), /TTS audio duration is invalid or too short/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
