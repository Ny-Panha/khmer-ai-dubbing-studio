const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');
const express = require('express');

const {
  UTF8_BOM,
  SCAN_ONLY_SRT_FILENAME,
  formatEpisodeSrtFileName,
  formatSrtTimestamp,
  normalizeScanCues,
  buildChineseSrtContent,
  getScanOnlySrtPath,
  scanEpisodeSubtitleOnly,
  readEpisodeScanSrtFile,
  resolveBatchScanSrtEntries,
} = require('../services/scanSubtitleOnlyService');
const { computeCrc32 } = require('../utils/zipStreamWriter');
const { getProjectsDir } = require('../services/episode/episodeLocking');
const {
  saveSeriesMetadataAsync,
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
} = require('../services/episode/episodeStorageAsync');
const { buildEpisodeSummary } = require('../services/episode/episodeSummary');
const { syncSeriesMetadataSafely } = require('../services/episode/episodeSync');
const seriesScanSrtRoutes = require('../routes/seriesScanSrtRoutes');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const KHMER_CHAR_REGEX = /[\u1780-\u17FF]/;

/**
 * Minimal PKZIP 2.0 parser to verify streamed ZIP archives byte-for-byte
 * (signature, CRC-32, DEFLATE/STORE inflation, UTF-8 filenames, entry order).
 */
function parseZipBuffer(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length >= 22, 'ZIP buffer too small');
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'EOCD signature not found');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, `Invalid central directory signature at entry ${i}`);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc32 = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const fileName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localHeaderOffset), 0x04034b50, `Invalid local header for ${fileName}`);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = buf.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = Buffer.from(rawPayload);
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawPayload);
    } else {
      assert.fail(`Unsupported ZIP compression method ${method} for ${fileName}`);
    }

    assert.equal(data.length, uncompressedSize, `Uncompressed size mismatch for ${fileName}`);
    assert.equal(computeCrc32(data), crc32, `CRC-32 mismatch for ${fileName}`);
    entries.push({ fileName, flags, method, crc32, data, text: data.toString('utf8') });
  }

  return entries;
}

function findFilesRecursive(dir, predicate) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findFilesRecursive(fullPath, predicate));
    } else if (predicate(fullPath, entry.name)) {
      found.push(fullPath);
    }
  }
  return found;
}

async function createDummyVideoFile(targetPath) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  await fsp.writeFile(targetPath, Buffer.from('FAKE_MP4_HEADER_FOR_TEST'));
  return targetPath;
}

