'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('node:url');

const {
  DEFAULT_AUTO_SPLIT_MAX_SEC,
  partitionEpisodesByDuration,
  buildAutoSplitPartFilename,
  formatDurationShort,
} = require('../utils/autoSplitExportUtils');
const {
  resolveDefaultExportConcurrency,
  runAutoSplitPartsSequential,
} = require('../services/autoSplitExportRunner');

test('partitionEpisodesByDuration: splits 147 short episodes (~90s each) cleanly under 1h 55m with zero drops', () => {
  const episodes = Array.from({ length: 147 }, (_, idx) => ({
    id: `ep_${idx + 1}`,
    episodeNumber: idx + 1,
    title: `ភាគទី ${idx + 1}`,
    durationSec: 90,
  }));

  const parts = partitionEpisodesByDuration(episodes);
  assert.equal(DEFAULT_AUTO_SPLIT_MAX_SEC, 6900);
  assert.equal(parts.length, 2);

  // Part 1: 76 * 90s = 6840s <= 6900s (77th would be 6930s > 6900s)
  assert.equal(parts[0].partIndex, 1);
  assert.equal(parts[0].startEp, 1);
  assert.equal(parts[0].endEp, 76);
  assert.equal(parts[0].label, 'Part 1 (EP 1\u201376)');
  assert.equal(parts[0].episodeIds.length, 76);
  assert.equal(parts[0].estimatedDurationSec, 6840);
  assert.ok(parts[0].estimatedDurationSec <= 6900);

  // Part 2: remaining 71 * 90s = 6390s <= 6900s
  assert.equal(parts[1].partIndex, 2);
  assert.equal(parts[1].startEp, 77);
  assert.equal(parts[1].endEp, 147);
  assert.equal(parts[1].label, 'Part 2 (EP 77\u2013147)');
  assert.equal(parts[1].episodeIds.length, 71);
  assert.equal(parts[1].estimatedDurationSec, 6390);
  assert.ok(parts[1].estimatedDurationSec <= 6900);

  // Zero dropped, zero duplicated, exact chronological order preserved
  const flattened = parts.flatMap((p) => p.episodeIds);
  assert.deepEqual(
    flattened,
    episodes.map((e) => e.id)
  );
});

test('partitionEpisodesByDuration: variable-duration 147-episode drama never exceeds maxDurationSec or splits mid-episode', () => {
  const episodes = Array.from({ length: 147 }, (_, idx) => ({
    id: `ep_${idx + 1}`,
    episodeNumber: idx + 1,
    title: `EP ${idx + 1}`,
    durationSec: 80 + ((idx * 17) % 55), // 80s..134s
  }));

  const parts = partitionEpisodesByDuration(episodes, 6900);
  assert.ok(parts.length >= 2);

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    assert.equal(part.partIndex, i + 1);
    assert.ok(part.estimatedDurationSec <= 6900, `${part.label} exceeded 6900s: ${part.estimatedDurationSec}`);
    if (i > 0) {
      assert.equal(part.startEp, parts[i - 1].endEp + 1, 'Parts must be strictly contiguous on episode boundaries');
    }
  }

  const allIds = parts.flatMap((p) => p.episodeIds);
  assert.equal(allIds.length, 147);
  assert.equal(new Set(allIds).size, 147);
});

