'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const express = require('express');

const { crc32 } = require('../utils/zipStreamWriter');
const {
  buildEpisodeSrtBuffer,
  buildAllSrtZipFileName,
  formatEpisodeSrtFileName,
} = require('../utils/episodeSrtExport');
const { registerSeriesSrtExportRoutes } = require('../routes/seriesSrtExportRoutes');

/**
 * Minimal PKZIP reader to independently verify central directory, local headers,
 * CRC-32, UTF-8 entry names, entry ordering, and decompressed bytes.
 */
function parseZipBuffer(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65558); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD signature not found');

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  assert.equal(centralDirOffset + centralDirSize, eocdOffset, 'Central directory bounds mismatch');

  const entries = [];
  let cursor = centralDirOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50, 'Central directory signature mismatch');
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    assert.equal(zipBuf.readUInt32LE(localHeaderOffset), 0x04034b50, 'Local header signature mismatch');
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const rawPayload = zipBuf.subarray(dataStart, dataStart + compressedSize);

    const content = method === 8
      ? zlib.inflateRawSync(rawPayload)
      : (method === 0 ? Buffer.from(rawPayload) : (() => { throw new Error(`Unsupported method ${method}`); })());

    assert.equal(content.length, uncompressedSize, `Uncompressed size mismatch for ${name}`);
    assert.equal(crc32(content), expectedCrc, `CRC-32 mismatch for ${name}`);

    entries.push({ name, content, method, crc: expectedCrc, compressedSize, uncompressedSize });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function createTempProjectFixture(tmpRoot, { seriesId = 'demo_drama', title = 'My Drama', episodes = [] } = {}) {
  const uploadsDir = path.join(tmpRoot, 'uploads');
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  fs.mkdirSync(seriesDir, { recursive: true });

  const manifestEpisodes = episodes.map((ep) => ({
    id: ep.id,
    episodeNumber: ep.episodeNumber,
    title: `Episode ${ep.episodeNumber}`,
    ...(ep.manifestExtra || {}),
  }));

  fs.writeFileSync(
    path.join(seriesDir, 'series.json'),
    JSON.stringify({ id: seriesId, title, episodes: manifestEpisodes }, null, 2),
    'utf8'
  );

  for (const ep of episodes) {
    if (ep.skipDataFile) continue;
    const epDir = path.join(seriesDir, 'episodes', ep.id);
    fs.mkdirSync(epDir, { recursive: true });
    fs.writeFileSync(
      path.join(epDir, 'episode-data.json'),
      JSON.stringify(ep.data || {}, null, 2),
      'utf8'
    );
  }

  return { uploadsDir, seriesDir };
}

