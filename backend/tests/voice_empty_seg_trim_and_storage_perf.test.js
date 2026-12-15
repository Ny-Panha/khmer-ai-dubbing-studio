const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const express = require('express');

const { uploadsDir } = require('../utils/pathUtils');
const { firstTruthy: audioFirstTruthy, getRawSegmentText } = require('../routes/audio/audioHelpers');
const { firstTruthy: lockingFirstTruthy, seriesMetadataCache, buildSeriesCacheKey } = require('../services/episode/episodeLocking');
const {
  saveSeriesMetadata,
  getSeriesMetadata,
  readSeriesManifestAsync,
  updateSeriesMetadata,
  updateEpisodeMetadataAsync,
} = require('../services/episodeService');
const {
  computeSegmentAudioSignature,
  computeMasterAudioSignature,
  computeTextSha256,
  buildEffectConfigKey,
  writeAudioProvenance,
} = require('../services/ttsService');
const { registerTtsGenerateRoutes } = require('../routes/audio/ttsGenerateRoutes');
const { runRepairBrokenSegmentsJob } = require('../services/repairBrokenService');

function startTestServer(router) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', router);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function postJson(url, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(raw) });
          } catch (_err) {
            resolve({ status: res.statusCode, raw });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

test('1. firstTruthy & getRawSegmentText preserve falsy fallback literals and never return undefined for empty segments', () => {
  assert.equal(audioFirstTruthy('', null, undefined, ''), '');
  assert.equal(audioFirstTruthy(0, null, undefined, 0), 0);
  assert.equal(audioFirstTruthy(undefined, null), null);
  assert.equal(audioFirstTruthy(), undefined);

  assert.equal(lockingFirstTruthy('', null, undefined, ''), '');
  assert.equal(lockingFirstTruthy(0, null, undefined, 0), 0);

  const emptySeg = {
    id: 21,
    chineseText: '呢夜辰',
    khmer: '',
    khmerText: '',
    khmerTranslatedText: '',
    ttsStatus: 'empty_text',
  };
  assert.equal(getRawSegmentText(emptySeg), '');
  assert.equal(getRawSegmentText({ id: 22 }), '');
  assert.equal(getRawSegmentText(null), '');
});

test('2. POST /api/generate-audio fast-path succeeds with 200 (no undefined .trim() 500) when episode has an empty_text segment', async () => {
  const seriesId = `series_fastpath_empty_${Date.now()}`;
  const episodeId = 'ep_38';
  const projectsDir = path.join(uploadsDir, 'projects');
  const epAudioDir = path.join(projectsDir, seriesId, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  const router = express.Router();
  registerTtsGenerateRoutes(router);
  const { server, baseUrl } = await startTestServer(router);

  try {
    const seg1AudioPath = path.join(epAudioDir, 'seg_1_km-KH-PisethNeural.mp3');
    fs.writeFileSync(seg1AudioPath, Buffer.alloc(1200, 0x55));
    const voiceId = 'km-KH-PisethNeural';
    const seg1Text = 'ថ្ងៃនេះគ្មានអ្នកណាគេចរួចទេ។';
    const seg1Sig = computeSegmentAudioSignature(seg1Text, voiceId, 'normal', '+0Hz');
    writeAudioProvenance(seg1AudioPath, {
      voiceId,
      actualVoiceId: voiceId,
      rawVoiceId: voiceId,
      text: seg1Text,
      textHash: computeTextSha256(seg1Text),
      pitch: '+0Hz',
      rate: '+0%',
      originalSpeed: 1.0,
      appliedSpeed: 1.0,
      deliveryType: 'out_loud',
      audioEffect: 'none',
      effectConfig: null,
      effectConfigKey: buildEffectConfigKey('out_loud', 'none', null),
      audioSignature: seg1Sig,
      audioDurationSec: 1.5,
    });

    const segments = [
      {
        id: 1,
        startSec: 0,
        endSec: 2,
        chineseText: '再来今儿谁也别想先跑',
        khmer: seg1Text,
        khmerText: seg1Text,
        voiceId,
        khmerVoiceId: voiceId,
        speed: 'normal',
        pitch: '+0Hz',
        audioPath: seg1AudioPath,
        audioFile: path.basename(seg1AudioPath),
        audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(seg1AudioPath)}`,
        audioSignature: seg1Sig,
        ttsStatus: 'ready',
        audioGenerated: true,
        audioOutdated: false,
      },
      {
        id: 21,
        startSec: 40.8,
        endSec: 41.8,
        chineseText: '呢夜辰',
        khmer: '',
        khmerText: '',
        khmerTranslatedText: '',
        ttsStatus: 'empty_text',
        audioGenerated: false,
        audioOutdated: true,
      },
    ];

    const masterPath = path.join(epAudioDir, `${episodeId}_narration_khmer.mp3`);
    fs.writeFileSync(masterPath, Buffer.alloc(2400, 0x44));
    const masterSig = computeMasterAudioSignature([
      { ...segments[0], audioPath: seg1AudioPath, startSec: 0 },
    ]);
    fs.writeFileSync(`${masterPath}.sig`, masterSig, 'utf8');

    saveSeriesMetadata({
      id: seriesId,
      title: 'FastPath Empty Seg Test',
      episodes: [
        {
          id: episodeId,
          episodeNumber: 38,
          title: 'EP38',
          hasAudio: true,
          audioGenerated: true,
          audioOutdated: false,
          fullAudioPath: masterPath,
          fullAudioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(masterPath)}`,
          masterAudioSignature: masterSig,
          scriptData: { hasScript: true, segments },
        },
      ],
    });

    const res = await postJson(`${baseUrl}/api/generate-audio`, {
      seriesId,
      episodeId,
      segments,
      forceRegen: false,
    });

    assert.equal(res.status, 200, `Expected 200 fast-path response, got ${res.status}: ${JSON.stringify(res.json || res.raw)}`);
    assert.equal(res.json.success, true);
    assert.equal(res.json.alreadyCompleted, true);
    assert.equal(res.json.skippedEmptyCount, 1);
    assert.equal(res.json.validCount, 1);
    assert.equal(res.json.segments[1].ttsStatus, 'empty_text');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(path.join(projectsDir, seriesId), { recursive: true, force: true });
  }
});