test('partitionEpisodesByDuration: handles single episode longer than maxDurationSec gracefully as its own 1-episode Part', () => {
  const episodes = [
    { id: 'ep_1', episodeNumber: 1, title: 'EP1', durationSec: 3000 },
    { id: 'ep_2', episodeNumber: 2, title: 'Special Long Movie EP2', durationSec: 8100 },
    { id: 'ep_3', episodeNumber: 3, title: 'EP3', durationSec: 2400 },
    { id: 'ep_4', episodeNumber: 4, title: 'EP4', durationSec: 2100 },
  ];

  const parts = partitionEpisodesByDuration(episodes, 6900);
  assert.equal(parts.length, 3);

  assert.deepEqual(parts[0].episodeIds, ['ep_1']);
  assert.equal(parts[0].label, 'Part 1 (EP 1)');
  assert.equal(parts[0].estimatedDurationSec, 3000);

  assert.deepEqual(parts[1].episodeIds, ['ep_2']);
  assert.equal(parts[1].label, 'Part 2 (EP 2)');
  assert.equal(parts[1].startEp, 2);
  assert.equal(parts[1].endEp, 2);
  assert.equal(parts[1].estimatedDurationSec, 8100);

  assert.deepEqual(parts[2].episodeIds, ['ep_3', 'ep_4']);
  assert.equal(parts[2].label, 'Part 3 (EP 3\u20134)');
  assert.equal(parts[2].estimatedDurationSec, 4500);

  // Also test > maxDurationSec as the very first episode
  const firstOversize = partitionEpisodesByDuration([
    { id: 'ep_a', episodeNumber: 1, durationSec: 9000 },
    { id: 'ep_b', episodeNumber: 2, durationSec: 120 },
  ], 6900);
  assert.equal(firstOversize.length, 2);
  assert.deepEqual(firstOversize[0].episodeIds, ['ep_a']);
  assert.deepEqual(firstOversize[1].episodeIds, ['ep_b']);
});

test('partitionEpisodesByDuration: exact boundary, floating point precision, metadata fallbacks & invalid limits', () => {
  // Exact 6900s fits into 1 Part
  const exact = partitionEpisodesByDuration([
    { id: 'e1', episodeNumber: 1, duration: 3450 },
    { id: 'e2', episodeNumber: 2, metadata: { durationSec: 3450 } },
  ], 6900);
  assert.equal(exact.length, 1);
  assert.equal(exact[0].estimatedDurationSec, 6900);

  // IEEE-754 floating point sum (0.1 + 0.2 = 0.30000000000000004) stays in 1 Part
  const floatBoundary = partitionEpisodesByDuration([
    { id: 'f1', episodeNumber: 1, durationSec: 0.1 },
    { id: 'f2', episodeNumber: 2, video: { durationSec: 0.2 } },
  ], 0.3);
  assert.equal(floatBoundary.length, 1);

  assert.deepEqual(partitionEpisodesByDuration([], 6900), []);
  assert.equal(
    partitionEpisodesByDuration([{ id: 'x1', episodeNumber: 1, durationSec: 100 }], -10).length,
    1
  );
});

test('buildAutoSplitPartFilename & formatDurationShort produce clean Part filenames and labels', () => {
  assert.equal(
    buildAutoSplitPartFilename('Dragon Sword Legend', 1, 1, 72),
    'Dragon_Sword_Legend_Part1_EP1-72.mp4'
  );
  assert.equal(
    buildAutoSplitPartFilename('Dragon: Sword / Legend?', 2, 73, 147),
    'Dragon_Sword_Legend_Part2_EP73-147.mp4'
  );
  assert.equal(
    buildAutoSplitPartFilename('MySeries', 3, 5, 5),
    'MySeries_Part3_EP5.mp4'
  );
  assert.equal(formatDurationShort(6780), '1h 53m');
  assert.equal(formatDurationShort(3600), '1h 00m');
  assert.equal(formatDurationShort(1800), '30m');
  assert.equal(formatDurationShort(90), '1m 30s');
});

