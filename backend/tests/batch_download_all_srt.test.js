'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const {
  buildEpisodeSrtBuffer,
  buildAllSrtFileName,
  formatEpisodeSrtFileName,
  resolveEpisodeDurationSec,
} = require('../utils/episodeSrtExport');
const { registerSeriesSrtExportRoutes } = require('../routes/seriesSrtExportRoutes');

function parseSrtBlocks(rawText) {
  const clean = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  return clean.split(/\n\n+/).map((block) => {
    const lines = block.split('\n');
    return {
      index: Number(lines[0]),
      timing: lines[1] || '',
      text: lines.slice(2).join('\n'),
    };
  });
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

test('merged SRT filename, episode name, and duration helpers format cleanly', () => {
  assert.equal(formatEpisodeSrtFileName(1), 'EP001.km.srt');
  assert.equal(formatEpisodeSrtFileName(150), 'EP150.km.srt');

  const ascii = buildAllSrtFileName('Island Of War Gods');
  assert.equal(ascii.utf8FileName, 'Island_Of_War_Gods_all_srt.km.srt');
  assert.equal(ascii.asciiFileName, 'Island_Of_War_Gods_all_srt.km.srt');

  const unicode = buildAllSrtFileName('醉醒见红本，三十天约定第四季');
  assert.equal(unicode.utf8FileName, '醉醒见红本，三十天约定第四季_all_srt.km.srt');
  assert.equal(unicode.asciiFileName, 'all_episodes_srt.km.srt');

  const empty = buildAllSrtFileName('   ');
  assert.equal(empty.utf8FileName, 'all_episodes_srt.km.srt');
  assert.equal(empty.asciiFileName, 'all_episodes_srt.km.srt');

  assert.equal(resolveEpisodeDurationSec({ metadata: { duration: 60.5 } }, [{ startSec: 0, endSec: 59 }]), 60.5);
  assert.equal(resolveEpisodeDurationSec({}, [{ startSec: 1, endSec: 42.25 }]), 42.25);
});

test('download-all-srt merges selected EPs into one .km.srt with cumulative timestamps and skipped report', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-srt-merge-'));
  let server = null;
  try {
    const episodes = [
      {
        id: 'ep_1',
        episodeNumber: 1,
        data: {
          metadata: { duration: 60 },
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
          metadata: { duration: 60 },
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
          metadata: { duration: 45 },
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
          metadata: { duration: 30 },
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

    // 2. Only skipped EPs selected -> HTTP 400
    const noneReadyRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: ['ep_2', 'ep_4'] },
    });
    assert.equal(noneReadyRes.status, 400);
    const noneReadyJson = JSON.parse(noneReadyRes.buffer.toString('utf8'));
    assert.equal(noneReadyJson.includedCount, 0);
    assert.equal(noneReadyJson.skippedCount, 2);
    assert.deepEqual(noneReadyJson.skippedEpisodes, [2, 4]);

    // 3. Single selected EP -> 100% byte-identical to single-EP SRT download endpoint
    const singleBatchRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: ['ep_1'] },
    });
    const singleEpRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/episodes/ep_1/srt`);
    assert.equal(singleBatchRes.status, 200);
    assert.equal(singleEpRes.status, 200);
    assert.ok(
      singleBatchRes.buffer.equals(singleEpRes.buffer),
      'Single-episode batch SRT must be byte-identical to single-episode SRT download'
    );

    // 4. Select EPs 1..4 in scrambled order (EP5 NOT selected) -> single merged .km.srt
    const mergedRes = await httpRequestBuffer(`${started.baseUrl}/api/series/test_series/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: ['ep_4', 'ep_3', 'ep_1', 'ep_2'] },
    });
    assert.equal(mergedRes.status, 200);
    assert.match(mergedRes.headers['content-type'], /text\/plain/i);
    assert.match(mergedRes.headers['content-disposition'], /My_Drama_S1_all_srt\.km\.srt/);
    assert.equal(mergedRes.headers['x-srt-included-count'], '2');
    assert.equal(mergedRes.headers['x-srt-skipped-count'], '2');
    assert.equal(mergedRes.headers['x-srt-total-cues'], '3');
    assert.deepEqual(JSON.parse(decodeURIComponent(mergedRes.headers['x-srt-skipped-episodes'])), [2, 4]);

    // UTF-8 BOM prefix
    assert.deepEqual(mergedRes.buffer.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));

    const text = mergedRes.buffer.toString('utf8');
    assert.ok(!/[\u4e00-\u9fff]/.test(text), 'Chinese text must not leak into Khmer SRT');
    assert.ok(!text.includes('មិនត្រូវបានជ្រើស'), 'Unselected EP5 must not be included');

    const blocks = parseSrtBlocks(text);
    assert.equal(blocks.length, 3);
    assert.deepEqual(blocks.map((b) => b.index), [1, 2, 3]);
    assert.equal(blocks[0].timing, '00:00:00,500 --> 00:00:02,250');
    assert.equal(blocks[0].text, 'សួស្តី');
    assert.equal(blocks[1].timing, '00:00:03,000 --> 00:00:05,100');
    assert.equal(blocks[1].text, 'សូមស្វាគមន៍ត្រឡប់មកវិញ');
    // EP3 shifted by EP1 duration (60s): 60 + 10.123 = 00:01:10,123
    assert.equal(blocks[2].timing, '00:01:10,123 --> 00:01:12,456');
    assert.equal(blocks[2].text, 'ភាគបីនិយាយខ្មែរ');

    // 5. Khmer-only episode matches frontend `segmentsToBridgeCues` + `cuesToSrtString` byte-for-byte
    const { segmentsToBridgeCues, cuesToSrtString } = await import('../../frontend/src/utils/chatgptSrtBridge.js');
    const khmerOnlySegs = [
      { startSec: 10.123, endSec: 12.456, khmerText: 'ភាគបីនិយាយខ្មែរ', textKh: 'ភាគបីនិយាយខ្មែរ' },
    ];
    const backendKmBuf = buildEpisodeSrtBuffer(khmerOnlySegs, { lang: 'km' });
    const frontendCues = segmentsToBridgeCues(khmerOnlySegs);
    const frontendSrtBuf = Buffer.from('\uFEFF' + cuesToSrtString(frontendCues, (c) => (c.sourceText || c.text || c.existingKhmer || '')), 'utf8');
    assert.ok(backendKmBuf.equals(frontendSrtBuf), 'Backend Khmer SRT buffer must match frontend cuesToSrtString byte-for-byte');

    // 6. Path traversal rejected & zero temp files written
    const traversalRes = await httpRequestBuffer(`${started.baseUrl}/api/series/..%2F..%2Fetc/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: ['ep_1'] },
    });
    assert.ok(traversalRes.status === 400 || traversalRes.status === 404);

    const allFiles = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else allFiles.push(full);
      }
    };
    walk(tmpRoot);
    assert.equal(allFiles.filter((f) => f.endsWith('.srt') || f.endsWith('.zip')).length, 0);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('download-all-srt streams 150 episodes rapidly into one ordered continuous .km.srt', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-srt-150-'));
  let server = null;
  try {
    const episodes = Array.from({ length: 150 }, (_, idx) => {
      const epNum = idx + 1;
      return {
        id: `ep_${epNum}`,
        episodeNumber: epNum,
        data: {
          metadata: { duration: 60 },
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
    const srtRes = await httpRequestBuffer(`${started.baseUrl}/api/series/drama_150/download-all-srt`, {
      method: 'POST',
      body: { episodeIds: reversedIds },
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(srtRes.status, 200);
    assert.equal(srtRes.headers['x-srt-included-count'], '150');
    assert.equal(srtRes.headers['x-srt-skipped-count'], '0');
    assert.equal(srtRes.headers['x-srt-total-cues'], '300');
    assert.match(srtRes.headers['content-disposition'], /filename\*=UTF-8''.*_all_srt\.km\.srt/);
    assert.ok(elapsedMs < 5000, `150 episodes should merge quickly, took ${elapsedMs}ms`);

    const blocks = parseSrtBlocks(srtRes.buffer.toString('utf8'));
    assert.equal(blocks.length, 300);
    assert.equal(blocks[0].index, 1);
    assert.equal(blocks[0].timing, '00:00:00,000 --> 00:00:02,000');
    assert.equal(blocks[0].text, 'ភាគទី 1 ឃ្លាទី 1');
    // EP150 offset = 149 * 60 = 8940s = 02:29:00
    assert.equal(blocks[299].index, 300);
    assert.equal(blocks[299].timing, '02:29:02,500 --> 02:29:04,500');
    assert.equal(blocks[299].text, 'ភាគទី 150 ឃ្លាទី 2');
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
    parseContentDispositionFilename(
      `attachment; filename="all_episodes_srt.km.srt"; filename*=UTF-8''${encodeURIComponent('醉醒见红本_all_srt.km.srt')}`
    ),
    '醉醒见红本_all_srt.km.srt'
  );
  assert.equal(
    parseContentDispositionFilename('attachment; filename="Island_all_srt.km.srt"'),
    'Island_all_srt.km.srt'
  );

  const uiPath = path.resolve(__dirname, '../../frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx');
  const uiSrc = fs.readFileSync(uiPath, 'utf8');
  assert.match(uiSrc, /ទាញយក SRT ទាំងអស់ \(Download All SRT\)/);
  assert.match(uiSrc, /data-testid="btn-download-all-srt"/);
  assert.match(uiSrc, /data-testid="download-all-srt-report"/);
  assert.match(uiSrc, /data-testid="btn-retry-download-all-srt"/);
});