test('3. Split storage skips rewriting unchanged episode-data.json files and keeps seriesMetadataCache warm on single-episode async updates', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-storage-perf-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const seriesId = 'series_many_eps';

  try {
    const episodes = Array.from({ length: 25 }, (_, i) => ({
      id: `ep_${i + 1}`,
      episodeNumber: i + 1,
      title: `Episode ${i + 1}`,
      hasAudio: false,
      scriptData: {
        hasScript: true,
        segments: [
          { id: 1, startSec: 0, endSec: 2, chineseText: '你好', khmerText: `សួស្ដី ភាគ ${i + 1}` },
        ],
      },
    }));

    saveSeriesMetadata({ id: seriesId, title: 'Large Series', seriesSpeakerMap: { hero: 'km-KH-PisethNeural' }, episodes }, { projectsDir });

    const seriesDir = path.join(projectsDir, seriesId);
    const getEpDataPath = (num) => path.join(seriesDir, 'episodes', `ep_${num}`, 'episode-data.json');
    const beforeMtimes = new Map();
    for (let i = 1; i <= 25; i++) {
      beforeMtimes.set(i, fs.statSync(getEpDataPath(i)).mtimeMs);
    }

    await new Promise((r) => setTimeout(r, 35));

    // Mutate ONLY ep_12 via updateSeriesMetadata -> only ep_12's sidecar should be rewritten
    updateSeriesMetadata(
      seriesId,
      (s) => {
        const ep12 = s.episodes.find((e) => e.id === 'ep_12');
        ep12.scriptData.segments[0].khmerText = 'សួស្ដី ភាគ 12 (កែរួច)';
        return true;
      },
      { projectsDir }
    );

    let changedAfterSync = [];
    for (let i = 1; i <= 25; i++) {
      const mtime = fs.statSync(getEpDataPath(i)).mtimeMs;
      if (mtime !== beforeMtimes.get(i)) changedAfterSync.push(i);
    }
    assert.deepEqual(changedAfterSync, [12], 'Only modified ep_12 episode-data.json must be rewritten');

    // Now mutate ONLY ep_15 via updateEpisodeMetadataAsync and verify seriesMetadataCache stays warm
    const mtime15Before = fs.statSync(getEpDataPath(15)).mtimeMs;
    const mtime1Before = fs.statSync(getEpDataPath(1)).mtimeMs;
    await new Promise((r) => setTimeout(r, 35));

    await updateEpisodeMetadataAsync(
      seriesId,
      'ep_15',
      (ep) => {
        ep.scriptData.segments[0].khmerText = 'សួស្ដី ភាគ 15 (Async)';
        ep.hasAudio = true;
        return true;
      },
      { projectsDir, skipDiskHydration: true, skipNormalize: true }
    );

    assert.notEqual(fs.statSync(getEpDataPath(15)).mtimeMs, mtime15Before);
    assert.equal(fs.statSync(getEpDataPath(1)).mtimeMs, mtime1Before);

    const cacheKey = buildSeriesCacheKey(seriesId, projectsDir);
    assert.ok(seriesMetadataCache.has(cacheKey), 'seriesMetadataCache must remain warm after single-episode async update');

    const loaded = getSeriesMetadata(seriesId, { projectsDir });
    const ep15Loaded = loaded.episodes.find((e) => e.id === 'ep_15');
    assert.equal(ep15Loaded.scriptData.segments[0].khmerText, 'សួស្ដី ភាគ 15 (Async)');
    assert.equal(ep15Loaded.hasAudio, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('4. Repair injects explicit NO_KHMER_LETTERS_FOR_DIALOGUE Khmer guidance on retry for particle+name cue "呢夜辰"', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-repair-nkh-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const seriesId = 'series_ep38_yechen';
  const episodeId = 'ep_38';

  try {
    saveSeriesMetadata(
      {
        id: seriesId,
        title: 'Ye Chen Repair Test',
        episodes: [
          {
            id: episodeId,
            episodeNumber: 38,
            title: 'EP38',
            scriptData: {
              hasScript: true,
              segments: [
                {
                  id: 20,
                  startSec: 39.8,
                  endSec: 40.8,
                  chineseText: '啊',
                  khmerText: 'អា៎!',
                  ttsStatus: 'ready',
                },
                {
                  id: 21,
                  startSec: 40.8,
                  endSec: 41.8,
                  chineseText: '呢夜辰',
                  khmerText: '',
                  speaker: 'តួឯកប្រុស',
                  voiceGender: 'male',
                  ttsStatus: 'empty_text',
                },
              ],
            },
          },
        ],
      },
      { projectsDir }
    );

    const seenPrompts = [];
    let callCount = 0;
    const mockAiClient = {
      models: {
        generateContent: async ({ contents }) => {
          callCount += 1;
          const promptText = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
          seenPrompts.push(promptText);
          // First 2 attempts return bare Pinyin "Ye Chen" (triggers NO_KHMER_LETTERS_FOR_DIALOGUE),
          // 3rd attempt (single-line rescue) checks explicit NO_KHMER_LETTERS_FOR_DIALOGUE guidance and returns Khmer+Pinyin.
          if (callCount <= 2) {
            return { text: JSON.stringify([{ id: 21, khmerText: 'Ye Chen' }]) };
          }
          return { text: JSON.stringify({ id: 21, khmerText: 'នែ! Ye Chen!' }) };
        },
      },
    };

    const result = await runRepairBrokenSegmentsJob(
      {
        jobId: 'job_ep38_nkh',
        seriesId,
        episodeId,
        config: { repairText: true, repairVoice: false, skipTts: true },
      },
      {
        projectsDir,
        baseUploadsDir: tmpRoot,
        aiClient: mockAiClient,
        fallbackModels: ['gemini-3.5-flash-lite'],
      }
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.textFixed, 1);
    assert.equal(result.remainingCount, 0);
    assert.ok(seenPrompts.length >= 3, 'Expected batch, batch retry, and single-line rescue prompt');
    assert.match(seenPrompts[2], /NO_KHMER_LETTERS_FOR_DIALOGUE/, 'Single-line rescue prompt must cite NO_KHMER_LETTERS_FOR_DIALOGUE');
    assert.match(seenPrompts[2], /នែ! Ye Chen|ចុះ Ye Chen/, 'Single-line rescue prompt must include concrete particle+name Khmer examples');

    const refreshed = getSeriesMetadata(seriesId, { projectsDir, forceDisk: true });
    const seg21 = refreshed.episodes[0].scriptData.segments.find((s) => s.id === 21);
    assert.equal(seg21.khmerText, 'នែ! Ye Chen!');
    assert.equal(seg21.reviewNeeded, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('5. readSeriesManifestAsync retries transient truncated JSON during concurrent Windows writes instead of 500', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-read-retry-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  const seriesId = 'series_retry_race';
  const seriesDir = path.join(projectsDir, seriesId);
  fs.mkdirSync(seriesDir, { recursive: true });
  const metaPath = path.join(seriesDir, 'series.json');

  try {
    // Write a temporarily truncated JSON file, then atomically replace it 30ms later
    fs.writeFileSync(metaPath, '{"id":"series_retry_race","epis', 'utf8');
    setTimeout(() => {
      fs.writeFileSync(
        metaPath,
        JSON.stringify({ id: seriesId, title: 'Recovered', episodes: [{ id: 'ep_9', episodeNumber: 9 }] }),
        'utf8'
      );
    }, 30);

    const manifest = await readSeriesManifestAsync(seriesId, { projectsDir });
    assert.ok(manifest, 'Expected manifest to load cleanly after retry');
    assert.equal(manifest.title, 'Recovered');
    assert.equal(manifest.episodes.length, 1);
    assert.equal(manifest.episodes[0].id, 'ep_9');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('6. Frontend fetchInteractiveApi bypasses Vite :5175 socket pool to loopback :5000 and auto-falls back on network error', async () => {
  const clientUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/services/api/client.js')
  ).href;
  const { resolveInteractiveApiUrl, fetchInteractiveApi } = await import(clientUrl);

  const origWindow = global.window;
  const origFetch = global.fetch;
  try {
    // Non-browser -> unchanged relative path
    delete global.window;
    assert.equal(resolveInteractiveApiUrl('/api/generate-audio'), '/api/generate-audio');

    // Local Vite :5175 -> routes to direct loopback :5000
    global.window = { location: { hostname: 'localhost', port: '5175' }, dispatchEvent: () => {} };
    assert.equal(resolveInteractiveApiUrl('/api/generate-audio'), 'http://127.0.0.1:5000/api/generate-audio');
    assert.equal(resolveInteractiveApiUrl('/uploads/x.mp3'), '/uploads/x.mp3');

    const calledUrls = [];
    global.fetch = async (url) => {
      calledUrls.push(url);
      if (url.startsWith('http://127.0.0.1:5000')) {
        throw new TypeError('Failed to fetch');
      }
      return { ok: true, status: 200 };
    };
    const res = await fetchInteractiveApi('/api/series/test/episodes/ep_9');
    assert.equal(res.status, 200);
    assert.deepEqual(calledUrls, [
      'http://127.0.0.1:5000/api/series/test/episodes/ep_9',
      '/api/series/test/episodes/ep_9',
    ]);
  } finally {
    if (origWindow === undefined) delete global.window;
    else global.window = origWindow;
    global.fetch = origFetch;
  }
});