async function httpRequest(baseUrl, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(
      url,
      {
        method,
        headers: payload
          ? {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
          }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json = null;
          if ((res.headers['content-type'] || '').includes('application/json')) {
            try {
              json = JSON.parse(buffer.toString('utf8'));
            } catch (_) {
              json = null;
            }
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text: buffer.toString('utf8'),
            json,
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Batch Scan Subtitle Only (.zh.srt) — Isolated Verification Suite', () => {
  let tmpRoot;
  let isolatedProjectsDir;
  let routeServer;
  let routeBaseUrl;

  before(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'scan-subtitle-only-test-'));
    isolatedProjectsDir = path.join(tmpRoot, 'projects');
    await fsp.mkdir(isolatedProjectsDir, { recursive: true });

    const app = express();
    app.use(express.json());
    app.use('/api/series', seriesScanSrtRoutes);
    routeServer = http.createServer(app);
    await new Promise((resolve) => routeServer.listen(0, '127.0.0.1', resolve));
    const { port } = routeServer.address();
    routeBaseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (routeServer) {
      await new Promise((resolve) => routeServer.close(resolve));
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('1. Produces EP001.zh.srt with UTF-8 BOM, 1:1 Chinese cues + timing, and ZERO Khmer', async () => {
    const seriesId = 'scan_test_basic';
    const videoPath = await createDummyVideoFile(
      path.join(isolatedProjectsDir, seriesId, 'episodes', 'ep_1', 'video', 'source.mp4')
    );

    await saveSeriesMetadataAsync(
      {
        id: seriesId,
        title: 'Chinese Drama Test',
        episodes: [
          {
            id: 'ep_1',
            episodeNumber: 1,
            title: 'EP 1',
            status: 'pending',
            sourceVideoPath: videoPath,
          },
        ],
      },
      { projectsDir: isolatedProjectsDir }
    );

    const sampleVisualCues = [
      { startSec: 1.25, endSec: 3.5, text: '你好，欢迎来到这里。' },
      { startSec: 4.0, endSec: 5.0, text: '   ' }, // empty cue must be skipped
      { startSec: 5.5, endSec: 8.75, originalChineseText: '今天我们必须出发！' },
    ];

    const result = await scanEpisodeSubtitleOnly({
      seriesId,
      episodeId: 'ep_1',
      pipelineMode: 'fast_ocr',
      projectsDir: isolatedProjectsDir,
      deps: {
        aiClient: null,
        analyzeSourceMedia: async () => ({ durationSec: 42.5, width: 1080, height: 1920 }),
        extractChineseSubtitles: async () => ({ visualSegments: sampleVisualCues }),
        deduplicateFastOcrCues: (segs) => segs,
      },
    });

    assert.equal(result.success, true);
    assert.equal(result.episodeId, 'ep_1');
    assert.equal(result.episodeNumber, 1);
    assert.equal(result.scanOnlySrt.status, 'ready');
    assert.equal(result.scanOnlySrt.cueCount, 2);
    assert.equal(result.scanOnlySrt.fileName, 'EP001.zh.srt');
    assert.equal(result.scanOnlySrt.mode, 'fast_ocr');
    assert.equal(result.scanOnlySrt.cues, undefined, 'API response summary should omit heavy cues array');

    const srtPath = getScanOnlySrtPath(path.join(isolatedProjectsDir, seriesId), 'ep_1');
    assert.equal(path.basename(srtPath), SCAN_ONLY_SRT_FILENAME);
    assert.ok(fs.existsSync(srtPath), 'scan-only.zh.srt should exist on disk');

    const diskContent = await fsp.readFile(srtPath, 'utf8');
    assert.ok(diskContent.startsWith(UTF8_BOM), 'SRT file must start with UTF-8 BOM');
    assert.ok(!KHMER_CHAR_REGEX.test(diskContent), 'SRT file must contain ZERO Khmer characters');

    const expectedSrt =
      UTF8_BOM +
      '1\n00:00:01,250 --> 00:00:03,500\n你好，欢迎来到这里。\n\n' +
      '2\n00:00:05,500 --> 00:00:08,750\n今天我们必须出发！\n';
    assert.equal(diskContent, expectedSrt);

    const fileInfo = await readEpisodeScanSrtFile({
      seriesId,
      episodeId: 'ep_1',
      projectsDir: isolatedProjectsDir,
    });
    assert.equal(fileInfo.fileName, 'EP001.zh.srt');
    assert.equal(fileInfo.cueCount, 2);
    assert.equal(fileInfo.contentBuffer.toString('utf8'), expectedSrt);
  });

  it('2. Invokes ZERO translation API calls (no Stage 6/7, no Gemini translation, no Khmer)', async () => {
    // Static architecture assertion: scanSubtitleOnlyService must never import translation modules
    const serviceSource = await fsp.readFile(
      path.join(REPO_ROOT, 'backend', 'services', 'scanSubtitleOnlyService.js'),
      'utf8'
    );
    for (const forbidden of [
      'stage6_translateKhmerScript',
      'stage7_',
      'generateModeSpecificScript',
      'translateAndValidateKhmer',
      'buildCastSheet',
      'dubbingPipeline',
    ]) {
      assert.ok(
        !serviceSource.includes(forbidden),
        `scanSubtitleOnlyService.js must NEVER reference translation symbol "${forbidden}"`
      );
    }

    // Runtime spy assertion across BOTH fast_ocr and standard modes
    const stage6Module = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
    const stage7Module = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');
    const origGenerateModeSpecificScript = stage6Module.generateModeSpecificScript;
    const origTranslateAndValidateKhmer = stage7Module.translateAndValidateKhmer;

    let translationCallCount = 0;
    let geminiGenerateContentCalls = 0;

    stage6Module.generateModeSpecificScript = async () => {
      translationCallCount += 1;
      throw new Error('FORBIDDEN: generateModeSpecificScript called in Scan Only!');
    };
    stage7Module.translateAndValidateKhmer = async () => {
      translationCallCount += 1;
      throw new Error('FORBIDDEN: translateAndValidateKhmer called in Scan Only!');
    };

    const fakeAiClient = {
      models: {
        generateContent: async () => {
          geminiGenerateContentCalls += 1;
          throw new Error('FORBIDDEN: Gemini generateContent called unexpectedly');
        },
      },
    };

    try {
      const seriesId = 'scan_test_zero_translation';
      const videoPath = await createDummyVideoFile(
        path.join(isolatedProjectsDir, seriesId, 'episodes', 'ep_1', 'video', 'source.mp4')
      );
      await saveSeriesMetadataAsync(
        {
          id: seriesId,
          title: 'Zero Translation Check',
          episodes: [{ id: 'ep_1', episodeNumber: 1, sourceVideoPath: videoPath }],
        },
        { projectsDir: isolatedProjectsDir }
      );

      let audioAnalyzeCalls = 0;
      let reconcileCalls = 0;

      const standardRes = await scanEpisodeSubtitleOnly({
        seriesId,
        episodeId: 'ep_1',
        pipelineMode: 'standard',
        projectsDir: isolatedProjectsDir,
        deps: {
          aiClient: fakeAiClient,
          analyzeSourceMedia: async () => ({ durationSec: 30, width: 720, height: 1280 }),
          extractChineseSubtitles: async () => ({
            visualSegments: [{ startSec: 0.5, endSec: 2.0, text: '不要动！' }],
            rawObservations: [],
          }),
          analyzeDialogueAudio: async () => {
            audioAnalyzeCalls += 1;
            return { audioSegments: [{ startSec: 0.5, endSec: 2.0, text: '不要动！' }] };
          },
          reconcileTimelineEvidence: async ({ visualSegments }) => {
            reconcileCalls += 1;
            return { reconciledSegments: visualSegments };
          },
        },
      });

      assert.equal(standardRes.success, true);
      assert.equal(standardRes.scanOnlySrt.mode, 'standard');
      assert.equal(audioAnalyzeCalls, 1, 'standard mode should run Stage 4 audio analysis');
      assert.equal(reconcileCalls, 1, 'standard mode should run Stage 5 reconciliation');
      assert.equal(translationCallCount, 0, 'ZERO translation calls allowed');
      assert.equal(geminiGenerateContentCalls, 0, 'ZERO Gemini translation generateContent calls allowed');
    } finally {
      stage6Module.generateModeSpecificScript = origGenerateModeSpecificScript;
      stage7Module.translateAndValidateKhmer = origTranslateAndValidateKhmer;
    }
  });

  it('3. Leaves existing Khmer scriptData & Step 1-4 status 100% byte-identical; re-run replaces only scanOnlySrt', async () => {
    const seriesId = 'scan_test_preserve_khmer';
    const videoPath = await createDummyVideoFile(
      path.join(isolatedProjectsDir, seriesId, 'episodes', 'ep_1', 'video', 'source.mp4')
    );

    const originalKhmerScriptData = {
      title: 'ភាគទី ១ - សាកល្បង',
      language: 'km',
      segments: [
        {
          id: 1,
          startSec: 1.0,
          endSec: 3.2,
          text: 'សួស្តី! តើអ្នកសុខសប្បាយជាទេ?',
          originalChineseText: '你好，你好吗？',
          speakerId: 'SPK_1',
          gender: 'male',
          audioUrl: '/uploads/projects/scan_test_preserve_khmer/episodes/ep_1/audio/seg_1.mp3',
        },
        {
          id: 2,
          startSec: 4.0,
          endSec: 6.8,
          text: 'ខ្ញុំសុខសប្បាយជាទេ អរគុណ!',
          originalChineseText: '我很好，谢谢！',
          speakerId: 'SPK_2',
          gender: 'female',
          audioUrl: '/uploads/projects/scan_test_preserve_khmer/episodes/ep_1/audio/seg_2.mp3',
        },
      ],
    };

    const initialEpisode = {
      id: 'ep_1',
      episodeNumber: 1,
      title: 'ភាគ 1',
      status: 'completed',
      generationMode: 'standard',
      audioGenerated: true,
      hasAudio: true,
      audioOutdated: false,
      autoFitted: true,
      autoFitVersion: 2,
      isDemucsDone: true,
      hasDemucs: true,
      separationPreset: 'turbo',
      cleanBgmMode: 'turbo',
      renderedVideo: { url: '/uploads/fake/rendered.mp4', renderedAt: 1700000000000 },
      sourceVideoPath: videoPath,
      scriptData: originalKhmerScriptData,
    };

    await saveSeriesMetadataAsync(
      { id: seriesId, title: 'Khmer Preservation Drama', episodes: [initialEpisode] },
      { projectsDir: isolatedProjectsDir }
    );

    const extractProtectedFields = (ep) => {
      const {
        scanOnlySrt: _scan,
        scanOnlySrtSummary: _scanSummary,
        lastModified: _mod,
        summaryStats,
        ...rest
      } = ep;
      const {
        scanSrtReady: _sr,
        scanSrtCueCount: _sc,
        ...protectedSummaryStats
      } = summaryStats || {};
      return { ...rest, summaryStats: protectedSummaryStats };
    };

    const beforeEp = await readEpisodeMetadataAsync(seriesId, 'ep_1', {
      projectsDir: isolatedProjectsDir,
      skipDiskHydration: true,
    });
    const beforeProtected = extractProtectedFields(beforeEp);

    // First Scan Only run
    await scanEpisodeSubtitleOnly({
      seriesId,
      episodeId: 'ep_1',
      pipelineMode: 'fast_ocr',
      projectsDir: isolatedProjectsDir,
      deps: {
        aiClient: null,
        analyzeSourceMedia: async () => ({ durationSec: 60, width: 1080, height: 1920 }),
        extractChineseSubtitles: async () => ({
          visualSegments: [{ startSec: 1.0, endSec: 3.2, text: '第一版中文字幕' }],
        }),
        deduplicateFastOcrCues: (segs) => segs,
      },
    });

    const afterFirstEp = await readEpisodeMetadataAsync(seriesId, 'ep_1', {
      projectsDir: isolatedProjectsDir,
      skipDiskHydration: true,
    });
    const firstScan = afterFirstEp.scanOnlySrt;
    assert.deepEqual(
      extractProtectedFields(afterFirstEp),
      beforeProtected,
      'All existing Khmer scriptData & Step 1-4 fields must remain 100% byte-identical'
    );
    assert.equal(firstScan.status, 'ready');
    assert.equal(firstScan.cueCount, 1);
    assert.equal(firstScan.cues[0].text, '第一版中文字幕');

    // Summary payload (?summary=1) must expose scanOnlySrtSummary & summaryStats without hydrating cues
    const summaryEp = buildEpisodeSummary(afterFirstEp);
    assert.equal(summaryEp.scanOnlySrt, undefined, 'Summary must not carry heavy scanOnlySrt.cues');
    assert.equal(summaryEp.scanOnlySrtSummary?.ready, true);
    assert.equal(summaryEp.scanOnlySrtSummary?.cueCount, 1);
    assert.equal(summaryEp.summaryStats?.scanSrtReady, true);
    assert.equal(summaryEp.summaryStats?.scanSrtCueCount, 1);

    // Manifest updated on disk should also reflect summary flags
    const manifest = await readSeriesManifestAsync(seriesId, { projectsDir: isolatedProjectsDir });
    const manifestEp = manifest.episodes.find((e) => e.id === 'ep_1');
    assert.equal(manifestEp.scanOnlySrtSummary?.ready, true);
    assert.equal(manifestEp.summaryStats?.scanSrtReady, true);
    assert.equal(manifestEp.summaryStats?.scanSrtCueCount, 1);

    // Second Scan Only run (re-run) -> replaces ONLY scanOnlySrt and scan-only.zh.srt
    await scanEpisodeSubtitleOnly({
      seriesId,
      episodeId: 'ep_1',
      pipelineMode: 'fast_ocr',
      projectsDir: isolatedProjectsDir,
      deps: {
        aiClient: null,
        analyzeSourceMedia: async () => ({ durationSec: 60, width: 1080, height: 1920 }),
        extractChineseSubtitles: async () => ({
          visualSegments: [
            { startSec: 1.0, endSec: 2.5, text: '第二版第一句' },
            { startSec: 3.0, endSec: 4.5, text: '第二版第二句' },
          ],
        }),
        deduplicateFastOcrCues: (segs) => segs,
      },
    });

    const afterSecondEp = await readEpisodeMetadataAsync(seriesId, 'ep_1', {
      projectsDir: isolatedProjectsDir,
      skipDiskHydration: true,
    });
    const secondScan = afterSecondEp.scanOnlySrt;
    assert.deepEqual(
      extractProtectedFields(afterSecondEp),
      beforeProtected,
      'Re-running Scan Only must still leave Khmer scriptData & Step 1-4 100% untouched'
    );
    assert.equal(secondScan.cueCount, 2);
    assert.equal(secondScan.cues[0].text, '第二版第一句');
    assert.equal(secondScan.cues[1].text, '第二版第二句');

    // Client /sync with summary payload must preserve disk scanOnlySrt
    const summaryAfterSecond = buildEpisodeSummary(afterSecondEp);
    await syncSeriesMetadataSafely(
      seriesId,
      { id: seriesId, title: 'Khmer Preservation Drama', episodes: [summaryAfterSecond] },
      { projectsDir: isolatedProjectsDir }
    );
    const afterSyncEp = await readEpisodeMetadataAsync(seriesId, 'ep_1', {
      projectsDir: isolatedProjectsDir,
      skipDiskHydration: true,
    });
    assert.deepEqual(afterSyncEp.scanOnlySrt, secondScan, 'episodeSync must preserve disk scanOnlySrt');

    const srtContent = await fsp.readFile(
      getScanOnlySrtPath(path.join(isolatedProjectsDir, seriesId), 'ep_1'),
      'utf8'
    );
    assert.ok(srtContent.includes('第二版第一句') && srtContent.includes('第二版第二句'));
    assert.ok(!srtContent.includes('第一版中文字幕'));
    assert.ok(!KHMER_CHAR_REGEX.test(srtContent));
  });

  it('4. Streaming ZIP route & single SRT route: sorted EP001..EP150, selected only, skipped report, 400 on empty, zero temp .zip on disk', async () => {
    // Route uses getProjectsDir() which is already isolated inside os.tmpdir() by pathUtils.js under node --test
    const routeProjectsDir = getProjectsDir();
    assert.ok(
      !path.relative(os.tmpdir(), routeProjectsDir).startsWith('..'),
      'Route projectsDir must be strictly inside os.tmpdir()'
    );

    const seriesId = `scan_zip_route_${Date.now()}`;
    const seriesDir = path.join(routeProjectsDir, seriesId);

    // Create a full 150-episode series so ep_12 has episodeNumber=12 and ep_150 has episodeNumber=150
    const epDefs = Array.from({ length: 150 }, (_, idx) => {
      const n = idx + 1;
      return { id: `ep_${n}`, episodeNumber: n, title: `EP ${n}` };
    });

    for (const targetNum of [1, 2, 3, 12, 150]) {
      epDefs[targetNum - 1].sourceVideoPath = await createDummyVideoFile(
        path.join(seriesDir, 'episodes', `ep_${targetNum}`, 'video', 'source.mp4')
      );
    }

    await saveSeriesMetadataAsync({ id: seriesId, title: 'My Drama 150', episodes: epDefs });

    // Scan ep_1, ep_2, ep_150 (leave ep_3 and ep_12 unscanned)
    const cueMap = {
      ep_1: [{ startSec: 0.5, endSec: 2.0, text: '第一集对白' }],
      ep_2: [{ startSec: 1.0, endSec: 2.5, text: '第二集不该被打包' }],
      ep_150: [{ startSec: 10.0, endSec: 12.5, text: '第一百五十集大结局' }],
    };

    for (const [epId, cues] of Object.entries(cueMap)) {
      await scanEpisodeSubtitleOnly({
        seriesId,
        episodeId: epId,
        pipelineMode: 'fast_ocr',
        deps: {
          aiClient: null,
          analyzeSourceMedia: async () => ({ durationSec: 90, width: 1080, height: 1920 }),
          extractChineseSubtitles: async () => ({ visualSegments: cues }),
          deduplicateFastOcrCues: (segs) => segs,
        },
      });
    }

    // 4a. Single EP GET /scan-srt -> 404 for unscanned EP 3
    const missingRes = await httpRequest(routeBaseUrl, 'GET', `/api/series/${seriesId}/episodes/ep_3/scan-srt`);
    assert.equal(missingRes.status, 404);

    // 4b. Single EP GET /scan-srt -> 200 with UTF-8 BOM & attachment filename for EP 1
    const singleRes = await httpRequest(routeBaseUrl, 'GET', `/api/series/${seriesId}/episodes/ep_1/scan-srt`);
    assert.equal(singleRes.status, 200);
    assert.equal(singleRes.headers['content-disposition'], 'attachment; filename="EP001.zh.srt"');
    assert.ok(singleRes.text.startsWith(UTF8_BOM));
    assert.ok(singleRes.text.includes('第一集对白'));

    // 4c. POST /download-scan-srt with 0 selected -> HTTP 400
    const emptySelRes = await httpRequest(routeBaseUrl, 'POST', `/api/series/${seriesId}/download-scan-srt`, {
      episodeIds: [],
    });
    assert.equal(emptySelRes.status, 400);
    assert.equal(emptySelRes.json?.success, false);

    // 4d. POST /download-scan-srt with selected episodes that have 0 ready -> HTTP 400
    const zeroReadyRes = await httpRequest(routeBaseUrl, 'POST', `/api/series/${seriesId}/download-scan-srt`, {
      episodeIds: ['ep_3', 'ep_12'],
    });
    assert.equal(zeroReadyRes.status, 400);
    assert.equal(zeroReadyRes.json?.skippedCount, 2);
    assert.deepEqual(zeroReadyRes.json?.skippedEpisodes, [3, 12]);

    // 4e. POST /download-scan-srt with unsorted selected list [ep_150, ep_12, ep_1, ep_3]
    const zipRes = await httpRequest(routeBaseUrl, 'POST', `/api/series/${seriesId}/download-scan-srt`, {
      episodeIds: ['ep_150', 'ep_12', 'ep_1', 'ep_3'],
      projectName: 'My Drama 150',
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers['content-type'], 'application/zip');
    assert.equal(zipRes.headers['content-disposition'], 'attachment; filename="My_Drama_150_scan_srt.zip"');
    assert.equal(zipRes.headers['x-srt-included-count'], '2');
    assert.equal(zipRes.headers['x-srt-skipped-count'], '2');
    const skippedParsed = JSON.parse(decodeURIComponent(zipRes.headers['x-srt-skipped-episodes']));
    assert.deepEqual(skippedParsed, [3, 12]);

    const zipEntries = parseZipBuffer(zipRes.buffer);
    assert.deepEqual(
      zipEntries.map((e) => e.fileName),
      ['EP001.zh.srt', 'EP150.zh.srt'],
      'ZIP must include ONLY selected ready episodes, sorted and zero-padded'
    );
    assert.ok(zipEntries[0].text.startsWith(UTF8_BOM) && zipEntries[0].text.includes('第一集对白'));
    assert.ok(zipEntries[1].text.startsWith(UTF8_BOM) && zipEntries[1].text.includes('第一百五十集大结局'));
    assert.ok(!KHMER_CHAR_REGEX.test(zipEntries[0].text + zipEntries[1].text));

    // 4f. Zero temp .zip files created anywhere on disk inside seriesDir or routeProjectsDir
    const leftoverZips = findFilesRecursive(routeProjectsDir, (_full, name) => /\.zip$/i.test(name));
    assert.deepEqual(leftoverZips, [], 'Streaming ZIP must leave ZERO temp .zip files on disk');

    // 4g. Verify CORS exposedHeaders in backend/server.js exposes all required ZIP report headers
    const serverSrc = await fsp.readFile(path.join(REPO_ROOT, 'backend', 'server.js'), 'utf8');
    for (const hdr of [
      'Content-Disposition',
      'X-SRT-Included-Count',
      'X-SRT-Skipped-Count',
      'X-SRT-Skipped-Episodes',
    ]) {
      assert.ok(serverSrc.includes(hdr), `backend/server.js CORS exposedHeaders must include ${hdr}`);
    }

    // Also verify resolveBatchScanSrtEntries scales padding to 4+ digits for >= 1000 episodes
    assert.equal(formatEpisodeSrtFileName(1, 3), 'EP001.zh.srt');
    assert.equal(formatEpisodeSrtFileName(150, 3), 'EP150.zh.srt');
    assert.equal(formatEpisodeSrtFileName(12, 4), 'EP0012.zh.srt');
    assert.equal(formatSrtTimestamp(3661.25), '01:01:01,250');
    assert.equal(normalizeScanCues([{ startSec: 1, endSec: 2, text: '测试' }]).length, 1);
    assert.ok(buildChineseSrtContent([{ startSec: 0, endSec: 1, text: '测试' }]).startsWith(UTF8_BOM));

    // Verify resolveBatchScanSrtEntries directly with isolated projectsDir
    const resolvedBatch = await resolveBatchScanSrtEntries({
      seriesId,
      episodeIds: ['ep_150', 'ep_1'],
    });
    assert.deepEqual(resolvedBatch.included.map((i) => i.fileName), ['EP001.zh.srt', 'EP150.zh.srt']);
  });

  it('5. Cancel mid-batch keeps already-finished episodes scan files intact and does not write partial file', async () => {
    const seriesId = 'scan_test_cancel_mid_batch';
    const ep1Video = await createDummyVideoFile(
      path.join(isolatedProjectsDir, seriesId, 'episodes', 'ep_1', 'video', 'source.mp4')
    );
    const ep2Video = await createDummyVideoFile(
      path.join(isolatedProjectsDir, seriesId, 'episodes', 'ep_2', 'video', 'source.mp4')
    );

    await saveSeriesMetadataAsync(
      {
        id: seriesId,
        title: 'Cancel Test',
        episodes: [
          { id: 'ep_1', episodeNumber: 1, sourceVideoPath: ep1Video },
          { id: 'ep_2', episodeNumber: 2, sourceVideoPath: ep2Video },
        ],
      },
      { projectsDir: isolatedProjectsDir }
    );

    // EP 1 completes normally
    await scanEpisodeSubtitleOnly({
      seriesId,
      episodeId: 'ep_1',
      pipelineMode: 'fast_ocr',
      projectsDir: isolatedProjectsDir,
      deps: {
        aiClient: null,
        analyzeSourceMedia: async () => ({ durationSec: 20, width: 720, height: 1280 }),
        extractChineseSubtitles: async () => ({
          visualSegments: [{ startSec: 0.5, endSec: 2.0, text: '第一集已完成' }],
        }),
        deduplicateFastOcrCues: (segs) => segs,
      },
    });

    // EP 2 aborts mid-extraction
    const abortController = new AbortController();
    await assert.rejects(
      () => scanEpisodeSubtitleOnly({
        seriesId,
        episodeId: 'ep_2',
        pipelineMode: 'fast_ocr',
        signal: abortController.signal,
        projectsDir: isolatedProjectsDir,
        deps: {
          aiClient: null,
          analyzeSourceMedia: async () => ({ durationSec: 20, width: 720, height: 1280 }),
          extractChineseSubtitles: async ({ signal }) => {
            abortController.abort();
            if (signal?.aborted) {
              const err = new Error('Aborted mid-scan');
              err.name = 'AbortError';
              throw err;
            }
            return { visualSegments: [{ startSec: 0.5, endSec: 2.0, text: '不应该保存' }] };
          },
        },
      }),
      (err) => err?.name === 'AbortError'
    );

    const seriesDir = path.join(isolatedProjectsDir, seriesId);
    const ep1SrtPath = getScanOnlySrtPath(seriesDir, 'ep_1');
    const ep2SrtPath = getScanOnlySrtPath(seriesDir, 'ep_2');

    assert.ok(fs.existsSync(ep1SrtPath), 'Finished EP 1 scan-only.zh.srt must remain intact after cancel');
    assert.ok((await fsp.readFile(ep1SrtPath, 'utf8')).includes('第一集已完成'));
    assert.equal(fs.existsSync(ep2SrtPath), false, 'Cancelled EP 2 must NOT leave a partial scan-only.zh.srt');

    const ep2Meta = await readEpisodeMetadataAsync(seriesId, 'ep_2', {
      projectsDir: isolatedProjectsDir,
      skipDiskHydration: true,
    });
    assert.equal(ep2Meta.scanOnlySrt, undefined, 'Cancelled EP 2 must not persist partial scanOnlySrt');
  });

  it('6. Frontend helper runtime & UI wiring checks (BatchStageFocusBar, BatchQueueSection, BatchEpisodeCard, useBatchScanSubtitleOnly)', async () => {
    // 6a. Dynamic ESM import of pure frontend helper functions
    const helpersUrl = pathToFileURL(
      path.join(REPO_ROOT, 'frontend', 'src', 'components', 'dashboard', 'geminiRouteHelpers.js')
    ).href;
    const { getEpisodeScanOnlyInfo, hasEpisodeScanOnlySrt } = await import(helpersUrl);

    assert.equal(hasEpisodeScanOnlySrt({ id: 'ep_1' }), false);
    assert.deepEqual(
      getEpisodeScanOnlyInfo({
        id: 'ep_1',
        scanOnlySrtSummary: { ready: true, cueCount: 42, durationSec: 95, fileName: 'EP001.zh.srt' },
      }),
      { ready: true, cueCount: 42, durationSec: 95, scannedAt: null, fileName: 'EP001.zh.srt', mode: null }
    );
    assert.equal(
      getEpisodeScanOnlyInfo({ id: 'ep_2', summaryStats: { scanSrtReady: true, scanSrtCueCount: 17 } }).cueCount,
      17
    );
    assert.equal(
      getEpisodeScanOnlyInfo(
        { id: 'ep_3', summaryStats: { scanSrtReady: false } },
        { status: 'ready', cueCount: 88, fileName: 'EP003.zh.srt' }
      ).cueCount,
      88
    );

    // 6b. Source wiring checks for UI components & hook
    const [focusBarSrc, queueSectionSrc, cardSrc, hookSrc, apiSrc] = await Promise.all([
      fsp.readFile(path.join(REPO_ROOT, 'frontend', 'src', 'components', 'dashboard', 'BatchStageFocusBar.jsx'), 'utf8'),
      fsp.readFile(path.join(REPO_ROOT, 'frontend', 'src', 'components', 'dashboard', 'gemini-route', 'BatchQueueSection.jsx'), 'utf8'),
      fsp.readFile(path.join(REPO_ROOT, 'frontend', 'src', 'components', 'dashboard', 'BatchEpisodeCard.jsx'), 'utf8'),
      fsp.readFile(path.join(REPO_ROOT, 'frontend', 'src', 'features', 'gemini-route', 'hooks', 'useBatchScanSubtitleOnly.js'), 'utf8'),
      fsp.readFile(path.join(REPO_ROOT, 'frontend', 'src', 'services', 'api', 'subtitlesApi.js'), 'utf8'),
    ]);

    // BatchStageFocusBar: Scan Only button, progress, Stop button, Download All Scan SRT ZIP button
    assert.ok(focusBarSrc.includes('ស្កេន Subtitle តែប៉ុណ្ណោះ (Scan Only)'));
    assert.ok(focusBarSrc.includes('top-btn-scan-subtitle-only'));
    assert.ok(focusBarSrc.includes('batch-scan-subtitle-only-progress'));
    assert.ok(focusBarSrc.includes('top-btn-stop-scan-subtitle-only'));
    assert.ok(focusBarSrc.includes('ទាញយក Scan SRT (ZIP)'));
    assert.ok(focusBarSrc.includes('Script Full') && focusBarSrc.includes('Script Fast'));

    // BatchQueueSection: ZIP report banner + skipped EPs + Retry error banner + per-card props
    assert.ok(queueSectionSrc.includes('scan-srt-zip-report-banner'));
    assert.ok(queueSectionSrc.includes('scan-srt-zip-error-banner'));
    assert.ok(queueSectionSrc.includes('btn-retry-download-scan-srt-zip'));
    assert.ok(queueSectionSrc.includes('scanOnlyInfo='));
    assert.ok(queueSectionSrc.includes('onDownloadScanSrt='));

    // BatchEpisodeCard: per-card ZH SRT badge, 1-click download, scanning badge, per-card error
    assert.ok(cardSrc.includes('ep-scan-only-badge-'));
    assert.ok(cardSrc.includes('btn-ep-download-scan-srt-'));
    assert.ok(cardSrc.includes('ep-scan-only-scanning-'));
    assert.ok(cardSrc.includes('ZH SRT ·'));
    assert.ok(cardSrc.includes('scanOnlyError'));

    // Hook: AbortController, per-EP error capture & continue, refresh callbacks
    assert.ok(hookSrc.includes('new AbortController()'));
    assert.ok(hookSrc.includes('errorsByEpId'));
    assert.ok(hookSrc.includes('completedByEpId'));
    assert.ok(hookSrc.includes('scanEpisodeSubtitleOnlyApi'));
    assert.ok(hookSrc.includes('downloadAllScanSrtZipApi'));

    // API client: all 3 endpoints + Content-Disposition parser
    assert.ok(apiSrc.includes('/scan-subtitle-only'));
    assert.ok(apiSrc.includes('/scan-srt'));
    assert.ok(apiSrc.includes('/download-scan-srt'));
    assert.ok(apiSrc.includes('X-SRT-Skipped-Episodes'));
  });
});