test('frontend autoSplitExportUtils mirrors backend 1:1 and deduplicates auto-downloads by jobId', async () => {
  const frontendUtilUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/autoSplitExportUtils.js')
  ).href;
  const fe = await import(frontendUtilUrl);

  const episodes = Array.from({ length: 147 }, (_, i) => ({
    id: `ep_${i + 1}`,
    episodeNumber: i + 1,
    durationSec: 90,
  }));

  assert.deepEqual(
    fe.partitionEpisodesByDuration(episodes, 6900),
    partitionEpisodesByDuration(episodes, 6900)
  );

  // Deduplicated auto-download simulation as Parts finish sequentially
  const downloadedIds = new Set();
  const jobTick1 = {
    jobId: 'batch_999',
    mode: 'auto_split',
    parts: [
      {
        jobId: 'batch_999_part_1',
        partIndex: 1,
        status: 'completed',
        result: { downloadUrl: '/api/download-export?file=p1.mp4', outputFilename: 'Drama_Part1_EP1-76.mp4' },
      },
      {
        jobId: 'batch_999_part_2',
        partIndex: 2,
        status: 'running',
        result: null,
      },
    ],
  };

  const firstDownloads = fe.collectCompletedAutoDownloadParts(jobTick1, downloadedIds);
  assert.equal(firstDownloads.length, 1);
  assert.equal(firstDownloads[0].jobId, 'batch_999_part_1');
  assert.equal(firstDownloads[0].outputFilename, 'Drama_Part1_EP1-76.mp4');
  firstDownloads.forEach((d) => downloadedIds.add(d.jobId));

  // Polling again while Part 2 is still running must NOT re-download Part 1
  const secondPoll = fe.collectCompletedAutoDownloadParts(jobTick1, downloadedIds);
  assert.equal(secondPoll.length, 0);

  // When Part 2 finishes, ONLY Part 2 is returned
  const jobTick2 = {
    ...jobTick1,
    parts: [
      jobTick1.parts[0],
      {
        jobId: 'batch_999_part_2',
        partIndex: 2,
        status: 'completed',
        result: { downloadUrl: '/api/download-export?file=p2.mp4', outputFilename: 'Drama_Part2_EP77-147.mp4' },
      },
    ],
  };
  const thirdDownloads = fe.collectCompletedAutoDownloadParts(jobTick2, downloadedIds);
  assert.equal(thirdDownloads.length, 1);
  assert.equal(thirdDownloads[0].jobId, 'batch_999_part_2');
  assert.equal(thirdDownloads[0].outputFilename, 'Drama_Part2_EP77-147.mp4');
});

