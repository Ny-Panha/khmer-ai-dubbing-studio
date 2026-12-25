const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const express = require('express');

const backendTq = require('../utils/translationQuality');
const {
  runRepairBrokenSegmentsJob,
  buildDiskAudioChecker,
} = require('../services/repairBrokenService');
const { filterValidChineseAsrSegments } = require('../services/pipeline/stages/stage4_analyzeDialogueAudio');
const { stitchAndDeduplicateSegments } = require('../services/pipeline/chunkOrchestrator');
const { writeAudioProvenance } = require('../services/ttsService');
const {
  ProductionJobQueue,
  JOB_STATUS,
} = require('../services/pipeline/productionJobQueue');

function makeTempProjectsDir() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-repair-test-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  return { tmpRoot, projectsDir };
}

async function waitForJobTerminal(queue, jobId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = queue.getJob(jobId);
    if (job && [JOB_STATUS.COMPLETED, JOB_STATUS.PARTIAL, JOB_STATUS.FAILED, JOB_STATUS.CANCELLED].includes(job.status)) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return queue.getJob(jobId);
}

test('translationQuality: detects text-broken & voice-broken accurately and matches frontend ESM', async () => {
  const frontendTqUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js')
  ).href;
  const frontendTq = await import(frontendTqUrl);

  const segments = [
    // #1 Healthy segment
    {
      id: 1,
      chineseText: '我不能再等下去了。',
      khmerText: 'ខ្ញុំមិនអាចរង់ចាំទៀតទេ។',
      audioUrl: '/uploads/ep1/seg1.mp3',
      ttsStatus: 'ready',
    },
    // #2 Empty Khmer text
    {
      id: 2,
      chineseText: '你快走吧！',
      khmerText: '   ',
      audioUrl: '/uploads/ep1/seg2.mp3',
      ttsStatus: 'ready',
    },
    // #3 Punctuation-only Khmer text
    {
      id: 3,
      chineseText: '加油！',
      khmerText: '...',
      audioUrl: null,
    },
    // #4 Explicit filler "សូមរង់ចាំ" + truncation "សូមរង់..."
    {
      id: 4,
      chineseText: '这是什么地方？',
      khmerText: 'សូមរង់ចាំ...',
      audioUrl: '/uploads/ep1/seg4.mp3',
    },
    {
      id: 5,
      chineseText: '快看那边！',
      khmerText: 'សូមរង់...',
      audioUrl: null,
    },
    // #6..#10 Repeated <=40-char Khmer on >=5 segments with differing Chinese
    { id: 6, chineseText: '第一句台词', khmerText: 'ឃ្លាដដែលៗ', audioUrl: '/uploads/ep1/seg6.mp3' },
    { id: 7, chineseText: '第二句台词', khmerText: 'ឃ្លាដដែលៗ', audioUrl: '/uploads/ep1/seg7.mp3' },
    { id: 8, chineseText: '第三句台词', khmerText: 'ឃ្លាដដែលៗ', audioUrl: '/uploads/ep1/seg8.mp3' },
    { id: 9, chineseText: '第四句台词', khmerText: 'ឃ្លាដដែលៗ', audioUrl: '/uploads/ep1/seg9.mp3' },
    { id: 10, chineseText: '第五句台词', khmerText: 'ឃ្លាដដែលៗ', audioUrl: '/uploads/ep1/seg10.mp3' },
    // #11..#15 Repeated Khmer for IDENTICAL Chinese ("好" x5) -> must NOT be flagged
    { id: 11, chineseText: '好', khmerText: 'ល្អ', audioUrl: '/uploads/ep1/seg11.mp3', ttsStatus: 'ready' },
    { id: 12, chineseText: '好', khmerText: 'ល្អ', audioUrl: '/uploads/ep1/seg12.mp3', ttsStatus: 'ready' },
    { id: 13, chineseText: '好', khmerText: 'ល្អ', audioUrl: '/uploads/ep1/seg13.mp3', ttsStatus: 'ready' },
    { id: 14, chineseText: '好', khmerText: 'ល្អ', audioUrl: '/uploads/ep1/seg14.mp3', ttsStatus: 'ready' },
    { id: 15, chineseText: '好', khmerText: 'ល្អ', audioUrl: '/uploads/ep1/seg15.mp3', ttsStatus: 'ready' },
    // #16 VOICE-BROKEN: real Khmer text, missing audioUrl
    {
      id: 16,
      chineseText: '师父救命！',
      khmerText: 'លោកគ្រូជួយផង!',
      audioUrl: null,
      ttsStatus: 'pending',
    },
    // #17 VOICE-BROKEN: real Khmer text, ttsStatus failed
    {
      id: 17,
      chineseText: '小心后面！',
      khmerText: 'ប្រយ័ត្នខាងក្រោយ!',
      audioUrl: '/uploads/ep1/seg17.mp3',
      ttsStatus: 'failed',
    },
    // #18 VOICE-BROKEN: audioFileMissing flag true
    {
      id: 18,
      chineseText: '别过来！',
      khmerText: 'កុំចូលមក!',
      audioUrl: '/uploads/ep1/seg18.mp3',
      audioFileMissing: true,
    },
  ];

  const ep = { id: 'ep_1', scriptData: { segments } };
  const beScan = backendTq.scanEpisodeBrokenSegments(ep);
  const feScan = frontendTq.scanEpisodeBrokenSegments(ep);

  assert.deepEqual(beScan.textBrokenSegmentIds, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(beScan.voiceBrokenSegmentIds, [16, 17, 18]);
  assert.equal(beScan.totalBrokenCount, 12);

  // Parity check between backend CommonJS and frontend ESM
  assert.deepEqual(feScan.textBrokenSegmentIds, beScan.textBrokenSegmentIds);
  assert.deepEqual(feScan.voiceBrokenSegmentIds, beScan.voiceBrokenSegmentIds);
  assert.equal(feScan.totalBrokenCount, beScan.totalBrokenCount);
});

test('geminiRouteHelpers: episode-level hasAudio/Master flags never override broken segment counts', async () => {
  const helpersUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js')
  ).href;
  const helpers = await import(helpersUrl);

  const epBroken = {
    id: 'ep_2',
    hasAudio: true,
    audioGenerated: true,
    fullAudioUrl: '/uploads/ep_2_narration_khmer.mp3',
    scriptData: {
      segments: [
        { id: 1, chineseText: '你好', khmerText: 'សួស្តី', audioUrl: '/uploads/1.mp3', ttsStatus: 'ready' },
        { id: 2, chineseText: '什么', khmerText: 'សន្ទនា', audioUrl: '/uploads/2.mp3', ttsStatus: 'ready' },
      ],
    },
  };

  const epHealthy = {
    id: 'ep_3',
    hasAudio: true,
    audioGenerated: true,
    fullAudioUrl: '/uploads/ep_3_narration_khmer.mp3',
    scriptData: {
      segments: [
        { id: 1, chineseText: '你好', khmerText: 'សួស្តី', audioUrl: '/uploads/1.mp3', ttsStatus: 'ready' },
      ],
    },
  };

  assert.equal(helpers.checkEpisodeHasAudioReady(epBroken), false);
  assert.equal(helpers.checkEpisodeHasAudioReady(epHealthy), true);

  const translateSummary = helpers.computeSeriesTranslateSummary([epBroken, epHealthy]);
  assert.equal(translateSummary.isTranslateAllDone, false);
  assert.equal(translateSummary.totalTextBrokenCount, 1);
  assert.equal(translateSummary.healthyScriptedCount, 1);
});

