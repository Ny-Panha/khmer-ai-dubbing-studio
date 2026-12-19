'use strict';

/**
 * Zero-dependency streaming PKZIP 2.0 writer.
 * Compresses one entry at a time on Node's libuv threadpool (zlib.deflateRaw)
 * and writes directly to the output Writable stream with backpressure support.
 * Zero temp files on disk.
 */

const { once } = require('node:events');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const deflateRawAsync = promisify(zlib.deflateRaw);

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function normalizeEntryName(rawName) {
  return String(rawName || 'file.txt')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

async function writeChunk(stream, buf) {
  if (!buf || buf.length === 0) return;
  if (stream.destroyed || stream.writableEnded) {
    throw new Error('ZIP output stream closed before completion');
  }
  const canContinue = stream.write(buf);
  if (!canContinue) {
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        stream.off('drain', onDrain);
        stream.off('close', onClose);
        stream.off('error', onError);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error('ZIP output stream closed during write'));
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      stream.once('drain', onDrain);
      stream.once('close', onClose);
      stream.once('error', onError);
    });
  }
}

/**
 * Creates a streaming ZIP writer targeting any Node.js Writable stream (e.g. Express `res`).
 *
 * @param {import('node:stream').Writable} outputStream
 * @param {{ compressionLevel?: number, now?: Date }} [options]
 */
function createZipStreamer(outputStream, options = {}) {
  const compressionLevel = Number.isInteger(options.compressionLevel)
    ? Math.max(0, Math.min(9, options.compressionLevel))
    : 6;
  const { dosTime, dosDate } = toDosDateTime(options.now || new Date());
  const centralEntries = [];
  let offset = 0;

  async function addEntry(entryName, data) {
    const cleanName = normalizeEntryName(entryName);
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
    const checksum = crc32(rawBuf);
    const uncompressedSize = rawBuf.length;

    let method = 0; // STORE
    let payloadBuf = rawBuf;
    if (compressionLevel > 0 && rawBuf.length > 0) {
      const deflated = await deflateRawAsync(rawBuf, { level: compressionLevel });
      if (deflated.length < rawBuf.length) {
        method = 8; // DEFLATE
        payloadBuf = deflated;
      }
    }
    const compressedSize = payloadBuf.length;
    const generalFlags = 0x0800; // UTF-8 filename flag
    const localHeaderOffset = offset;

    // 30-byte Local File Header
    const localHeader = Buffer.allocUnsafe(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(generalFlags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    await writeChunk(outputStream, localHeader);
    await writeChunk(outputStream, nameBuf);
    await writeChunk(outputStream, payloadBuf);

    offset += localHeader.length + nameBuf.length + payloadBuf.length;
    centralEntries.push({
      nameBuf,
      generalFlags,
      method,
      dosTime,
      dosDate,
      checksum,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  async function finalize() {
    const centralDirStart = offset;
    let centralDirSize = 0;

    for (const entry of centralEntries) {
      // 46-byte Central Directory Header
      const cdHeader = Buffer.allocUnsafe(46);
      cdHeader.writeUInt32LE(0x02014b50, 0); // signature
      cdHeader.writeUInt16LE(20, 4); // version made by
      cdHeader.writeUInt16LE(20, 6); // version needed to extract
      cdHeader.writeUInt16LE(entry.generalFlags, 8);
      cdHeader.writeUInt16LE(entry.method, 10);
      cdHeader.writeUInt16LE(entry.dosTime, 12);
      cdHeader.writeUInt16LE(entry.dosDate, 14);
      cdHeader.writeUInt32LE(entry.checksum, 16);
      cdHeader.writeUInt32LE(entry.compressedSize, 20);
      cdHeader.writeUInt32LE(entry.uncompressedSize, 24);
      cdHeader.writeUInt16LE(entry.nameBuf.length, 28);
      cdHeader.writeUInt16LE(0, 30); // extra length
      cdHeader.writeUInt16LE(0, 32); // comment length
      cdHeader.writeUInt16LE(0, 34); // disk number start
      cdHeader.writeUInt16LE(0, 36); // internal file attrs
      cdHeader.writeUInt32LE(0, 38); // external file attrs
      cdHeader.writeUInt32LE(entry.localHeaderOffset, 42);

      await writeChunk(outputStream, cdHeader);
      await writeChunk(outputStream, entry.nameBuf);
      centralDirSize += cdHeader.length + entry.nameBuf.length;
    }

    // 22-byte End of Central Directory Record
    const eocd = Buffer.allocUnsafe(22);
    eocd.writeUInt32LE(0x06054b50, 0); // signature
    eocd.writeUInt16LE(0, 4); // disk number
    eocd.writeUInt16LE(0, 6); // cd start disk
    eocd.writeUInt16LE(centralEntries.length, 8);
    eocd.writeUInt16LE(centralEntries.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(centralDirStart, 16);
    eocd.writeUInt16LE(0, 20); // comment length

    await writeChunk(outputStream, eocd);
    offset += centralDirSize + eocd.length;

    if (!outputStream.destroyed && !outputStream.writableEnded) {
      const finished = once(outputStream, 'finish');
      outputStream.end();
      await finished;
    }
    return { entryCount: centralEntries.length, totalBytes: offset };
  }

  return { addEntry, finalize };
}

module.exports = {
  crc32,
  createZipStreamer,
};