test('runAutoSplitPartsSequential: strictly renders 1 Part at a time and updates Part statuses & filenames', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_autosplit_runner_'));
  const exportsDir = path.join(tmpDir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });

  try {
    const plan = {
      eligible: [
        { episodeId: 'ep_1', episodeNumber: 1, title: 'EP1', durationSec: 100, inputVideoPath: path.join(tmpDir, '1.mp4') },
        { episodeId: 'ep_2', episodeNumber: 2, title: 'EP2', durationSec: 100, inputVideoPath: path.join(tmpDir, '2.mp4') },
        { episodeId: 'ep_3', episodeNumber: 3, title: 'EP3', durationSec: 100, inputVideoPath: path.join(tmpDir, '3.mp4') },
        { episodeId: 'ep_4', episodeNumber: 4, title: 'EP4', durationSec: 100, inputVideoPath: path.join(tmpDir, '4.mp4') },
      ],
      skipped: [],
    };

    const job = {
      jobId: 'batch_seq_test',
      seriesId: 'dragon_saga',
      mode: 'auto_split',
      status: 'running',
      progress: 1,
      stage: '',
      parts: [],
      outputs: [],
      skippedEpisodes: [],
    };

    const events = [];
    const seenStages = [];
    let maxConcurrentParts = 0;

    const controller = new AbortController();
    const pendingTempPaths = new Set();

    const result = await runAutoSplitPartsSequential({
      job,
      plan,
      seriesTitle: 'Dragon Saga',
      cleanSeries: 'dragon_saga',
      exportsDir,
      maxDurationSec: 210, // Packs EP1-2 (200s) into Part 1, EP3-4 (200s) into Part 2
      batchForcedAspectRatio: '9:16',
      mergeTargetDimensions: { width: 1080, height: 1920 },
      verticalStyle: 'pad',
      applyAdToMerged: false,
      rawVideoAd: null,
      targetDownloadsDir: null,
      explicitDownloadsCopy: false,
      renderEpisodeSlot: async (slotIdx, hooks) => {
        const runningPartsNow = job.parts.filter((p) => p.status === 'running').length;
        maxConcurrentParts = Math.max(maxConcurrentParts, runningPartsNow);
        const ep = plan.eligible[slotIdx];
        events.push(`render:ep_${ep.episodeNumber}`);
        hooks?.onSlotProgress?.(50, ep, false);
        seenStages.push(job.stage);
        hooks?.onSlotProgress?.(100, ep, false);
        const outPath = path.join(tmpDir, `rendered_${ep.episodeNumber}.mp4`);
        fs.writeFileSync(outPath, `fake-ep-${ep.episodeNumber}`);
        return outPath;
      },
      mergeVideosConcatFn: async ({ inputVideoPaths, outputVideoPath, onProgress }) => {
        const runningPartsNow = job.parts.filter((p) => p.status === 'running').length;
        maxConcurrentParts = Math.max(maxConcurrentParts, runningPartsNow);
        events.push(`merge:${inputVideoPaths.length}`);
        onProgress?.({ percent: 60 });
        seenStages.push(job.stage);
        fs.writeFileSync(outputVideoPath, `merged-${inputVideoPaths.length}`);
        return { success: true, mergedCount: inputVideoPaths.length, fastCopy: true, renderTimeSeconds: 0.2 };
      },
      getMediaDurationFn: async () => 100,
      signal: controller.signal,
      pendingTempPaths,
    });

    assert.equal(result.totalParts, 2);
    assert.equal(result.totalEpisodes, 4);
    assert.equal(maxConcurrentParts, 1, 'Strictly 1 Part must render at a time');
    assert.deepEqual(events, [
      'render:ep_1',
      'render:ep_2',
      'merge:2',
      'render:ep_3',
      'render:ep_4',
      'merge:2',
    ]);

    assert.equal(job.parts.length, 2);
    assert.equal(job.parts[0].status, 'completed');
    assert.equal(job.parts[0].result.outputFilename, 'Dragon_Saga_Part1_EP1-2.mp4');
    assert.ok(fs.existsSync(path.join(exportsDir, 'Dragon_Saga_Part1_EP1-2.mp4')));

    assert.equal(job.parts[1].status, 'completed');
    assert.equal(job.parts[1].result.outputFilename, 'Dragon_Saga_Part2_EP3-4.mp4');
    assert.ok(fs.existsSync(path.join(exportsDir, 'Dragon_Saga_Part2_EP3-4.mp4')));

    assert.ok(seenStages.some((s) => s.includes('កំពុង Render Part 1/2 (EP 1\u20132)')));
    assert.ok(seenStages.some((s) => s.includes('កំពុង Render Part 2/2 (EP 3\u20134)')));
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_cleanupErr) {
      // Ignore temp cleanup error
    }
  }
});

