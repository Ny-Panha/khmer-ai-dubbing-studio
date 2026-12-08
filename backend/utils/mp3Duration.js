'use strict';

const fs = require('node:fs');

const MPEG1_LAYER3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_LAYER3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES = [44100, 48000, 32000];

function readMp3Buffer(filePathOrBuffer) {
  if (Buffer.isBuffer(filePathOrBuffer)) return filePathOrBuffer;
  if (filePathOrBuffer instanceof Uint8Array) return Buffer.from(filePathOrBuffer);
  if (typeof filePathOrBuffer !== 'string' || !filePathOrBuffer) return null;
  try {
    return fs.readFileSync(filePathOrBuffer);
  } catch {
    return null;
  }
}

function readFrameHeader(buffer, offset) {
  if (offset + 4 > buffer.length || buffer[offset] !== 0xff || (buffer[offset + 1] & 0xe0) !== 0xe0) {
    return null;
  }

  const versionBits = (buffer[offset + 1] >> 3) & 0x03;
  const layerBits = (buffer[offset + 1] >> 1) & 0x03;
  const bitrateIndex = (buffer[offset + 2] >> 4) & 0x0f;
  const sampleRateIndex = (buffer[offset + 2] >> 2) & 0x03;
  const padding = (buffer[offset + 2] >> 1) & 0x01;

  if (versionBits === 1 || layerBits !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) {
    return null;
  }

  const isMpeg1 = versionBits === 3;
  const bitrateKbps = (isMpeg1 ? MPEG1_LAYER3_BITRATES : MPEG2_LAYER3_BITRATES)[bitrateIndex];
  const versionScale = isMpeg1 ? 1 : (versionBits === 2 ? 2 : 4);
  const sampleRate = SAMPLE_RATES[sampleRateIndex] / versionScale;
  const samplesPerFrame = isMpeg1 ? 1152 : 576;
  const frameLength = Math.floor((isMpeg1 ? 144000 : 72000) * bitrateKbps / sampleRate) + padding;

  if (!Number.isFinite(frameLength) || frameLength < 4) return null;
  return { frameLength, sampleRate, samplesPerFrame };
}

function skipId3v2Header(buffer) {
  if (buffer.length < 10 || buffer.toString('ascii', 0, 3) !== 'ID3') return 0;
  if ([6, 7, 8, 9].some((index) => (buffer[index] & 0x80) !== 0)) return null;

  const tagSize =
    (buffer[6] << 21) |
    (buffer[7] << 14) |
    (buffer[8] << 7) |
    buffer[9];
  const footerSize = (buffer[5] & 0x10) !== 0 ? 10 : 0;
  const offset = 10 + tagSize + footerSize;
  return offset <= buffer.length ? offset : null;
}

function parseXingDuration(buffer, frameOffset, header) {
  const versionBits = (buffer[frameOffset + 1] >> 3) & 0x03;
  const isMpeg1 = versionBits === 3;
  const isMono = ((buffer[frameOffset + 3] >> 6) & 0x03) === 3;
  const hasCrc = (buffer[frameOffset + 1] & 0x01) === 0;
  const sideInfoLength = isMpeg1
    ? (isMono ? 17 : 32)
    : (isMono ? 9 : 17);
  const xingOffset = frameOffset + 4 + (hasCrc ? 2 : 0) + sideInfoLength;
  if (xingOffset + 8 > frameOffset + header.frameLength) return null;

  const marker = buffer.toString('ascii', xingOffset, xingOffset + 4);
  if (marker !== 'Xing' && marker !== 'Info') return null;

  const flags = buffer.readUInt32BE(xingOffset + 4);
  let cursor = xingOffset + 8;
  let xingFrameCount = null;
  if (flags & 0x01) {
    if (cursor + 4 > frameOffset + header.frameLength) return null;
    xingFrameCount = buffer.readUInt32BE(cursor);
    cursor += 4;
  }
  for (const [flag, length] of [[0x02, 4], [0x04, 100], [0x08, 4]]) {
    if (!(flags & flag)) continue;
    if (cursor + length > frameOffset + header.frameLength) return null;
    cursor += length;
  }
  if (!Number.isSafeInteger(xingFrameCount) || xingFrameCount < 1) return null;

  let sampleCount = xingFrameCount * header.samplesPerFrame;
  const encoder = buffer.toString('ascii', cursor, cursor + 4);
  if (
    (encoder === 'LAME' || encoder === 'Lavc') &&
    cursor + 24 <= frameOffset + header.frameLength
  ) {
    const delayPaddingOffset = cursor + 21;
    const delay = (buffer[delayPaddingOffset] << 4) | (buffer[delayPaddingOffset + 1] >> 4);
    const padding = ((buffer[delayPaddingOffset + 1] & 0x0f) << 8) | buffer[delayPaddingOffset + 2];
    if (delay + padding < sampleCount) sampleCount -= delay + padding;
  }

  const duration = sampleCount / header.sampleRate;
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

/**
 * Sums MPEG Layer III frame sample durations without spawning ffprobe.
 * Xing/Info counts include gapless encoder delay when available; frame summation handles
 * CBR/VBR and VBRI streams that do not provide a usable Xing duration.
 */
function parseMp3DurationFast(filePathOrBuffer) {
  const buffer = readMp3Buffer(filePathOrBuffer);
  if (!buffer || buffer.length < 4) return null;

  let offset = skipId3v2Header(buffer);
  if (offset === null) return null;

  let duration = 0;
  let frameCount = 0;
  let firstFrameOffset = null;
  let firstFrameHeader = null;
  while (offset + 4 <= buffer.length) {
    const header = readFrameHeader(buffer, offset);
    if (!header) {
      if (frameCount === 0) {
        offset += 1;
        continue;
      }
      if (buffer.length - offset === 128 && buffer.toString('ascii', offset, offset + 3) === 'TAG') break;
      return null;
    }
    if (offset + header.frameLength > buffer.length) return null;

    if (frameCount === 0) {
      firstFrameOffset = offset;
      firstFrameHeader = header;
    }
    duration += header.samplesPerFrame / header.sampleRate;
    frameCount += 1;
    offset += header.frameLength;
  }

  if (
    frameCount > 0 &&
    offset < buffer.length &&
    !(buffer.length - offset === 128 && buffer.toString('ascii', offset, offset + 3) === 'TAG')
  ) {
    return null;
  }
  if (firstFrameOffset !== null) {
    const xingDuration = parseXingDuration(buffer, firstFrameOffset, firstFrameHeader);
    if (xingDuration !== null) return xingDuration;
  }
  return frameCount > 0 && Number.isFinite(duration) ? duration : null;
}

module.exports = { parseMp3DurationFast };