function startTestServer(uploadsDir) {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerSeriesSrtExportRoutes(router, { uploadsDir });
  app.use('/api/series', router);

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function httpRequestBuffer(url, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('zip filename and episode name helpers format cleanly with Unicode & zero padding', () => {
  assert.equal(formatEpisodeSrtFileName(1), 'EP001.km.srt');
  assert.equal(formatEpisodeSrtFileName(12), 'EP012.km.srt');
  assert.equal(formatEpisodeSrtFileName(150), 'EP150.km.srt');
  assert.equal(formatEpisodeSrtFileName(1000, { padWidth: 4 }), 'EP1000.km.srt');

  const ascii = buildAllSrtZipFileName('Island Of War Gods');
  assert.equal(ascii.utf8FileName, 'Island_Of_War_Gods_all_srt.zip');
  assert.equal(ascii.asciiFileName, 'Island_Of_War_Gods_all_srt.zip');

  const unicode = buildAllSrtZipFileName('醉醒见红本，三十天约定第四季');
  assert.equal(unicode.utf8FileName, '醉醒见红本，三十天约定第四季_all_srt.zip');
  assert.equal(unicode.asciiFileName, 'all_episodes_srt.zip');

  const empty = buildAllSrtZipFileName('   ');
  assert.equal(empty.utf8FileName, 'all_episodes_srt.zip');
  assert.equal(empty.asciiFileName, 'all_episodes_srt.zip');
});

test('download-all-srt respects selection, reports skipped EPs, and is byte-identical to single SRT', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-srt-zip-'));
  let server = null;
  try {
    const episodes = [
      {
        id: 'ep_1',
        episodeNumber: 1,
        data: {
          scriptData: {
            segments: [
              {
                startSec: 0.5,
                endSec: 2.25,
                originalChineseText: '你好',
                khmerText: 'សួស្តី',
              },
              {
                startSec: 3,
                endSec: 5.1,
                originalChineseText: '欢迎回来',
                khmerTranslatedText: 'សូមស្វាគមន៍ត្រឡប់មកវិញ',
              },
            ],
          },
        },
      },
      {
        id: 'ep_2',
        episodeNumber: 2,
        // Chinese-only OCR pending (no Khmer translation) -> must be skipped
        data: {
          status: 'ocr_ready',
          scriptData: {
            ocrOnly: true,
            segments: [
              { startSec: 1, endSec: 2, originalChineseText: '还没有翻译', khmerText: '' },
            ],
          },
        },
      },
      {
        id: 'ep_3',
        episodeNumber: 3,
        data: {
          scriptData: {
            segments: [
              { startSec: 10.123, endSec: 12.456, textKh: 'ភាគបីនិយាយខ្មែរ' },
            ],
          },
        },
      },
      {
        id: 'ep_4',
        episodeNumber: 4,
        skipDataFile: true, // missing episode-data.json -> must be skipped
      },
      {
        id: 'ep_5',
        episodeNumber: 5,
        data: {
          scriptData: {
            segments: [
              { startSec: 0, endSec: 1.5, khmer: 'មិនត្រូវបានជ្រើស' },
            ],
          },
        },
      },
    ];

    const { uploadsDir } = createTempProjectFixture(tmpRoot, {
      seriesId: 'test_series',
      title: 'My Drama: S1',
      episodes,
    });
    const started = await startTestServer(uploadsDir);
    server = started.server;

    // 1. 0 selected -> HTTP 400 with clear error
    const emptyRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: [] },
    });
    assert.equal(emptyRes.status, 400);
    const emptyJson = JSON.parse(emptyRes.buffer.toString('utf8'));
    assert.equal(emptyJson.success, false);
    assert.match(emptyJson.error, /No episodes selected/i);

    // 2. Only skipped EPs selected -> HTTP 400 (never emits empty zip)
    const noneReadyRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: ['ep_2', 'ep_4'] },
    });
    assert.equal(noneReadyRes.status, 400);
    const noneReadyJson = JSON.parse(noneReadyRes.buffer.toString('utf8'));
    assert.equal(noneReadyJson.includedCount, 0);
    assert.equal(noneReadyJson.skippedCount, 2);
    assert.deepEqual(noneReadyJson.skippedEpisodes, [2, 4]);

    // 3. Select EPs 1..4 in scrambled order (EP5 NOT selected)
    const zipRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: ['ep_4', 'ep_3', 'ep_1', 'ep_2'] },
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers['content-type'], 'application/zip');
    assert.match(zipRes.headers['content-disposition'], /My_Drama_S1_all_srt\.zip/);
    assert.equal(zipRes.headers['x-srt-included-count'], '2');
    assert.equal(zipRes.headers['x-srt-skipped-count'], '2');
    assert.deepEqual(JSON.parse(decodeURIComponent(zipRes.headers['x-srt-skipped-episodes'])), [2, 4]);

    const entries = parseZipBuffer(zipRes.buffer);
    assert.deepEqual(entries.map((e) => e.name), ['EP001.km.srt', 'EP003.km.srt']);

    // 4. Byte-identical comparison against single-EP SRT download endpoint
    for (const [entry, epId] of [[entries[0], 'ep_1'], [entries[1], 'ep_3']]) {
      const singleRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/episodes/${epId}/srt`);
      assert.equal(singleRes.status, 200);
      assert.ok(entry.content.equals(singleRes.buffer), `ZIP entry ${entry.name} must be byte-identical to single SRT download`);
      // Verify UTF-8 BOM prefix
      assert.deepEqual(entry.content.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    }

    // 5. Khmer-only episode with canonical `khmerText` matches frontend `segmentsToBridgeCues` + `cuesToSrtString` byte-for-byte
    const { segmentsToBridgeCues, cuesToSrtString } = await import('../../frontend/src/utils/chatgptSrtBridge.js');
    const khmerOnlySegs = [
      { startSec: 10.123, endSec: 12.456, khmerText: 'ភាគបីនិយាយខ្មែរ', textKh: 'ភាគបីនិយាយខ្មែរ' },
    ];
    const backendKmBuf = buildEpisodeSrtBuffer(khmerOnlySegs, { lang: 'km' });
    const frontendCues = segmentsToBridgeCues(khmerOnlySegs);
    const frontendSrtBuf = Buffer.from('\uFEFF' + cuesToSrtString(frontendCues, (c) => (c.sourceText || c.text || c.existingKhmer || '')), 'utf8');
    assert.ok(backendKmBuf.equals(frontendSrtBuf), 'Backend Khmer SRT buffer must match frontend cuesToSrtString byte-for-byte');
    // And canonical textKh-only episode (ep_3) also exports cleanly in EP003.km.srt
    const ep3Expected = buildEpisodeSrtBuffer(episodes[2].data.scriptData.segments, { lang: 'km' });
    assert.ok(entries[1].content.equals(ep3Expected));

    // 6. Path traversal in seriesId is safely rejected / does not escape uploadsDir
    const traversalRes = await httpRequestBuffer(`${started.baseUrl}/api/series/..%2F..%2Fetc/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: ['ep_1'] },
    });
    assert.ok(traversalRes.status === 400 || traversalRes.status === 404);

    // Verify no Chinese text leaked into EP001.km.srt
    const ep1Text = entries[0].content.toString('utf8');
    assert.match(ep1Text, /សួស្តី/);
    assert.ok(!/[\u4e00-\u9fff]/.test(ep1Text), 'Chinese text must not leak into Khmer SRT');

    // Verify zero temp zip files created anywhere inside tmpRoot
    const allFiles = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else allFiles.push(full);
      }
    };
    walk(tmpRoot);
    assert.equal(allFiles.filter((f) => f.endsWith('.zip')).length, 0, 'No temp .zip files should be written on disk');
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('download-all-srt streams 150 episodes rapidly in sorted EP001..EP150 order', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-srt-150-'));
  let server = null;
  try {
    const episodes = Array.from({ length: 150 }, (_, idx) => {
      const epNum = idx + 1;
      return {
        id: `ep_${epNum}`,
        episodeNumber: epNum,
        data: {
          scriptData: {
            segments: [
              { startSec: 0, endSec: 2, khmerText: `ភាគទី ${epNum} ឃ្លាទី 1` },
              { startSec: 2.5, endSec: 4.5, khmerText: `ភាគទី ${epNum} ឃ្លាទី 2` },
            ],
          },
        },
      };
    });

    const { uploadsDir } = createTempProjectFixture(tmpRoot, {
      seriesId: 'drama_150',
      title: '醉醒见红本，三十天约定第四季',
      episodes,
    });
    const started = await startTestServer(uploadsDir);
    server = started.server;

    const reversedIds = episodes.map((e) => e.id).reverse();
    const startMs = Date.now();
    const zipRes = await httpRequestBuffer(`${started.baseUrl}/api/series/drama_150/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: reversedIds },
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers['x-srt-included-count'], '150');
    assert.equal(zipRes.headers['x-srt-skipped-count'], '0');
    assert.match(zipRes.headers['content-disposition'], /filename\*=UTF-8''/);
    assert.ok(elapsedMs < 5000, `150 episodes should zip quickly, took ${elapsedMs}ms`);

    const entries = parseZipBuffer(zipRes.buffer);
    assert.equal(entries.length, 150);
    assert.equal(entries[0].name, 'EP001.km.srt');
    assert.equal(entries[149].name, 'EP150.km.srt');
    assert.match(entries[149].content.toString('utf8'), /ភាគទី 150 ឃ្លាទី 2/);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('frontend helper & BatchQueueSection wiring match requirements', async () => {
  const { checkEpisodeHasSrtReady } = await import('../../frontend/src/components/dashboard/geminiRouteHelpers.js');
  const { parseContentDispositionFilename } = await import('../../frontend/src/services/api/subtitlesApi.js');

  assert.equal(checkEpisodeHasSrtReady(null), false);
  assert.equal(checkEpisodeHasSrtReady({ id: 'ep_1', isSummary: true, summaryStats: { n: 10, ocr: 0 } }), true);
  assert.equal(checkEpisodeHasSrtReady({ id: 'ep_2', isSummary: true, summaryStats: { n: 10, ocr: 1 } }), false);
  assert.equal(checkEpisodeHasSrtReady({ id: 'ep_3', isSummary: true, summaryStats: { n: 0, ocr: 0 } }), false);
  assert.equal(
    checkEpisodeHasSrtReady({
      id: 'ep_4',
      scriptData: { segments: [{ textKh: 'សួស្តី' }] },
    }),
    true
  );
  assert.equal(
    checkEpisodeHasSrtReady({
      id: 'ep_5',
      scriptData: { segments: [{ originalChineseText: '你好' }] },
    }),
    false
  );

  assert.equal(
    parseContentDispositionFilename(
      `attachment; filename="all_episodes_srt.zip"; filename*=UTF-8''${encodeURIComponent('醉醒见红本_all_srt.zip')}`
    ),
    '醉醒见红本_all_srt.zip'
  );
  assert.equal(
    parseContentDispositionFilename('attachment; filename="Island_all_srt.zip"'),
    'Island_all_srt.zip'
  );

  const uiPath = path.resolve(__dirname, '../../frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx');
  const uiSrc = fs.readFileSync(uiPath, 'utf8');
  assert.match(uiSrc, /ទាញយក SRT ទាំងអស់ \(Download All SRT\)/);
  assert.match(uiSrc, /data-testid="btn-download-all-srt"/);
  assert.match(uiSrc, /data-testid="download-all-srt-report"/);
  assert.match(uiSrc, /data-testid="btn-retry-download-all-srt"/);
});