test('runAutoSplitPartsSequential: cancellation during Part 2 keeps completed Part 1 intact', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_autosplit_cancel_'));
  const exportsDir = path.join(tmpDir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });

  try {
    const plan = {
      eligible: [
        { episodeId: 'ep_1', episodeNumber: 1, title: 'EP1', durationSec: 120, inputVideoPath: path.join(tmpDir, '1.mp4') },
        { episodeId: 'ep_2', episodeNumber: 2, title: 'EP2', durationSec: 120, inputVideoPath: path.join(tmpDir, '2.mp4') },
      ],
      skipped: [],
    };
    const job = {
      jobId: 'batch_cancel_test',
      seriesId: 'cancel_drama',
      mode: 'auto_split',
      status: 'running',
      progress: 1,
      stage: '',
      parts: [],
      outputs: [],
      skippedEpisodes: [],
    };

    const controller = new AbortController();
    const pendingTempPaths = new Set();

    await assert.rejects(
      () =>
        runAutoSplitPartsSequential({
          job,
          plan,
          seriesTitle: 'Cancel Drama',
          cleanSeries: 'cancel_drama',
          exportsDir,
          maxDurationSec: 120,
          batchForcedAspectRatio: '16:9',
          mergeTargetDimensions: { width: 1920, height: 1080 },
          verticalStyle: 'pad',
          applyAdToMerged: false,
          rawVideoAd: null,
          targetDownloadsDir: null,
          explicitDownloadsCopy: false,
          renderEpisodeSlot: async (slotIdx) => {
            if (slotIdx === 1) {
              controller.abort();
              const abortErr = new Error('Cancelled');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            const outPath = path.join(tmpDir, `r_${slotIdx}.mp4`);
            fs.writeFileSync(outPath, 'ok');
            return outPath;
          },
          mergeVideosConcatFn: async ({ outputVideoPath }) => {
            fs.writeFileSync(outputVideoPath, 'part1-video');
            return { success: true, mergedCount: 1, fastCopy: true, renderTimeSeconds: 0.1 };
          },
          getMediaDurationFn: async () => 120,
          signal: controller.signal,
          pendingTempPaths,
        }),
      (err) => err?.name === 'AbortError'
    );

    assert.equal(job.parts[0].status, 'completed', 'Completed Part 1 must stay completed on cancel');
    assert.ok(fs.existsSync(path.join(exportsDir, 'Cancel_Drama_Part1_EP1.mp4')));
    assert.equal(job.parts[1].status, 'cancelled');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_cleanupErr) {
      // Ignore temp cleanup error
    }
  }
});

test('runAutoSplitPartsSequential: renders episodes in parallel within each Part while preserving strict chronological merge order and 1-Part-at-a-time', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_autosplit_parallel_'));
  const exportsDir = path.join(tmpDir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });

  try {
    assert.equal(resolveDefaultExportConcurrency(3), 3);
    assert.equal(resolveDefaultExportConcurrency(99), 4);

    const plan = {
      eligible: Array.from({ length: 6 }, (_, idx) => ({
        episodeId: `ep_${idx + 1}`,
        episodeNumber: idx + 1,
        title: `EP${idx + 1}`,
        durationSec: 100,
        inputVideoPath: path.join(tmpDir, `${idx + 1}.mp4`),
      })),
      skipped: [],
    };

    const job = {
      jobId: 'batch_par_test',
      seriesId: 'par_drama',
      mode: 'auto_split',
      status: 'running',
      progress: 1,
      stage: '',
      parts: [],
      outputs: [],
      skippedEpisodes: [],
    };

    let activeEpisodes = 0;
    let peakActiveEpisodes = 0;
    let maxConcurrentParts = 0;
    const mergedOrderByPart = [];

    const controller = new AbortController();
    const pendingTempPaths = new Set();

    await runAutoSplitPartsSequential({
      job,
      plan,
      seriesTitle: 'Par Drama',
      cleanSeries: 'par_drama',
      exportsDir,
      maxDurationSec: 300, // Part 1 = EP1-3, Part 2 = EP4-6
      batchForcedAspectRatio: '16:9',
      mergeTargetDimensions: { width: 1920, height: 1080 },
      verticalStyle: 'pad',
      applyAdToMerged: false,
      rawVideoAd: null,
      targetDownloadsDir: null,
      explicitDownloadsCopy: false,
      episodeConcurrency: 3,
      renderEpisodeSlot: async (slotIdx, hooks) => {
        const ep = plan.eligible[slotIdx];
        const runningPartsNow = job.parts.filter((p) => p.status === 'running').length;
        maxConcurrentParts = Math.max(maxConcurrentParts, runningPartsNow);
        activeEpisodes += 1;
        peakActiveEpisodes = Math.max(peakActiveEpisodes, activeEpisodes);
        // Deliberately make earlier episodes finish slower than later ones to verify output order
        const delayMs = (3 - (slotIdx % 3)) * 20;
        await new Promise((r) => setTimeout(r, delayMs));
        hooks?.onSlotProgress?.(100, ep, false);
        activeEpisodes -= 1;
        const outPath = path.join(tmpDir, `rendered_ep_${ep.episodeNumber}.mp4`);
        fs.writeFileSync(outPath, `ep-${ep.episodeNumber}`);
        return outPath;
      },
      mergeVideosConcatFn: async ({ inputVideoPaths, outputVideoPath }) => {
        mergedOrderByPart.push(inputVideoPaths.map((p) => path.basename(p)));
        fs.writeFileSync(outputVideoPath, 'merged');
        return { success: true, mergedCount: inputVideoPaths.length, fastCopy: true, renderTimeSeconds: 0.1 };
      },
      getMediaDurationFn: async () => 100,
      signal: controller.signal,
      pendingTempPaths,
    });

    assert.equal(maxConcurrentParts, 1, 'Strictly 1 Part must run at a time');
    assert.equal(peakActiveEpisodes, 3, 'Should run 3 episodes concurrently inside each Part');
    assert.deepEqual(mergedOrderByPart, [
      ['rendered_ep_1.mp4', 'rendered_ep_2.mp4', 'rendered_ep_3.mp4'],
      ['rendered_ep_4.mp4', 'rendered_ep_5.mp4', 'rendered_ep_6.mp4'],
    ]);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_cleanupErr) {
      // Ignore temp cleanup error
    }
  }
});

