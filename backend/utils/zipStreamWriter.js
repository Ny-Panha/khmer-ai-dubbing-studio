const zlib = require('zlib');
const { promisify } = require('util');

const deflateRawAsync = promisify(zlib.deflateRaw);

// Precompute standard IEEE 802.3 CRC-32 table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * Compute unsigned 32-bit CRC-32 checksum for a Buffer.
 * @param {Buffer} buffer
 * @returns {number}
 */
function computeCrc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Convert a JS Date into MS-DOS time and date 16-bit fields for PKZIP headers.
 * @param {Date} [date]
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Write a buffer chunk to a Node Writable stream with backpressure awareness.
 * @param {import('stream').Writable} stream
 * @param {Buffer} chunk
 * @returns {Promise<void>}
 */
function writeChunkToStream(stream, chunk) {
  return new Promise((resolve, reject) => {
    if (stream.destroyed || stream.writableEnded) {
      reject(new Error('Target stream closed before ZIP write completed'));
      return;
    }

    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Target stream closed during ZIP write'));
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
      stream.removeListener('drain', onDrain);
    };

    stream.once('error', onError);
    stream.once('close', onClose);

    const canContinue = stream.write(chunk);
    if (canContinue) {
      cleanup();
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

const ZIP_VERSION_NEEDED = 20; // PKZIP 2.0 (DEFLATE)
const ZIP_VERSION_MADE_BY = 20;
const ZIP_UTF8_FLAG = 0x0800; // Language encoding flag (EFS): UTF-8 filenames
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

/**
 * Zero-dependency streaming PKZIP 2.0 writer.
 * Streams Local File Headers + DEFLATE-compressed entry payloads directly to `outputStream`
 * without creating temporary ZIP files on disk.
 *
 * @param {import('stream').Writable} outputStream
 * @returns {{ addFile: (fileName: string, content: Buffer|string, options?: { date?: Date, compress?: boolean }) => Promise<void>, finalize: () => Promise<{ entryCount: number, totalBytes: number }> }}
 */
function createZipStreamWriter(outputStream) {
  if (!outputStream || typeof outputStream.write !== 'function') {
    throw new Error('createZipStreamWriter requires a writable stream');
  }

  const centralDirectoryEntries = [];
  let offset = 0;
  let finalized = false;

  async function addFile(fileName, content, options = {}) {
    if (finalized) {
      throw new Error('Cannot add files after ZIP archive has been finalized');
    }

    const cleanName = String(fileName || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .trim();
    if (!cleanName) {
      throw new Error('ZIP entry fileName is required');
    }

    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
    const crc32 = computeCrc32(rawBuf);
    const uncompressedSize = rawBuf.length;

    const shouldCompress = options.compress !== false && rawBuf.length > 0;
    let payloadBuf = rawBuf;
    let compressionMethod = ZIP_METHOD_STORE;

    if (shouldCompress) {
      const deflated = await deflateRawAsync(rawBuf, { level: zlib.constants.Z_DEFAULT_COMPRESSION });
      if (deflated.length < rawBuf.length) {
        payloadBuf = deflated;
        compressionMethod = ZIP_METHOD_DEFLATE;
      }
    }

    const compressedSize = payloadBuf.length;
    const { dosTime, dosDate } = toDosDateTime(options.date instanceof Date ? options.date : new Date());
    const localHeaderOffset = offset;

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(compressionMethod, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc32, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    await writeChunkToStream(outputStream, Buffer.concat([localHeader, nameBuf, payloadBuf]));
    offset += localHeader.length + nameBuf.length + payloadBuf.length;

    centralDirectoryEntries.push({
      nameBuf,
      compressionMethod,
      dosTime,
      dosDate,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  async function finalize() {
    if (finalized) {
      return { entryCount: centralDirectoryEntries.length, totalBytes: offset };
    }
    finalized = true;

    const centralDirOffset = offset;
    const cdBuffers = [];

    for (const entry of centralDirectoryEntries) {
      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0); // Central file header signature
      cdHeader.writeUInt16LE(ZIP_VERSION_MADE_BY, 4);
      cdHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
      cdHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
      cdHeader.writeUInt16LE(entry.compressionMethod, 10);
      cdHeader.writeUInt16LE(entry.dosTime, 12);
      cdHeader.writeUInt16LE(entry.dosDate, 14);
      cdHeader.writeUInt32LE(entry.crc32, 16);
      cdHeader.writeUInt32LE(entry.compressedSize, 20);
      cdHeader.writeUInt32LE(entry.uncompressedSize, 24);
      cdHeader.writeUInt16LE(entry.nameBuf.length, 28);
      cdHeader.writeUInt16LE(0, 30); // Extra field length
      cdHeader.writeUInt16LE(0, 32); // File comment length
      cdHeader.writeUInt16LE(0, 34); // Disk number start
      cdHeader.writeUInt16LE(0, 36); // Internal file attributes
      cdHeader.writeUInt32LE(0, 38); // External file attributes
      cdHeader.writeUInt32LE(entry.localHeaderOffset, 42);

      cdBuffers.push(cdHeader, entry.nameBuf);
    }

    const centralDirBuf = Buffer.concat(cdBuffers);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // End of central dir signature
    eocd.writeUInt16LE(0, 4); // Number of this disk
    eocd.writeUInt16LE(0, 6); // Disk where central directory starts
    eocd.writeUInt16LE(centralDirectoryEntries.length, 8);
    eocd.writeUInt16LE(centralDirectoryEntries.length, 10);
    eocd.writeUInt32LE(centralDirBuf.length, 12);
    eocd.writeUInt32LE(centralDirOffset, 16);
    eocd.writeUInt16LE(0, 20); // ZIP file comment length

    const trailer = Buffer.concat([centralDirBuf, eocd]);
    await writeChunkToStream(outputStream, trailer);
    offset += trailer.length;

    await new Promise((resolve, reject) => {
      if (outputStream.destroyed) {
        resolve();
        return;
      }
      outputStream.once('error', reject);
      outputStream.end(resolve);
    });

    return {
      entryCount: centralDirectoryEntries.length,
      totalBytes: offset,
    };
  }

  return { addFile, finalize };
}

module.exports = {
  computeCrc32,
  toDosDateTime,
  createZipStreamWriter,
};