test('runRepairBrokenSegmentsJob: sweeps ONLY broken subset, preserves healthy mtimes, handles quota partial & idempotent resume', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_repair_unit';
  const episodeId = 'ep_1';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  // Healthy segment audio file on disk (mtime must remain untouched!)
  const healthyAudioPath = path.join(epAudioDir, 'seg_1_healthy.mp3');
  fs.writeFileSync(healthyAudioPath, Buffer.from('HEALTHY_MP3_BYTES_DO_NOT_TOUCH'));
  const pastTime = new Date(Date.now() - 120_000);
  fs.utimesSync(healthyAudioPath, pastTime, pastTime);
  const beforeMtimeMs = fs.statSync(healthyAudioPath).mtimeMs;

  // Stale filler audio file on disk for seg #2 (must NOT overwrite healthy file; seg #2 gets fresh audio)
  const staleFillerAudioPath = path.join(epAudioDir, 'seg_2_stale.mp3');
  fs.writeFileSync(staleFillerAudioPath, Buffer.from('STALE_FILLER_AUDIO'));

  const initialSeries = {
    id: seriesId,
    title: 'Repair Test Series',
    episodes: [
      {
        id: episodeId,
        episodeNumber: 1,
        title: 'Episode 1',
        hasAudio: true,
        audioGenerated: true,
        scriptData: {
          hasScript: true,
          segments: [
            {
              id: 1,
              start: '00:00',
              end: '00:03',
              startSec: 0,
              endSec: 3,
              chineseText: '师兄请留步。',
              khmerText: 'បងប្រុសសូមឈប់សិន។',
              audioPath: healthyAudioPath,
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg_1_healthy.mp3`,
              ttsStatus: 'ready',
            },
            {
              id: 2,
              start: '00:03',
              end: '00:06',
              startSec: 3,
              endSec: 6,
              chineseText: '这颗丹药到底是什么？',
              khmerText: 'សន្ទនា',
              audioPath: staleFillerAudioPath,
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg_2_stale.mp3`,
              ttsStatus: 'ready',
            },
            {
              id: 3,
              start: '00:06',
              end: '00:09',
              startSec: 6,
              endSec: 9,
              chineseText: '系统没有骗你！',
              khmerText: 'សូមរង់...',
              audioPath: null,
              audioUrl: null,
              ttsStatus: 'pending',
            },
            {
              id: 4,
              start: '00:09',
              end: '00:12',
              startSec: 9,
              endSec: 12,
              chineseText: '我们快离开这里！',
              khmerText: 'ពួកយើងប្រញាប់ចាកចេញពីទីនេះទៅ!',
              audioPath: null,
              audioUrl: null,
              ttsStatus: 'failed',
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(initialSeries, null, 2), 'utf8');

  const translatedIdsPass1 = [];
  const voicedIdsPass1 = [];

  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job, signal) => {
    return runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal,
      // Simulate Pass 1: fixes seg #2, rejects still-junk on seg #3, then hits 429 quota!
      translateBatchFn: async (inputLines) => {
        for (const l of inputLines) translatedIdsPass1.push(l.id);
        return [
          { id: 2, khmerText: 'ថ្នាំទិព្វនេះជាអ្វីឱ្យប្រាកដ?' },
          { id: 3, khmerText: 'សូមរង់ចាំ...' }, // still-junk -> detector MUST reject!
        ];
      },
      generateBatchTtsFn: async (subset, audioDir) => {
        return subset.map((seg) => {
          voicedIdsPass1.push(seg.id);
          const outFile = path.join(audioDir, `repaired_seg_${seg.id}.mp3`);
          fs.writeFileSync(outFile, Buffer.from(`FRESH_TTS_${seg.id}`));
          return {
            ...seg,
            audioPath: outFile,
            audioFile: path.basename(outFile),
            audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
            ttsStatus: 'ready',
            audioGenerated: true,
          };
        });
      },
      syncNarrationFn: async (_segs, fullAudioPath) => {
        fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_NARRATION_SYNCED'));
      },
    });
  };

  try {
    // ── PASS 1: Partial completion (seg #3 remains broken because output was still junk) ──
    const { jobData: job1 } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 3,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });

    const doneJob1 = await waitForJobTerminal(queue, job1.jobId);
    assert.equal(doneJob1.status, JOB_STATUS.PARTIAL);
    assert.equal(doneJob1.finalResult.fixedCount, 2); // seg #2 + seg #4 fixed
    assert.equal(doneJob1.finalResult.remainingCount, 1); // seg #3 still broken
    assert.match(doneJob1.finalResult.message, /^កែបាន 2 • នៅសល់ 1.*ចុចម្ដងទៀតដើម្បីបន្ត$/);

    // Healthy seg #1 must NEVER have been passed to translator or TTS, and mtime must be untouched!
    assert.deepEqual(translatedIdsPass1, [2, 3]);
    assert.deepEqual(voicedIdsPass1, [2, 4]);
    assert.equal(fs.statSync(healthyAudioPath).mtimeMs, beforeMtimeMs);

    // ── PASS 2: Idempotent second press resumes strictly remaining 1 segment (#3) ──
    const translatedIdsPass2 = [];
    const voicedIdsPass2 = [];
    queue.workerHandler = async (job, signal) => {
      return runRepairBrokenSegmentsJob(job, {
        projectsDir,
        baseUploadsDir: tmpRoot,
        queue,
        signal,
        translateBatchFn: async (inputLines) => {
          for (const l of inputLines) translatedIdsPass2.push(l.id);
          return [{ id: 3, khmerText: 'ប្រព័ន្ធមិនបានកុហកឯងទេ!' }];
        },
        generateBatchTtsFn: async (subset, audioDir) => {
          return subset.map((seg) => {
            voicedIdsPass2.push(seg.id);
            const outFile = path.join(audioDir, `repaired_seg_${seg.id}_p2.mp3`);
            fs.writeFileSync(outFile, Buffer.from(`FRESH_TTS_P2_${seg.id}`));
            return {
              ...seg,
              audioPath: outFile,
              audioFile: path.basename(outFile),
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
              ttsStatus: 'ready',
              audioGenerated: true,
            };
          });
        },
        syncNarrationFn: async (_segs, fullAudioPath) => {
          fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_NARRATION_SYNCED_P2'));
        },
      });
    };

    const { jobData: job2 } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 1,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    const doneJob2 = queue.getJob(job2.jobId);
    assert.equal(doneJob2.status, JOB_STATUS.COMPLETED);
    assert.equal(doneJob2.finalResult.fixedCount, 1);
    assert.equal(doneJob2.finalResult.remainingCount, 0);

    // Only remaining seg #3 was translated & voiced in Pass 2
    assert.deepEqual(translatedIdsPass2, [3]);
    assert.deepEqual(voicedIdsPass2, [3]);
    assert.equal(fs.statSync(healthyAudioPath).mtimeMs, beforeMtimeMs);

    // Final stored scan confirms broken == 0
    const updatedSeries = JSON.parse(fs.readFileSync(path.join(seriesDir, 'series.json'), 'utf8'));
    const checkFn = buildDiskAudioChecker(epAudioDir, tmpRoot);
    const finalScan = backendTq.scanEpisodeBrokenSegments(updatedSeries.episodes[0], {
      checkAudioFileFn: checkFn,
    });
    assert.equal(finalScan.totalBrokenCount, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob: simulated mid-job 429 quota exhaustion reports exact partial message and resumes cleanly', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_quota_sim';
  const episodeId = 'ep_1';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  // Build 30 broken segments (> REPAIR_BATCH_SIZE=25 so batch 1 fixes 25 and batch 2 hits 429 quota on remaining 5)
  const segs = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    start: '00:00',
    end: '00:02',
    startSec: i * 2,
    endSec: (i + 1) * 2,
    chineseText: `台词第${i + 1}句`,
    khmerText: 'សន្ទនា',
    audioUrl: null,
    ttsStatus: 'pending',
  }));

  fs.writeFileSync(
    path.join(seriesDir, 'series.json'),
    JSON.stringify({
      id: seriesId,
      episodes: [{ id: episodeId, episodeNumber: 1, title: 'EP1', scriptData: { hasScript: true, segments: segs } }],
    }),
    'utf8'
  );

  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job, signal) => {
    return runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal,
      translateBatchFn: async (inputLines, { batchIndex }) => {
        if (batchIndex >= 1) {
          const err = new Error('429 Resource has been exhausted (quota)');
          err.status = 429;
          throw err;
        }
        return inputLines.map((l) => ({ id: l.id, khmerText: `ឃ្លាពិតប្រាកដទី ${l.id}` }));
      },
      generateBatchTtsFn: async (subset, audioDir) =>
        subset.map((seg) => {
          const outFile = path.join(audioDir, `q_seg_${seg.id}.mp3`);
          fs.writeFileSync(outFile, Buffer.from(`AUDIO_${seg.id}`));
          return {
            ...seg,
            audioPath: outFile,
            audioFile: path.basename(outFile),
            audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
            ttsStatus: 'ready',
            audioGenerated: true,
          };
        }),
      syncNarrationFn: async (_segs, fullAudioPath) => {
        fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_QUOTA_PARTIAL'));
      },
    });
  };

  try {
    const { jobData: pass1Job } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 30,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });

    await new Promise((resolve) => setTimeout(resolve, 200));
    const j1 = queue.getJob(pass1Job.jobId);
    assert.equal(j1.status, JOB_STATUS.PARTIAL);
    assert.equal(j1.finalResult.fixedCount, 25);
    assert.equal(j1.finalResult.remainingCount, 5);
    assert.equal(j1.finalResult.message, 'កែបាន 25 • នៅសល់ 5 (quota) — ចុចម្ដងទៀតដើម្បីបន្ត');

    // Second press resumes ONLY the remaining 5 segments
    let pass2BatchCount = 0;
    queue.workerHandler = async (job, signal) => {
      return runRepairBrokenSegmentsJob(job, {
        projectsDir,
        baseUploadsDir: tmpRoot,
        queue,
        signal,
        translateBatchFn: async (inputLines) => {
          pass2BatchCount += 1;
          assert.deepEqual(inputLines.map((l) => l.id), [26, 27, 28, 29, 30]);
          return inputLines.map((l) => ({ id: l.id, khmerText: `ឃ្លាពិតប្រាកដទី ${l.id}` }));
        },
        generateBatchTtsFn: async (subset, audioDir) =>
          subset.map((seg) => {
            const outFile = path.join(audioDir, `q_seg_${seg.id}.mp3`);
            fs.writeFileSync(outFile, Buffer.from(`AUDIO_${seg.id}`));
            return {
              ...seg,
              audioPath: outFile,
              audioFile: path.basename(outFile),
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
              ttsStatus: 'ready',
              audioGenerated: true,
            };
          }),
        syncNarrationFn: async (_segs, fullAudioPath) => {
          fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_QUOTA_COMPLETE'));
        },
      });
    };

    const { jobData: pass2Job } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 5,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });

    await new Promise((resolve) => setTimeout(resolve, 200));
    const j2 = queue.getJob(pass2Job.jobId);
    assert.equal(pass2BatchCount, 1);
    assert.equal(j2.status, JOB_STATUS.COMPLETED);
    assert.equal(j2.finalResult.fixedCount, 5);
    assert.equal(j2.finalResult.remainingCount, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('POST /api/jobs/repair-broken: returns truthful scanBefore and skips healthy episodes', async () => {
  const jobRoutes = require('../routes/jobRoutes');
  const { uploadsDir } = require('../utils/pathUtils');

  const testSeriesId = `series_route_repair_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', testSeriesId);
  fs.mkdirSync(seriesDir, { recursive: true });

  const seriesPayload = {
    id: testSeriesId,
    title: 'Route Repair Test',
    episodes: [
      {
        id: 'ep_healthy',
        episodeNumber: 1,
        title: 'Healthy Ep',
        scriptData: {
          hasScript: true,
          segments: [
            { id: 1, chineseText: '你好', khmerText: 'សួស្តី', audioUrl: null }, // wait: missing audio -> let's make an actual disk file below!
          ],
        },
      },
      {
        id: 'ep_broken',
        episodeNumber: 2,
        title: 'Broken Ep',
        scriptData: {
          hasScript: true,
          segments: [
            { id: 1, chineseText: '快走', khmerText: 'សន្ទនា', audioUrl: null },
          ],
        },
      },
    ],
  };

  // Create real audio file for ep_healthy seg #1
  const healthyAudioDir = path.join(seriesDir, 'episodes', 'ep_healthy', 'audio');
  fs.mkdirSync(healthyAudioDir, { recursive: true });
  const healthyFile = path.join(healthyAudioDir, 'ok.mp3');
  fs.writeFileSync(healthyFile, Buffer.from('OK_AUDIO'));
  seriesPayload.episodes[0].scriptData.segments[0].audioPath = healthyFile;
  seriesPayload.episodes[0].scriptData.segments[0].audioUrl = `/uploads/projects/${testSeriesId}/episodes/ep_healthy/audio/ok.mp3`;

  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesPayload, null, 2), 'utf8');

  const app = express();
  app.use(express.json());
  app.use('/api/jobs', jobRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // Request repair with NO apiKey first when textBroken > 0 -> expects 400 clear message
    const res400 = await fetch(`http://127.0.0.1:${port}/api/jobs/repair-broken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seriesId: testSeriesId,
        episodeIds: ['ep_healthy', 'ep_broken'],
      }),
    });
    assert.equal(res400.status, 400);

    // Request repair ONLY on ep_healthy -> 0 jobs enqueued, skippedHealthyCount === 1
    const resHealthyOnly = await fetch(`http://127.0.0.1:${port}/api/jobs/repair-broken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seriesId: testSeriesId,
        episodeIds: ['ep_healthy'],
      }),
    });
    const dataHealthyOnly = await resHealthyOnly.json();
    assert.equal(resHealthyOnly.status, 200);
    assert.equal(dataHealthyOnly.enqueuedCount, 0);
    assert.equal(dataHealthyOnly.skippedHealthyCount, 1);
    assert.equal(dataHealthyOnly.scanBefore.totalBrokenCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('Non-Chinese SenseVoice ASR hallucinations are auto-dropped at Stage 4, Stitcher, and Parity while preserving visual_ocr & Hanzi', async () => {
  const frontendTqUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js')
  ).href;
  const frontendTq = await import(frontendTqUrl);

  const sampleSegments = [
    // Non-Chinese SenseVoice ASR junk -> MUST drop
    { id: 1, startSec: 1, endSec: 2, evidenceSource: 'audio_asr', spokenAudioText: 'The.', originalChineseText: 'The.', ocrSubtitleText: '' },
    { id: 2, startSec: 3, endSec: 4, evidenceSource: 'sense_voice_local', spokenAudioText: 'Yeah.', originalChineseText: 'Yeah.', ocrSubtitleText: '' },
    // Non-Hanzi visual OCR (e.g. mathematical formula) -> MUST keep
    { id: 3, startSec: 5, endSec: 6, evidenceSource: 'visual_ocr', ocrSubtitleText: 'E=MC²', originalChineseText: 'E=MC²' },
    // Mixed audio_asr that HAS Chinese Hanzi -> MUST keep
    { id: 4, startSec: 7, endSec: 8, evidenceSource: 'audio_asr', spokenAudioText: '好 OK!', originalChineseText: '好 OK!' },
    // User-overridden segment -> MUST keep
    { id: 5, startSec: 9, endSec: 10, evidenceSource: 'audio_asr', originalChineseText: 'Okay', userOverridden: true },
  ];

  assert.deepEqual(
    sampleSegments.map((s) => backendTq.isNonChineseAsrHallucination(s)),
    [true, false, false, false, false]
  );
  assert.deepEqual(
    sampleSegments.map((s) => frontendTq.isNonChineseAsrHallucination(s)),
    sampleSegments.map((s) => backendTq.isNonChineseAsrHallucination(s)),
    'Backend & frontend isNonChineseAsrHallucination must have 100% parity'
  );

  // Stage 4 keeps real short answer words while dropping unrelated English/punctuation hallucinations.
  const stage4Filtered = filterValidChineseAsrSegments([
    { startSec: 1, endSec: 2, text: 'The.', chineseText: 'The.' },
    { startSec: 3, endSec: 4, spokenAudioText: '你好，快过来！', text: '你好，快过来！' },
    { startSec: 5, endSec: 6, text: 'Yeah.' },
  ]);
  assert.equal(stage4Filtered.length, 2);
  assert.equal(stage4Filtered[0].text, '你好，快过来！');
  assert.equal(stage4Filtered[1].text, 'Yeah.');

  // ChunkOrchestrator stitcher filters cached/stitched audio_asr hallucinations while preserving visual_ocr
  const stitched = stitchAndDeduplicateSegments(sampleSegments);
  assert.deepEqual(
    stitched.map((s) => s.originalChineseText),
    ['Yeah.', 'E=MC²', '好 OK!', 'Okay']
  );
});

test('runRepairBrokenSegmentsJob: auto-drops non-Chinese audio_asr hallucinations, persists cleanup, and retries broken text lines when enabled', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_repair_drop_asr_junk';
  const ep1Id = 'ep_1';
  const ep2Id = 'ep_2';
  const seriesDir = path.join(projectsDir, seriesId);
  const ep1AudioDir = path.join(seriesDir, 'episodes', ep1Id, 'audio');
  const ep2AudioDir = path.join(seriesDir, 'episodes', ep2Id, 'audio');
  fs.mkdirSync(ep1AudioDir, { recursive: true });
  fs.mkdirSync(ep2AudioDir, { recursive: true });

  const healthyAudio = path.join(ep1AudioDir, 'seg1_ok.mp3');
  fs.writeFileSync(healthyAudio, Buffer.from('HEALTHY_AUDIO_BYTES'));
  const pastTime = new Date(Date.now() - 90_000);
  fs.utimesSync(healthyAudio, pastTime, pastTime);
  const beforeMtime = fs.statSync(healthyAudio).mtimeMs;

  const seriesData = {
    id: seriesId,
    title: 'Repair Junk Test',
    episodes: [
      {
        id: ep1Id,
        episodeNumber: 1,
        title: 'EP1 Junk Only',
        hasAudio: true,
        audioGenerated: true,
        scriptData: {
          hasScript: true,
          segments: [
            {
              id: 1,
              startSec: 0,
              endSec: 2,
              chineseText: '你来了。',
              khmerText: 'អ្នកមកដល់ហើយ។',
              audioPath: healthyAudio,
              audioUrl: `/uploads/projects/${seriesId}/episodes/${ep1Id}/audio/seg1_ok.mp3`,
              ttsStatus: 'ready',
            },
            {
              id: 2,
              startSec: 2,
              endSec: 4,
              evidenceSource: 'audio_asr',
              spokenAudioText: 'The.',
              chineseText: 'The.',
              khmerText: '',
              audioUrl: null,
            },
            {
              id: 3,
              startSec: 4,
              endSec: 6,
              evidenceSource: 'sense_voice_local',
              spokenAudioText: 'Clearly.',
              chineseText: 'Clearly.',
              khmerText: '។',
              audioUrl: null,
            },
          ],
        },
      },
      {
        id: ep2Id,
        episodeNumber: 2,
        title: 'EP2 Retry Recovery',
        scriptData: {
          hasScript: true,
          segments: [
            {
              id: 10,
              startSec: 0,
              endSec: 2,
              evidenceSource: 'audio_asr',
              spokenAudioText: 'Thank you.',
              chineseText: 'Thank you.',
              khmerText: '!',
              audioUrl: null,
            },
            {
              id: 11,
              startSec: 2,
              endSec: 5,
              evidenceSource: 'visual_ocr',
              ocrSubtitleText: '别动！',
              chineseText: '别动！',
              khmerText: '។',
              audioUrl: null,
              ttsStatus: 'pending',
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesData, null, 2), 'utf8');

  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });

  try {
    // 1. EP1 has only 1 healthy line + 2 non-Chinese audio_asr hallucinations -> drops junk cleanly without calling translator or touching healthy mtime
    let translateCalledEp1 = false;
    queue.workerHandler = async (job, signal) =>
      runRepairBrokenSegmentsJob(job, {
        projectsDir,
        baseUploadsDir: tmpRoot,
        queue,
        signal,
        translateBatchFn: async () => {
          translateCalledEp1 = true;
          return [];
        },
      });

    const { jobData: jobEp1 } = queue.enqueueJob({
      seriesId,
      episodeId: ep1Id,
      mode: 'repair_broken',
      totalSegments: 2,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });
    const done1 = await waitForJobTerminal(queue, jobEp1.jobId);
    assert.equal(done1.status, JOB_STATUS.COMPLETED);
    assert.equal(done1.finalResult.droppedJunkCount, 2);
    assert.equal(done1.finalResult.remainingCount, 0);
    assert.equal(translateCalledEp1, false);
    assert.equal(fs.statSync(healthyAudio).mtimeMs, beforeMtime);

    const ep1DataPath = path.join(seriesDir, 'episodes', ep1Id, 'episode-data.json');
    const diskAfter1 = fs.existsSync(ep1DataPath)
      ? JSON.parse(fs.readFileSync(ep1DataPath, 'utf8'))
      : JSON.parse(fs.readFileSync(path.join(seriesDir, 'series.json'), 'utf8')).episodes[0];
    assert.deepEqual(
      diskAfter1.scriptData.segments.map((s) => s.id),
      [1]
    );

    // 2. EP2 drops audio_asr "Oh." AND rescues visual_ocr "别动！" via in-job retry when pass 1 returns punctuation-only "..."
    const seenCalls = [];
    queue.workerHandler = async (job, signal) =>
      runRepairBrokenSegmentsJob(job, {
        projectsDir,
        baseUploadsDir: tmpRoot,
        queue,
        signal,
        enableInJobRetry: true,
        translateBatchFn: async (inputLines, { isRetry }) => {
          seenCalls.push({ isRetry: Boolean(isRetry), ids: inputLines.map((l) => l.id) });
          if (!isRetry) {
            return [{ id: 11, khmerText: '...' }];
          }
          return [{ id: 11, khmerText: 'កុំកម្រើក!' }];
        },
        generateBatchTtsFn: async (subset, audioDir) =>
          subset.map((seg) => {
            const outFile = path.join(audioDir, `ep2_${seg.id}.mp3`);
            fs.writeFileSync(outFile, Buffer.from(`AUDIO_${seg.id}`));
            return {
              ...seg,
              audioPath: outFile,
              audioFile: path.basename(outFile),
              audioUrl: `/uploads/projects/${seriesId}/episodes/${ep2Id}/audio/${path.basename(outFile)}`,
              ttsStatus: 'ready',
              audioGenerated: true,
            };
          }),
        syncNarrationFn: async (_segs, fullAudioPath) => {
          fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_EP2'));
        },
      });

    const { jobData: jobEp2 } = queue.enqueueJob({
      seriesId,
      episodeId: ep2Id,
      mode: 'repair_broken',
      totalSegments: 2,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });
    const done2 = await waitForJobTerminal(queue, jobEp2.jobId);
    assert.equal(done2.status, JOB_STATUS.COMPLETED);
    assert.equal(done2.finalResult.droppedJunkCount, 1);
    assert.equal(done2.finalResult.remainingCount, 0);
    assert.deepEqual(seenCalls, [
      { isRetry: false, ids: [11] },
      { isRetry: true, ids: [11] },
    ]);

    const ep2DataPath = path.join(seriesDir, 'episodes', ep2Id, 'episode-data.json');
    const diskAfter2 = fs.existsSync(ep2DataPath)
      ? JSON.parse(fs.readFileSync(ep2DataPath, 'utf8'))
      : JSON.parse(fs.readFileSync(path.join(seriesDir, 'series.json'), 'utf8')).episodes[1];
    assert.equal(diskAfter2.scriptData.segments.length, 1);
    assert.equal(diskAfter2.scriptData.segments[0].khmerText, 'កុំកម្រើក!');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Batch Generate Studio & Job Dashboard contain ZERO browser native confirm/alert dialogs', () => {
  const dashboardDir = path.resolve(__dirname, '../../frontend/src/components/dashboard');
  const commonDir = path.resolve(__dirname, '../../frontend/src/components/common');
  const filesToScan = [];

  const collectJsFiles = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectJsFiles(fullPath);
      } else if (/\.(js|jsx)$/.test(entry.name)) {
        filesToScan.push(fullPath);
      }
    }
  };
  collectJsFiles(dashboardDir);
  collectJsFiles(commonDir);

  assert.ok(filesToScan.length >= 6, 'Expected dashboard & common components to be scanned');
  for (const filePath of filesToScan) {
    const code = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /\bwindow\.confirm\s*\(/.test(code),
      false,
      `${path.basename(filePath)} must NOT call browser window.confirm()`
    );
    assert.equal(
      /(?:^|[^\w$.])alert\s*\(/m.test(code),
      false,
      `${path.basename(filePath)} must NOT call browser alert()`
    );
  }

  const studioDialogCode = fs.readFileSync(path.join(commonDir, 'StudioConfirmDialog.jsx'), 'utf8');
  assert.ok(studioDialogCode.includes('data-testid="studio-confirm-modal"'));
  assert.ok(studioDialogCode.includes('data-testid="studio-confirm-ok-btn"'));
  assert.ok(studioDialogCode.includes('data-testid="studio-confirm-cancel-btn"'));

  const geminiModalCode = fs.readFileSync(path.join(dashboardDir, 'GeminiRouteModal.jsx'), 'utf8');
  assert.ok(geminiModalCode.includes('StudioConfirmDialog'));
  assert.ok(geminiModalCode.includes('openStudioDialog'));
});

test('runRepairBrokenSegmentsJob (aiClient path): resolves wrapped/string/re-indexed responses + single-line rescue and clears MISSING_SEGMENT_TRANSLATION', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_repair_aiclient';
  const episodeId = 'ep_6';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  const healthyAudio = path.join(epAudioDir, 'seg1_ok.mp3');
  fs.writeFileSync(healthyAudio, Buffer.from('HEALTHY_AUDIO_OK'));
  const pastTime = new Date(Date.now() - 80_000);
  fs.utimesSync(healthyAudio, pastTime, pastTime);
  const beforeMtime = fs.statSync(healthyAudio).mtimeMs;

  const seriesData = {
    id: seriesId,
    title: 'AI Client Repair Test',
    episodes: [
      {
        id: episodeId,
        episodeNumber: 6,
        title: 'EP6',
        scriptData: {
          hasScript: true,
          segments: [
            {
              id: 1,
              startSec: 0,
              endSec: 2,
              chineseText: '大家快看！',
              khmerText: 'អ្នកទាំងអស់គ្នាមើល!',
              audioPath: healthyAudio,
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg1_ok.mp3`,
              ttsStatus: 'ready',
            },
            {
              id: 67,
              startSec: 2,
              endSec: 4,
              evidenceSource: 'visual_ocr',
              ocrSubtitleText: '天眼视角',
              chineseText: '天眼视角',
              khmerText: '',
              khmerTranslatedText: '',
              reviewNeeded: true,
              translationWarning: 'MISSING_SEGMENT_TRANSLATION',
              validationErrors: ['មិនមានលទ្ធផលបកប្រែពី AI សម្រាប់បន្ទាត់ #67'],
              audioUrl: null,
            },
            {
              id: 86,
              startSec: 4,
              endSec: 6,
              chineseText: '你这个混蛋，',
              khmerText: '',
              khmerTranslatedText: '',
              reviewNeeded: true,
              translationWarning: 'MISSING_SEGMENT_TRANSLATION',
              validationErrors: ['មិនមានលទ្ធផលបកប្រែពី AI សម្រាប់បន្ទាត់ #86'],
              audioUrl: null,
            },
            {
              id: 233,
              startSec: 6,
              endSec: 9,
              chineseText: '不然你们走到灵虚圣地得走多少年',
              khmerText: '។',
              khmerTranslatedText: '។',
              reviewNeeded: true,
              translationWarning: 'TRANSLATION_FAILED',
              validationErrors: ['ការបកប្រែ AI បរាជ័យសម្រាប់ Batch 12'],
              audioUrl: null,
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesData, null, 2), 'utf8');

  const mockAiClient = {
    models: {
      generateContent: async ({ contents }) => {
        const prompt = String(contents[0] || '');
        if (!prompt.includes('RETRY REPAIR:')) {
          // Pass 1 returns wrapper { segments } + string index "#2" (seg id 67) and omits 86 & 233
          return {
            text: JSON.stringify({
              segments: [{ index: '#2', khmerText: 'ទិដ្ឋភាពភ្នែកទិព្វ' }],
            }),
          };
        }
        // Shared 1-pass repair returns re-indexed/string items for remaining cues (#3 id 86 & #4 id 233)
        return {
          text: JSON.stringify([
            { index: 1, khmerText: 'អាចង្រៃឯងនេះ,' },
            { index: '4', khmerText: 'បើមិនអញ្ចឹង ពួកឯងដើរដល់ដែនដីលីងស៊ូប៉ុន្មានឆ្នាំ?' },
          ]),
        };
      },
    },
  };

  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job, signal) =>
    runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal,
      aiClient: mockAiClient,
      generateBatchTtsFn: async (subset, audioDir) =>
        subset.map((seg) => {
          const outFile = path.join(audioDir, `ep6_${seg.id}.mp3`);
          fs.writeFileSync(outFile, Buffer.from(`AUDIO_${seg.id}`));
          return {
            ...seg,
            audioPath: outFile,
            audioFile: path.basename(outFile),
            audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
            ttsStatus: 'ready',
            audioGenerated: true,
          };
        }),
      syncNarrationFn: async (_segs, fullAudioPath) => {
        fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_EP6'));
      },
    });

  try {
    const { jobData } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 3,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 200));

    const done = queue.getJob(jobData.jobId);
    assert.equal(done.status, JOB_STATUS.COMPLETED);
    assert.equal(done.finalResult.textFixed, 3);
    assert.equal(done.finalResult.voiceFixed, 3);
    assert.equal(done.finalResult.remainingCount, 0);
    assert.equal(fs.statSync(healthyAudio).mtimeMs, beforeMtime);

    const ep6DataPath = path.join(seriesDir, 'episodes', episodeId, 'episode-data.json');
    const diskEp6 = fs.existsSync(ep6DataPath)
      ? JSON.parse(fs.readFileSync(ep6DataPath, 'utf8'))
      : JSON.parse(fs.readFileSync(path.join(seriesDir, 'series.json'), 'utf8')).episodes[0];
    const segs = diskEp6.scriptData.segments;
    assert.equal(segs[1].khmerText, 'ទិដ្ឋភាពភ្នែកទិព្វ');
    assert.equal(segs[2].khmerText, 'អាចង្រៃឯងនេះ,');
    assert.equal(segs[3].khmerText, 'បើមិនអញ្ចឹង ពួកឯងដើរដល់ដែនដីលីងស៊ូប៉ុន្មានឆ្នាំ?');
    for (const repaired of [segs[1], segs[2], segs[3]]) {
      assert.equal(repaired.translationStatus, 'translated');
      assert.deepEqual(repaired.validationErrors, []);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob: forwards FOREIGN_LATIN_LEAK rejectionReason to retry and repairs cleanly', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_foreign_latin_retry';
  const episodeId = 'ep_27';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  const healthyAudio = path.join(epAudioDir, 'seg_1.mp3');
  fs.writeFileSync(healthyAudio, Buffer.from('HEALTHY_AUDIO'));

  const seriesPayload = {
    id: seriesId,
    title: seriesId,
    episodes: [
      {
        id: episodeId,
        episodeNumber: 27,
        audioGenerated: false,
        audioOutdated: true,
        scriptData: {
          segments: [
            {
              id: 1,
              startSec: 0,
              endSec: 2.0,
              originalChineseText: '你好',
              khmerText: 'សួស្ដី!',
              audioPath: healthyAudio,
              audioFile: 'seg_1.mp3',
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg_1.mp3`,
              ttsStatus: 'ready',
            },
            {
              id: 83,
              startSec: 115.2,
              endSec: 116.4,
              originalChineseText: '可能有黑客进化者在监听',
              khmerText: 'ប្រហែលមានអ្នកវិវត្តន៍ Hacker លួចស្ដាប់',
              ttsStatus: 'pending',
              audioOutdated: true,
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesPayload, null, 2));

  let retryCapturedReasons = [];
  let pass = 0;
  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job, signal) =>
    runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal,
      enableInJobRetry: true,
      translateBatchFn: async (lines) => {
        pass++;
        if (pass === 1) {
          return [{ id: 83, khmerText: 'ប្រហែលមានអ្នកវិវត្តន៍ Hacker លួចស្ដាប់' }];
        }
        retryCapturedReasons.push(lines[0]?.rejectionReason || '');
        return [{ id: 83, khmerText: 'ប្រហែលមានអ្នកវិវត្តន៍ហេកឃើកំពុងលួចស្ដាប់' }];
      },
      generateBatchTtsFn: async (subset, audioDir) =>
        subset.map((seg) => {
          const outFile = path.join(audioDir, `ep27_${seg.id}.mp3`);
          fs.writeFileSync(outFile, Buffer.from(`AUDIO_${seg.id}`));
          return {
            ...seg,
            audioPath: outFile,
            audioFile: path.basename(outFile),
            audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
            ttsStatus: 'ready',
            audioGenerated: true,
          };
        }),
      syncNarrationFn: async (_segs, fullAudioPath) => {
        fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_EP27'));
      },
    });

  try {
    const { jobData } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 2,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 200));

    const done = queue.getJob(jobData.jobId);
    assert.equal(done.status, JOB_STATUS.COMPLETED);
    assert.equal(done.finalResult.textFixed, 1);
    assert.equal(done.finalResult.voiceFixed, 1);
    assert.equal(done.finalResult.remainingCount, 0);
    assert.match(retryCapturedReasons[0] || '', /FOREIGN_LATIN_LEAK/);

    const diskAfter = JSON.parse(fs.readFileSync(path.join(seriesDir, 'series.json'), 'utf8'));
    const ep27DataPath = path.join(seriesDir, 'episodes', episodeId, 'episode-data.json');
    const ep27Data = fs.existsSync(ep27DataPath)
      ? JSON.parse(fs.readFileSync(ep27DataPath, 'utf8'))
      : diskAfter.episodes[0];
    assert.equal(ep27Data.scriptData.segments[1].khmerText, 'ប្រហែលមានអ្នកវិវត្តន៍ហេកឃើកំពុងលួចស្ដាប់');
    assert.equal(diskAfter.episodes[0].audioGenerated, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob: single-line rescue runs 2nd corrective attempt when 1st single-line attempt rejects with FOREIGN_LATIN_LEAK (e.g. Coltons Grand)', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_ep6_hotel_loanword';
  const episodeId = 'ep_6';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  const healthyAudio = path.join(epAudioDir, 'seg_1.mp3');
  fs.writeFileSync(healthyAudio, Buffer.from('HEALTHY_AUDIO'));

  const seriesPayload = {
    id: seriesId,
    episodes: [
      {
        id: episodeId,
        episodeNumber: 6,
        title: 'EP6',
        scriptData: {
          hasScript: true,
          segments: [
            {
              id: 1,
              startSec: 0,
              endSec: 2,
              chineseText: '有什么不合适的',
              khmerText: 'មានអីមិនសម?',
              khmerTranslatedText: 'មានអីមិនសម?',
              audioPath: healthyAudio,
              audioFile: 'seg_1.mp3',
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg_1.mp3`,
              ttsStatus: 'ready',
              audioGenerated: true,
            },
            {
              id: 7,
              startSec: 10.6,
              endSec: 12.2,
              chineseText: '明天晚上去科尔顿大饭店',
              khmerText: '',
              khmerTranslatedText: '',
              userOverridden: true,
              audioUrl: null,
              ttsStatus: 'empty_text',
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesPayload, null, 2));

  const singleAttemptReasons = [];
  let callIdx = 0;
  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job, signal) =>
    runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal,
      enableInJobRetry: true,
      translateBatchFn: async (lines, meta) => {
        callIdx++;
        if (meta?.isSingleLine) {
          singleAttemptReasons.push({ attempt: meta.singleAttempt, reason: lines[0]?.rejectionReason || '' });
          return [{ id: 7, khmerText: 'យប់ស្អែកទៅសណ្ឋាគារកូលតុន។' }];
        }
        return [{ id: 7, khmerText: 'យប់ស្អែកទៅសណ្ឋាគារ Coltons Grand' }];
      },
      generateBatchTtsFn: async (subset, audioDir) =>
        subset.map((seg) => {
          const outFile = path.join(audioDir, `ep6_${seg.id}.mp3`);
          fs.writeFileSync(outFile, Buffer.from(`AUDIO_${seg.id}`));
          return {
            ...seg,
            audioPath: outFile,
            audioFile: path.basename(outFile),
            audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(outFile)}`,
            ttsStatus: 'ready',
            audioGenerated: true,
          };
        }),
      syncNarrationFn: async (_segs, fullAudioPath) => {
        fs.writeFileSync(fullAudioPath, Buffer.from('MASTER_EP6'));
      },
    });

  try {
    const { jobData } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 1,
      config: { isRepairBroken: true },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 250));

    const done = queue.getJob(jobData.jobId);
    assert.equal(done.status, JOB_STATUS.COMPLETED);
    assert.equal(done.finalResult.textFixed, 1);
    assert.equal(done.finalResult.voiceFixed, 1);
    assert.equal(done.finalResult.remainingCount, 0);
    assert.equal(callIdx, 3); // initial batch + retry batch + singleAttempt 0
    assert.equal(singleAttemptReasons.length, 1);
    assert.match(singleAttemptReasons[0].reason, /FOREIGN_LATIN_LEAK/);

    const { getSeriesMetadata } = require('../services/episodeService');
    const hydratedAfter = getSeriesMetadata(seriesId, { forceDisk: true, projectsDir });
    assert.equal(hydratedAfter.episodes[0].scriptData.segments[1].khmerText, 'យប់ស្អែកទៅសណ្ឋាគារកូលតុន។');
    assert.equal(hydratedAfter.episodes[0].audioGenerated, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob: aligns ACKNOWLEDGMENT_GENDER_MISMATCH under manual voice override (EP11 #11) and passes speakerGender to AI', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_repair_ep11_ack';
  const episodeId = 'ep_11';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  const healthyAudio = path.join(epAudioDir, 'seg_1.mp3');
  fs.writeFileSync(healthyAudio, Buffer.from('FAKE_MP3_OK'));

  const seriesPayload = {
    id: seriesId,
    name: 'EP11 Ack Gender Sync Series',
    episodes: [
      {
        id: episodeId,
        episodeNumber: 11,
        title: 'Episode 11',
        scriptData: {
          hasScript: true,
          segments: [
            {
              id: 1,
              startSec: 0,
              endSec: 2,
              chineseText: '雪姨',
              khmerText: 'អ្នកមីង',
              khmerTranslatedText: 'អ្នកមីង',
              audioPath: healthyAudio,
              audioFile: 'seg_1.mp3',
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg_1.mp3`,
              ttsStatus: 'ready',
              audioGenerated: true,
            },
            {
              id: 11,
              startSec: 28,
              endSec: 29.2,
              chineseText: '是',
              khmerText: 'ចាស។',
              khmerTranslatedText: 'ចាស។',
              khmer: 'ចាស។',
              speaker: 'តួស្រី 1',
              speakerGender: 'MALE',
              gender: 'male',
              voiceGender: 'male',
              voiceId: 'km-KH-PisethNeural',
              speakerStatus: 'verified',
              speakerVerified: true,
              voiceAssignmentSource: 'manual',
              userOverridden: true,
              _failed: true,
              error: 'Use the verified speaker response or a natural gender-neutral response',
              audioPath: healthyAudio,
              audioFile: 'seg_1.mp3',
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg_1.mp3`,
              ttsStatus: 'ready',
              audioGenerated: true,
            },
            {
              id: 12,
              startSec: 30,
              endSec: 31.2,
              chineseText: '好的',
              khmerText: '',
              khmerTranslatedText: '',
              speaker: 'តួស្រី 1',
              speakerGender: 'MALE',
              gender: 'male',
              voiceGender: 'male',
              voiceId: 'km-KH-PisethNeural',
              speakerStatus: 'verified',
              speakerVerified: true,
              voiceAssignmentSource: 'manual',
              userOverridden: true,
            },
            {
              id: 13,
              startSec: 32,
              endSec: 33,
              chineseText: '对',
              khmerText: 'ចាស។',
              khmerTranslatedText: 'ចាស។',
              speaker: 'តួស្រី 1',
              speakerGender: 'MALE',
              gender: 'male',
              voiceGender: 'male',
              voiceId: 'km-KH-PisethNeural',
              speakerStatus: 'verified',
              speakerVerified: true,
              manualTextOverridden: true,
              translationSource: 'manual',
              audioPath: healthyAudio,
              audioFile: 'seg_1.mp3',
              audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/seg_1.mp3`,
              ttsStatus: 'ready',
              audioGenerated: true,
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesPayload, null, 2));

  const seenAiLines = [];
  const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
  queue.workerHandler = async (job, signal) =>
    runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal,
      translateBatchFn: async (lines) => {
        seenAiLines.push(...lines);
        return lines.map((l) => ({ id: l.id, khmerText: l.speakerGender === 'male' ? 'បាទ!' : 'ចាស!' }));
      },
    });

  try {
    const { jobData } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 2,
      config: { isRepairBroken: true, repairText: true, repairVoice: false, skipTts: true },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 200));

    const done = queue.getJob(jobData.jobId);
    assert.equal(done.status, JOB_STATUS.COMPLETED);
    assert.equal(done.finalResult.textFixed, 2);
    assert.equal(done.finalResult.remainingCount, 0);

    // #11 should have been fixed deterministically without entering AI batch
    assert.deepEqual(seenAiLines.map((l) => l.id), [12]);
    assert.equal(seenAiLines[0].speakerGender, 'male');

    const { getSeriesMetadata } = require('../services/episodeService');
    const hydrated = getSeriesMetadata(seriesId, { forceDisk: true, projectsDir });
    const seg11 = hydrated.episodes[0].scriptData.segments[1];
    const seg12 = hydrated.episodes[0].scriptData.segments[2];
    const seg13 = hydrated.episodes[0].scriptData.segments[3];

    assert.equal(seg11.khmerText, 'បាទ។');
    assert.equal(seg11.ttsStatus, 'outdated');
    assert.equal(seg11.audioOutdated, true);
    assert.equal(seg11.error, null);
    assert.equal(seg11._failed, undefined);

    assert.equal(seg12.khmerText, 'បាទ!');
    // Genuine manualTextOverridden + translationSource='manual' must remain untouched
    assert.equal(seg13.khmerText, 'ចាស។');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob: restores missing Khmer text only from verified matching audio provenance', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_audio_text_recovery';
  const episodeId = 'ep_2';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', episodeId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  const audioPath = path.join(epAudioDir, 'seg_pinyin_voice.mp3');
  const recoveredText = 'ពួកម៉ាក ខ្ញុំគឺ​ Fang Hao Yu';
  fs.writeFileSync(audioPath, Buffer.alloc(512, 0x7f));
  writeAudioProvenance(audioPath, {
    voiceId: 'km-KH-PisethNeural',
    actualVoiceId: 'km-KH-PisethNeural',
    text: recoveredText,
  });

  const segment = {
    id: 'seg_pinyin',
    startSec: 124.18,
    endSec: 127.18,
    textKh: '',
    khmerText: '',
    textZh: '',
    chineseText: '',
    voiceId: 'km-KH-PisethNeural',
    audioPath,
    audioFile: path.basename(audioPath),
    audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/${path.basename(audioPath)}`,
    ttsStatus: 'outdated',
    audioOutdated: true,
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
    id: seriesId,
    episodes: [{ id: episodeId, episodeNumber: 2, audioOutdated: true, scriptData: { segments: [segment] } }],
  }));

  try {
    const result = await runRepairBrokenSegmentsJob({
      seriesId,
      episodeId,
      config: { repairText: true, repairVoice: false, skipTts: true },
    }, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      translateBatchFn: async () => assert.fail('A verified prior translation should not call the AI translator'),
      generateBatchTtsFn: async () => assert.fail('Matching verified audio should not be regenerated'),
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.fixedCount, 1);
    assert.equal(result.remainingCount, 0);
    assert.deepEqual(result.unresolvedSegments, []);
    assert.equal(fs.existsSync(audioPath), true);

    const persistedSeries = JSON.parse(fs.readFileSync(path.join(seriesDir, 'series.json'), 'utf8'));
    const persistedEpisode = JSON.parse(fs.readFileSync(path.join(seriesDir, 'episodes', episodeId, 'episode-data.json'), 'utf8'));
    const persisted = persistedEpisode.scriptData.segments[0];
    assert.equal(persisted.khmerText, recoveredText.replace(/\u200b/g, ''));
    assert.equal(persisted.ttsStatus, 'ready');
    assert.equal(persisted.audioOutdated, false);
    assert.equal(persisted.audioGenerated, true);
    assert.equal(persistedSeries.episodes[0].audioOutdated, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runRepairBrokenSegmentsJob: reports the segment ID and reason when missing source cannot be recovered', async () => {
  const { tmpRoot, projectsDir } = makeTempProjectsDir();
  const seriesId = 'series_missing_repair_source';
  const episodeId = 'ep_1';
  const seriesDir = path.join(projectsDir, seriesId);
  fs.mkdirSync(seriesDir, { recursive: true });
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
    id: seriesId,
    episodes: [{
      id: episodeId,
      scriptData: {
        segments: [{ id: 'seg_without_source', khmerText: '', chineseText: '', ttsStatus: 'pending' }],
      },
    }],
  }));

  try {
    const result = await runRepairBrokenSegmentsJob({
      seriesId,
      episodeId,
      config: { repairText: true, repairVoice: false, skipTts: true },
    }, { projectsDir, baseUploadsDir: tmpRoot });

    assert.equal(result.status, 'partial');
    assert.equal(result.fixedCount, 0);
    assert.equal(result.remainingCount, 1);
    assert.deepEqual(result.unresolvedSegments, [{
      id: 'seg_without_source',
      reason: 'missing_source_text_and_trusted_audio_provenance',
    }]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