test('runAutoSplitPartsSequential: rejects zero-byte merged output and preserves temp cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_autosplit_zerobyte_'));
  const exportsDir = path.join(tmpDir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });

  try {
    const plan = {
      eligible: [
        { episodeId: 'ep_1', episodeNumber: 1, title: 'EP1', durationSec: 90, inputVideoPath: path.join(tmpDir, '1.mp4') },
      ],
      skipped: [],
    };
    const job = {
      jobId: 'batch_zerobyte_test',
      seriesId: 'zerobyte_drama',
      mode: 'auto_split',
      status: 'running',
      progress: 1,
      stage: '',
      parts: [],
      outputs: [],
      skippedEpisodes: [],
    };

    const controller = new AbortController();
    const pendingTempPaths = new Set();

    await assert.rejects(
      () =>
        runAutoSplitPartsSequential({
          job,
          plan,
          seriesTitle: 'ZeroByte Drama',
          cleanSeries: 'zerobyte_drama',
          exportsDir,
          maxDurationSec: 120,
          batchForcedAspectRatio: '16:9',
          mergeTargetDimensions: { width: 1920, height: 1080 },
          verticalStyle: 'pad',
          applyAdToMerged: false,
          rawVideoAd: null,
          targetDownloadsDir: null,
          explicitDownloadsCopy: false,
          renderEpisodeSlot: async () => {
            const outPath = path.join(tmpDir, 'rendered_ep_1.mp4');
            fs.writeFileSync(outPath, 'non-empty-ep-1');
            return outPath;
          },
          mergeVideosConcatFn: async ({ outputVideoPath }) => {
            // Simulate silent ffmpeg failure leaving a 0-byte temp file
            fs.writeFileSync(outputVideoPath, Buffer.alloc(0));
            return { success: true, mergedCount: 1, fastCopy: true, renderTimeSeconds: 0.1 };
          },
          getMediaDurationFn: async () => 90,
          signal: controller.signal,
          pendingTempPaths,
        }),
      /empty \(0 bytes\)/i
    );

    assert.equal(job.parts[0].status, 'failed');
    assert.equal(pendingTempPaths.size, 0, 'tempMergePath must be cleaned from pendingTempPaths');
    assert.equal(fs.existsSync(path.join(exportsDir, 'ZeroByte_Drama_Part1_EP1.mp4')), false, 'must not promote 0-byte temp output');
    assert.equal(fs.existsSync(path.join(exportsDir, '.tmp_batch_zerobyte_test_part1.mp4')), false, 'must remove 0-byte temp file');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_cleanupErr) {
      // Ignore temp cleanup error
    }
  }
});
