const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const express = require('express');

const { runRepairBrokenSegmentsJob } = require('../services/repairBrokenService');
const { ProductionJobQueue, JOB_STATUS } = require('../services/pipeline/productionJobQueue');


function makeTempProjectsDir() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-repair-scope-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  return { tmpRoot, projectsDir };
}

test('POST /api/jobs/repair-broken: rejects missing episodeIds/episodeId with 400 and NEVER enqueues full series', async () => {
  const jobRoutes = require('../routes/jobRoutes');
  const { uploadsDir } = require('../utils/pathUtils');

  const testSeriesId = `series_missing_scope_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', testSeriesId);
  fs.mkdirSync(seriesDir, { recursive: true });

  const episodes = Array.from({ length: 5 }, (_, idx) => ({
    id: `ep_${idx + 1}`,
    episodeNumber: idx + 1,
    title: `EP${idx + 1}`,
    scriptData: {
      hasScript: true,
      segments: [{ id: 1, chineseText: '你好', khmerText: 'សន្ទនា', audioUrl: null }],
    },
  }));
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({ id: testSeriesId, episodes }, null, 2));

  const app = express();
  app.use(express.json());
  app.use('/api/jobs', jobRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    for (const badBody of [
      { seriesId: testSeriesId },
      { seriesId: testSeriesId, episodeIds: [] },
      { seriesId: testSeriesId, targetEpisodeIds: ['ep_1'] },
      { seriesId: testSeriesId, episodeId: '   ' },
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}/api/jobs/repair-broken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      const data = await res.json();
      assert.equal(res.status, 400);
      assert.equal(data.success, false);
      assert.equal(data.code, 'MISSING_EPISODE_SCOPE');
    }
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('POST /api/jobs/repair-broken: 55 selected episodes with 5 broken text segments & 20 voice-only episodes enqueues ONLY text-broken episode(s) and skips voice-only episodes', async () => {
  const jobRoutes = require('../routes/jobRoutes');
  const { productionJobQueue } = require('../services/pipeline/productionJobQueue');
  const { uploadsDir } = require('../utils/pathUtils');

  const testSeriesId = `series_55eps_5broken_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', testSeriesId);
  fs.mkdirSync(seriesDir, { recursive: true });

  const episodes = [];
  for (let i = 1; i <= 55; i++) {
    const epId = `ep_${i}`;
    const audioDir = path.join(seriesDir, 'episodes', epId, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    const okAudioPath = path.join(audioDir, 'seg1.mp3');
    fs.writeFileSync(okAudioPath, Buffer.from('VALID_AUDIO'));
    const okAudioUrl = `/uploads/projects/${testSeriesId}/episodes/${epId}/audio/seg1.mp3`;

    if (i === 7) {
      // EP7 has 1 healthy + 5 broken text segments
      episodes.push({
        id: epId,
        episodeNumber: i,
        title: `ភាគទី ${i}`,
        scriptData: {
          hasScript: true,
          segments: [
            { id: 1, startSec: 0, endSec: 2, chineseText: '你好', khmerText: 'សួស្ដី!', audioPath: okAudioPath, audioUrl: okAudioUrl, ttsStatus: 'ready' },
            { id: 2, startSec: 2, endSec: 4, chineseText: '快走', khmerText: 'សន្ទនា', audioPath: okAudioPath, audioUrl: okAudioUrl, ttsStatus: 'ready' },
            { id: 3, startSec: 4, endSec: 6, chineseText: '小心', khmerText: '...', audioUrl: null },
            { id: 4, startSec: 6, endSec: 8, chineseText: '停下', khmerText: 'សូមរង់ចាំ', audioUrl: null },
            { id: 5, startSec: 8, endSec: 10, chineseText: '别动', khmerText: '快走', audioUrl: null },
            { id: 6, startSec: 10, endSec: 12, chineseText: '救命', khmerText: '   ', audioUrl: null },
          ],
        },
      });
    } else if (i >= 10 && i < 30) {
      // 20 episodes have HEALTHY Khmer text, MISSING TTS audio -> Step 1 Text Repair MUST SKIP ALL 20!
      episodes.push({
        id: epId,
        episodeNumber: i,
        title: `ភាគទី ${i}`,
        scriptData: {
          hasScript: true,
          segments: [
            { id: 1, startSec: 0, endSec: 2, chineseText: '你好', khmerText: 'សួស្ដីអ្នកទាំងអស់គ្នា!', audioUrl: null, ttsStatus: 'pending' },
          ],
        },
      });
    } else {
      // Healthy text + valid audio
      episodes.push({
        id: epId,
        episodeNumber: i,
        title: `ភាគទី ${i}`,
        scriptData: {
          hasScript: true,
          segments: [
            { id: 1, startSec: 0, endSec: 2, chineseText: '你好', khmerText: 'សួស្ដីអ្នកទាំងអស់គ្នា!', audioPath: okAudioPath, audioUrl: okAudioUrl, ttsStatus: 'ready' },
          ],
        },
      });
    }
  }

  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({ id: testSeriesId, episodes }, null, 2));

  // Pause worker execution so enqueued job stays inspectable without live network calls
  const prevWorker = productionJobQueue.workerHandler;
  const createdJobIds = [];
  productionJobQueue.workerHandler = async () => ({ success: true, status: 'completed', fixedCount: 5, remainingCount: 0 });

  const app = express();
  app.use(express.json());
  app.use('/api/jobs', jobRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    // 1. Healthy text with missing TTS ONLY (ep_10..ep_29) -> Step 1 Text Repair skips all 20!
    const resVoiceOnlyEps = await fetch(`http://127.0.0.1:${port}/api/jobs/repair-broken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seriesId: testSeriesId,
        episodeIds: Array.from({ length: 20 }, (_, k) => `ep_${10 + k}`),
        repairText: true,
        repairVoice: false,
        skipTts: true,
      }),
    });
    const dataVoiceOnlyEps = await resVoiceOnlyEps.json();
    assert.equal(resVoiceOnlyEps.status, 200);
    assert.equal(dataVoiceOnlyEps.enqueuedCount, 0);
    assert.equal(dataVoiceOnlyEps.skippedHealthyCount, 20);
    assert.equal(dataVoiceOnlyEps.repairScope, 'text_only');
    assert.equal(dataVoiceOnlyEps.scanBefore.totalBrokenCount, 0);

    // 2. All 55 episodes selected for Step 1 Text Repair -> enqueues ONLY ep_7 (5 broken text segments), skips 54 episodes!
    const resAll55 = await fetch(`http://127.0.0.1:${port}/api/jobs/repair-broken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seriesId: testSeriesId,
        episodeIds: episodes.map((e) => e.id),
        apiKey: 'AIzaTestKeyForUnitTestOnly123456',
        repairText: true,
        repairVoice: false,
        skipTts: true,
      }),
    });
    const dataAll55 = await resAll55.json();
    assert.equal(resAll55.status, 200);
    assert.equal(dataAll55.enqueuedCount, 1);
    assert.equal(dataAll55.skippedHealthyCount, 54);
    assert.equal(dataAll55.jobs.length, 1);
    assert.equal(dataAll55.jobs[0].episodeId, 'ep_7');
    assert.equal(dataAll55.jobs[0].totalSegments, 5);
    assert.equal(dataAll55.jobs[0].config.repairText, true);
    assert.equal(dataAll55.jobs[0].config.repairVoice, false);
    assert.equal(dataAll55.jobs[0].config.skipTts, true);
    assert.equal(dataAll55.jobs[0].config.repairScope, 'text_only');
    assert.equal(dataAll55.scanBefore.textBrokenCount, 5);
    assert.equal(dataAll55.scanBefore.voiceBrokenCount, 0);
    createdJobIds.push(...dataAll55.jobs.map((j) => j.jobId));
  } finally {
    await new Promise((r) => setTimeout(r, 80));
    for (const jid of createdJobIds) {
      productionJobQueue.inMemoryJobs.delete(jid);
    }
    productionJobQueue.workerHandler = prevWorker;
    await new Promise((r) => server.close(r));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob (Text Repair Only): repairs ONLY 5 broken segments, zero TTS/sync calls, marks affected audio stale, preserves healthy/manual/segment count', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_text_only_invariants';
  const episodeId = 'ep_7';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  const healthyAudio1 = path.join(epAudioDir, 'seg1_healthy.mp3');
  const validAudioForBrokenSeg2 = path.join(epAudioDir, 'seg2_old_valid.mp3');
  fs.writeFileSync(healthyAudio1, Buffer.from('HEALTHY_SEG1_AUDIO'));
  fs.writeFileSync(validAudioForBrokenSeg2, Buffer.from('OLD_VALID_SEG2_AUDIO'));
  const oldTime = new Date(Date.now() - 120_000);
  fs.utimesSync(healthyAudio1, oldTime, oldTime);
  fs.utimesSync(validAudioForBrokenSeg2, oldTime, oldTime);
  const seg1MtimeBefore = fs.statSync(healthyAudio1).mtimeMs;

  const segments = [
    // #1 Healthy text + valid TTS -> MUST remain untouched
    {
      id: 1,
      start: '00:00:00,000',
      end: '00:00:02,000',
      startSec: 0,
      endSec: 2,
      speaker: 'Lin Feng',
      voiceId: 'km-KH-PisethNeural',
      chineseText: '你好，欢迎回来。',
      khmerText: 'សួស្ដី សូមស្វាគមន៍ការត្រឡប់មកវិញ។',
      audioPath: healthyAudio1,
      audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg1_healthy.mp3`,
      ttsStatus: 'ready',
      audioOutdated: false,
    },
    // #2 Broken text WITH existing valid TTS -> repair text only, mark audio stale (audioOutdated=true, ttsStatus='outdated'), zero TTS call
    {
      id: 2,
      start: '00:00:02,000',
      end: '00:00:04,500',
      startSec: 2,
      endSec: 4.5,
      speaker: 'Su Mei',
      voiceId: 'km-KH-SreymomNeural',
      chineseText: '快跟我走！',
      khmerText: 'សន្ទនា',
      audioPath: validAudioForBrokenSeg2,
      audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg2_old_valid.mp3`,
      ttsStatus: 'ready',
      audioOutdated: false,
    },
    // #3..#6 4 more broken text segments
    { id: 3, startSec: 4.5, endSec: 6.0, speaker: 'Lin Feng', voiceId: 'km-KH-PisethNeural', chineseText: '小心后面！', khmerText: '...', audioUrl: null },
    { id: 4, startSec: 6.0, endSec: 8.0, speaker: 'Su Mei', voiceId: 'km-KH-SreymomNeural', chineseText: '别动！', khmerText: 'សូមរង់ចាំ', audioUrl: null },
    { id: 5, startSec: 8.0, endSec: 10.0, speaker: 'Lin Feng', voiceId: 'km-KH-PisethNeural', chineseText: '等等我', khmerText: '等等我', audioUrl: null },
    { id: 6, startSec: 10.0, endSec: 12.0, speaker: 'Su Mei', voiceId: 'km-KH-SreymomNeural', chineseText: '怎么了？', khmerText: '   ', audioUrl: null },
    // #7 Healthy text with MISSING TTS -> MUST be untouched during Step 1 Text Repair!
    {
      id: 7,
      startSec: 12.0,
      endSec: 14.0,
      speaker: 'Lin Feng',
      voiceId: 'km-KH-PisethNeural',
      chineseText: '我没事。',
      khmerText: 'ខ្ញុំមិនអីទេ។',
      audioUrl: null,
      ttsStatus: 'pending',
    },
    // #8 Non-Chinese ASR segment -> MUST NOT be deleted during text-only repair (preserve segment count!)
    {
      id: 8,
      startSec: 14.0,
      endSec: 15.0,
      speaker: 'តួអង្គ',
      evidenceSource: 'audio_asr',
      spokenAudioText: 'Yeah.',
      chineseText: 'Yeah.',
      khmerText: 'បាទ!',
      userOverridden: true,
      audioUrl: null,
    },
  ];

  fs.writeFileSync(
    path.join(seriesDir, 'series.json'),
    JSON.stringify({
      id: seriesId,
      episodes: [{ id: episodeId, episodeNumber: 7, title: 'ភាគទី 7', scriptData: { hasScript: true, segments } }],
    }, null, 2)
  );

  const translatedIds = [];
  let ttsCallCount = 0;
  let syncCallCount = 0;

  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job) =>
    runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal: queue.getJobSignal(job.jobId),
      translateBatchFn: async (inputLines) => {
        for (const l of inputLines) translatedIds.push(l.id);
        return inputLines.map((l) => ({
          id: l.id,
          khmerText: `ប្រយោគខ្មែរកែរួចលេខ ${l.id} ត្រឹមត្រូវ`,
        }));
      },
      generateBatchTtsFn: async () => {
        ttsCallCount += 1;
        throw new Error('TTS MUST NOT BE CALLED DURING TEXT-ONLY REPAIR');
      },
      syncNarrationFn: async () => {
        syncCallCount += 1;
        throw new Error('MASTER NARRATION SYNC MUST NOT BE CALLED DURING TEXT-ONLY REPAIR');
      },
    });

  try {
    const { jobData } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 5,
      config: {
        isRepairBroken: true,
        repairText: true,
        repairVoice: false,
        skipTts: true,
        repairScope: 'text_only',
        episodeNumber: 7,
      },
      baseUploadsDir: tmpRoot,
    });

    await new Promise((r) => setTimeout(r, 200));
    const done = queue.getJob(jobData.jobId);

    assert.equal(done.status, JOB_STATUS.COMPLETED);
    assert.deepEqual(translatedIds, [2, 3, 4, 5, 6]);
    assert.equal(ttsCallCount, 0);
    assert.equal(syncCallCount, 0);
    assert.equal(done.finalResult.repairScope, 'text_only');
    assert.equal(done.finalResult.fixedCount, 5);
    assert.equal(done.finalResult.textFixed, 5);
    assert.equal(done.finalResult.voiceFixed, 0);
    assert.equal(done.finalResult.remainingCount, 0);
    assert.equal(done.finalResult.repairStats.totalBroken, 5);
    assert.equal(done.finalResult.repairStats.repairedCount, 5);
    assert.equal(done.finalResult.repairStats.remainingBroken, 0);
    assert.equal(done.finalResult.repairStats.episodeNumber, 7);

    // Check stages logged: repair_scan -> repair_translate -> repair_validate -> repair_save
    const loggedStages = (done.logs || []).map((l) => l.stage);
    assert.ok(loggedStages.includes('repair_scan'), 'expected repair_scan log');
    assert.ok(loggedStages.includes('repair_translate'), 'expected repair_translate log');
    assert.ok(loggedStages.includes('repair_validate'), 'expected repair_validate log');
    assert.ok(loggedStages.includes('repair_save'), 'expected repair_save log');

    const diskSeries = JSON.parse(fs.readFileSync(path.join(seriesDir, 'series.json'), 'utf8'));
    const epDataPath = path.join(seriesDir, 'episodes', episodeId, 'episode-data.json');
    const diskEpData = fs.existsSync(epDataPath)
      ? JSON.parse(fs.readFileSync(epDataPath, 'utf8'))
      : diskSeries.episodes[0];
    const savedSegs = diskEpData?.scriptData?.segments || diskSeries.episodes[0]?.scriptData?.segments;

    // Segment count, IDs, timecodes, speakers, manual translation strictly preserved (zero deletions)
    assert.equal(savedSegs.length, 8);
    assert.deepEqual(savedSegs.map((s) => s.id), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(savedSegs[0].khmerText, 'សួស្ដី សូមស្វាគមន៍ការត្រឡប់មកវិញ។');
    assert.equal(savedSegs[0].audioOutdated, false);
    assert.equal(savedSegs[0].ttsStatus, 'ready');
    assert.equal(fs.statSync(healthyAudio1).mtimeMs, seg1MtimeBefore);

    // Seg #2 (broken text with valid TTS): text updated, speaker/timecode preserved, audio marked STALE
    assert.equal(savedSegs[1].khmerText, 'ប្រយោគខ្មែរកែរួចលេខ 2 ត្រឹមត្រូវ');
    assert.equal(savedSegs[1].speaker, 'Su Mei');
    assert.equal(savedSegs[1].startSec, 2);
    assert.equal(savedSegs[1].endSec, 4.5);
    assert.equal(savedSegs[1].audioOutdated, true);
    assert.equal(savedSegs[1].ttsStatus, 'outdated');
    assert.equal(savedSegs[1].audioUrl, `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg2_old_valid.mp3`);

    // Seg #7 (healthy text, missing TTS): untouched
    assert.equal(savedSegs[6].khmerText, 'ខ្ញុំមិនអីទេ។');
    assert.equal(savedSegs[6].ttsStatus, 'pending');

    // Seg #8 (manual): preserved untouched
    assert.equal(savedSegs[7].khmerText, 'បាទ!');
    assert.equal(savedSegs[7].userOverridden, true);

    // Now test Step 2 Voice Repair Only: generates ONLY missing/stale (#2..#7), reuses valid #1, ZERO LLM calls!
    let voicePassLlmCalls = 0;
    const voicedIds = [];
    queue.workerHandler = async (job) =>
      runRepairBrokenSegmentsJob(job, {
        projectsDir,
        baseUploadsDir: tmpRoot,
        queue,
        signal: queue.getJobSignal(job.jobId),
        translateBatchFn: async () => {
          voicePassLlmCalls += 1;
          throw new Error('LLM MUST NOT BE CALLED DURING VOICE-ONLY REPAIR');
        },
        generateBatchTtsFn: async (subset, audioDir) =>
          subset.map((seg) => {
            voicedIds.push(seg.id);
            const outFile = path.join(audioDir, `voice_only_${seg.id}.mp3`);
            fs.writeFileSync(outFile, Buffer.from(`FRESH_${seg.id}`));
            return {
              ...seg,
              audioPath: outFile,
              audioFile: path.basename(outFile),
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
              ttsStatus: 'ready',
              audioGenerated: true,
              audioOutdated: false,
            };
          }),
        syncNarrationFn: async (_segs, fullAudioPath) => {
          fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_SYNCED'));
        },
      });

    const { jobData: voiceJob } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 6,
      config: {
        isRepairBroken: true,
        repairText: false,
        repairVoice: true,
        skipTts: false,
        repairScope: 'voice_only',
        episodeNumber: 7,
      },
      baseUploadsDir: tmpRoot,
    });

    await new Promise((r) => setTimeout(r, 200));
    const voiceDone = queue.getJob(voiceJob.jobId);
    assert.equal(voiceDone.status, JOB_STATUS.COMPLETED);
    assert.equal(voicePassLlmCalls, 0);
    assert.ok(!voicedIds.includes(1), 'healthy seg #1 valid audio MUST be reused, not regenerated');
    assert.ok(voicedIds.includes(2), 'stale seg #2 audio MUST be regenerated in voice repair');
    assert.ok(voicedIds.includes(7), 'missing seg #7 audio MUST be regenerated in voice repair');
    assert.equal(fs.statSync(healthyAudio1).mtimeMs, seg1MtimeBefore);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob (Text Repair Only): handles quota exhaustion (partial), cancellation, and retry cleanly', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_text_only_quota_cancel';
  const episodeId = 'ep_9';
  const seriesDir = path.join(projectsDir, seriesId);
  fs.mkdirSync(path.join(seriesDir, 'episodes', episodeId, 'audio'), { recursive: true });

  const segs = Array.from({ length: 28 }, (_, i) => ({
    id: i + 1,
    startSec: i * 2,
    endSec: (i + 1) * 2,
    chineseText: `句子${i + 1}`,
    khmerText: 'សន្ទនា',
    audioUrl: null,
  }));
  fs.writeFileSync(
    path.join(seriesDir, 'series.json'),
    JSON.stringify({ id: seriesId, episodes: [{ id: episodeId, episodeNumber: 9, scriptData: { hasScript: true, segments: segs } }] })
  );

  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job) =>
    runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal: queue.getJobSignal(job.jobId),
      translateBatchFn: async (lines, { batchIndex }) => {
        if (batchIndex >= 1) {
          const err = new Error('429 Quota exceeded');
          err.status = 429;
          throw err;
        }
        return lines.map((l) => ({ id: l.id, khmerText: `កែអត្ថបទទី ${l.id} រួច` }));
      },
      generateBatchTtsFn: async () => {
        throw new Error('TTS must not run');
      },
    });

  try {
    // 1. Quota exhaustion -> partial (25 fixed, 3 remaining)
    const { jobData: j1 } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 28,
      config: { isRepairBroken: true, repairText: true, repairVoice: false, skipTts: true },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 200));
    const after1 = queue.getJob(j1.jobId);
    assert.equal(after1.status, JOB_STATUS.PARTIAL);
    assert.equal(after1.finalResult.fixedCount, 25);
    assert.equal(after1.finalResult.remainingCount, 3);
    assert.equal(after1.finalResult.reason, 'quota');

    // 2. Cancellation mid-repair -> cancelled, remaining 3 untouched
    queue.workerHandler = async (job) =>
      runRepairBrokenSegmentsJob(job, {
        projectsDir,
        baseUploadsDir: tmpRoot,
        queue,
        signal: queue.getJobSignal(job.jobId),
        translateBatchFn: async (_lines, { signal }) => {
          await new Promise((r) => setTimeout(r, 120));
          if (signal?.aborted) {
            const e = new Error('aborted');
            e.name = 'AbortError';
            throw e;
          }
          return [];
        },
      });
    const { jobData: jCancel } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 3,
      config: { isRepairBroken: true, repairText: true, repairVoice: false, skipTts: true },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 25));
    queue.cancelJob(jCancel.jobId);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(queue.getJob(jCancel.jobId).status, JOB_STATUS.CANCELLED);

    // 3. Retry -> completes strictly remaining 3 segments [26, 27, 28]
    const retriedIds = [];
    queue.workerHandler = async (job) =>
      runRepairBrokenSegmentsJob(job, {
        projectsDir,
        baseUploadsDir: tmpRoot,
        queue,
        signal: queue.getJobSignal(job.jobId),
        translateBatchFn: async (lines) => {
          retriedIds.push(...lines.map((l) => l.id));
          return lines.map((l) => ({ id: l.id, khmerText: `កែអត្ថបទទី ${l.id} រួច` }));
        },
      });
    const { jobData: jRetry } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 3,
      config: { isRepairBroken: true, repairText: true, repairVoice: false, skipTts: true },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 200));
    const afterRetry = queue.getJob(jRetry.jobId);
    assert.equal(afterRetry.status, JOB_STATUS.COMPLETED);
    assert.deepEqual(retriedIds, [26, 27, 28]);
    assert.equal(afterRetry.finalResult.fixedCount, 3);
    assert.equal(afterRetry.finalResult.remainingCount, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('frontend runSingleTextRepair + jobsApi: sends episodeIds + text-only flags, polls jobs[0].jobId, handles completed/partial/failed/cancelled with zero false success', async () => {
  const { registerHooks } = require('node:module');
  const { fileURLToPath } = require('node:url');
  const hookHandle = registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const base = path.resolve(parentDir, specifier);
        for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });

  const runnersUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js')
  ).href;
  const { runSingleTextRepair } = await import(runnersUrl);

  const origFetch = global.fetch;
  const brokenEp = {
    id: 'ep_7',
    episodeNumber: 7,
    scriptData: {
      hasScript: true,
      segments: [
        { id: 1, chineseText: '你好', khmerText: 'សួស្ដី!', audioUrl: '/uploads/1.mp3', ttsStatus: 'ready' },
        { id: 2, chineseText: '快走', khmerText: 'សន្ទនា', audioUrl: null },
      ],
    },
  };

  const mockJsonResponse = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  });

  try {
    // Case A: Polls jobs[0].jobId until completed (not false early completion)
    const capturedRequests = [];
    let pollHits = 0;
    global.fetch = async (url, init = {}) => {
      capturedRequests.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (String(url).includes('/api/jobs/repair-broken')) {
        return mockJsonResponse({
          success: true,
          enqueuedCount: 1,
          jobs: [{ jobId: 'job_rep_7', status: 'queued', mode: 'repair_broken' }],
        });
      }
      if (String(url).includes('/api/jobs/job_rep_7/status')) {
        pollHits += 1;
        if (pollHits === 1) {
          return mockJsonResponse({
            success: true,
            jobId: 'job_rep_7',
            status: 'running',
            progress: 60,
            stage: 'repair_translate',
            stageMessage: 'ជួសជុលរួច: 1/1 ឃ្លា',
            logs: [{ time: Date.now(), progress: 60, stage: 'repair_translate', message: 'ជួសជុលរួច: 1/1 ឃ្លា' }],
          });
        }
        return mockJsonResponse({
          success: true,
          jobId: 'job_rep_7',
          status: 'completed',
          progress: 100,
          stage: 'completed',
          finalResult: { fixedCount: 1, remainingCount: 0, repairScope: 'text_only' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const resCompleted = await runSingleTextRepair(
      brokenEp,
      { pollIntervalMs: 10, translationProvider: 'gemini' },
      null,
      { seriesId: 'series_ui_test' }
    );
    assert.equal(resCompleted.status, 'completed');
    assert.equal(resCompleted.jobId, 'job_rep_7');
    assert.equal(pollHits, 2, 'must actually poll submitted job until terminal completed');

    const postReq = capturedRequests.find((r) => r.url.includes('/api/jobs/repair-broken'));
    assert.deepEqual(postReq.body.episodeIds, ['ep_7']);
    assert.equal(postReq.body.targetEpisodeIds, undefined);
    assert.equal(postReq.body.repairText, true);
    assert.equal(postReq.body.repairVoice, false);
    assert.equal(postReq.body.skipTts, true);

    // Case B: Missing jobId with non-empty broken scan MUST fail (NEVER false completed)
    global.fetch = async () => mockJsonResponse({ success: false, jobs: [], error: 'Unexpected empty jobs' });
    const resNoJob = await runSingleTextRepair(brokenEp, { pollIntervalMs: 10 }, null, { seriesId: 'series_ui_test' });
    assert.equal(resNoJob.status, 'failed');
    assert.equal(resNoJob.success, false);

    // Case C: Backend returns partial -> maps to review_needed (not fake completed)
    global.fetch = async (url) => {
      if (String(url).includes('/api/jobs/repair-broken')) {
        return mockJsonResponse({ success: true, jobs: [{ jobId: 'job_rep_partial' }] });
      }
      return mockJsonResponse({
        success: true,
        status: 'partial',
        progress: 99,
        finalResult: { fixedCount: 0, remainingCount: 1, reason: 'quota', message: 'កែបាន 0 • នៅសល់ 1 (quota)' },
      });
    };
    const resPartial = await runSingleTextRepair(brokenEp, { pollIntervalMs: 10 }, null, { seriesId: 'series_ui_test' });
    assert.equal(resPartial.status, 'review_needed');
    assert.equal(resPartial.reviewNeeded, true);
    assert.equal(resPartial.jobId, 'job_rep_partial');

    // Case D: Backend returns cancelled -> maps to cancelled
    global.fetch = async (url) => {
      if (String(url).includes('/api/jobs/repair-broken')) {
        return mockJsonResponse({ success: true, jobs: [{ jobId: 'job_rep_cancel' }] });
      }
      return mockJsonResponse({ success: true, status: 'cancelled', progress: 30 });
    };
    const resCancelled = await runSingleTextRepair(brokenEp, { pollIntervalMs: 10 }, null, { seriesId: 'series_ui_test' });
    assert.equal(resCancelled.status, 'cancelled');
    assert.equal(resCancelled.jobId, 'job_rep_cancel');
  } finally {
    global.fetch = origFetch;
    if (hookHandle && typeof hookHandle.deregister === 'function') {
      hookHandle.deregister();
    }
  }
});

test('EpisodeTranslateProgressCard & DubbingRunnerContext: dedicated Repair UI stages and strict text-only filter', () => {
  const cardSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/components/dashboard/route-runners/EpisodeTranslateProgressCard.jsx'),
    'utf8'
  );
  const runnerCtxSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx'),
    'utf8'
  );

  // Repair progress card renders dedicated Scan -> Repair -> Validate -> Save milestones & CONSOLE LOGS — REPAIR
  assert.match(cardSrc, /data-testid=\{isRepairJob \? 'repair-progress-card' : 'translate-progress-card'\}/);
  assert.match(cardSrc, /data-testid="repair-milestones"/);
  assert.match(cardSrc, /label: 'Scan'/);
  assert.match(cardSrc, /label: 'Repair'/);
  assert.match(cardSrc, /label: 'Validate'/);
  assert.match(cardSrc, /label: 'Save'/);
  assert.match(cardSrc, /CONSOLE LOGS — REPAIR/);
  assert.match(cardSrc, /data-testid="repair-counts-strip"/);

  // DubbingRunnerContext repair step strictly filters by textBrokenCount > 0 ONLY (never totalBrokenCount / voice-only)
  const repairBranchMatch = runnerCtxSrc.match(/if \(stepType === 'repair'\) \{[\s\S]*?\} else if \(stepType === 'autofit'\)/);
  assert.ok(repairBranchMatch, 'expected stepType === repair branch');
  assert.match(repairBranchMatch[0], /textBrokenCount/);
  assert.doesNotMatch(repairBranchMatch[0], /totalBrokenCount/);
});
