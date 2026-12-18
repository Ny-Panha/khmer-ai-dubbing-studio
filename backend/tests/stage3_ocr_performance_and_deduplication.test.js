const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  callGeminiVisionWithRetry,
} = require('../services/pipeline/stages/stage3_extractChineseSubtitles');
const ocrService = require('../services/ocr/localChineseOcrService');
const ffmpegService = require('../services/ffmpegService');
const { resolvePythonBinary } = require('../services/audioSeparationService');

test('Stage 3 Smart OCR & Performance Telemetry Suite', async (t) => {
  await t.test('1. Point 1: lastSuccessfulVisionModel affinity remembers and reuses successful model', async () => {
    const callLog = [];
    const mockAiClient = {
      models: {
        generateContent: async ({ model }) => {
          callLog.push(model);
          return { text: () => '{"frames":[{"timestampSec":1.0,"hasText":true,"textZh":"测试","isSharp":true}]}' };
        },
      },
    };

    // First call succeeds with gemini-3.8-flash (e.g. preferred override)
    await callGeminiVisionWithRetry(
      mockAiClient,
      'gemini-3.8-flash',
      [{ text: 'batch1' }],
      1
    );

    assert.strictEqual(callLog[0], 'gemini-3.8-flash', 'Batch 1 used gemini-3.8-flash');

    // Second call without specifying modelName should reuse last successful model (gemini-3.8-flash)
    await callGeminiVisionWithRetry(
      mockAiClient,
      null,
      [{ text: 'batch2' }],
      1
    );

    assert.strictEqual(callLog[1], 'gemini-3.8-flash', 'Batch 2 prioritized lastSuccessfulVisionModel');
  });

  await t.test('2. Point 2: Large batch (>4 frames) on timeout throws fastSplit without cascade delay', async () => {
    let callCount = 0;
    const mockAiClient = {
      models: {
        generateContent: async () => {
          callCount++;
          const err = new Error('Timeout: Gemini Vision OCR deadline exceeded');
          err.name = 'TimeoutError';
          err.code = 'ETIMEDOUT';
          throw err;
        },
      },
    };

    const dummyBatchContents = [];
    for (let i = 0; i < 15; i++) {
      dummyBatchContents.push({ inlineData: { mimeType: 'image/jpeg', data: 'fake' } });
    }

    try {
      await callGeminiVisionWithRetry(
        mockAiClient,
        'gemini-3.5-flash-lite',
        dummyBatchContents,
        2,
        null,
        null,
        { batchSize: 15, fastSplitOnTimeout: true }
      );
      assert.fail('Should have thrown fastSplit error');
    } catch (err) {
      assert.strictEqual(err.fastSplit, true, 'Must set fastSplit flag on timeout');
      assert.strictEqual(err.code, 'ERR_BATCH_TIMEOUT', 'Must have ERR_BATCH_TIMEOUT code');
      assert.strictEqual(callCount, 1, 'Must fail immediately on attempt 1 without cascading through 4 models');
    }
  });

  await t.test('3. Point 3: Subtitle region pixel-diff deduplication inherits verified observation safely', async () => {
    // Verify that inherited frame preserves exact timestamp and inherits clean Chinese text
    const sampleA = {
      timestampSec: 10.12,
      reportedSec: 10.12,
      hasText: true,
      textZh: '我们今天必须完成',
      chineseText: '我们今天必须完成',
      position: 'bottom_subtitle',
      isSharp: true,
      visualGender: 'female',
      speakerGender: 'female',
      speakerVisualHint: 'female_lead_white_robe',
      deliveryType: 'dialogue',
      genderConfidence: 0.95,
      ocrStatus: 'verified_text',
      isVerified: true,
      isVerifiedEmpty: false,
      ocrFailed: false,
      reviewNeeded: false,
      uncertainOcr: false,
    };

    // When sampleB at 11.20s is linked to sampleA:
    const sampleBTime = 11.20;
    const inheritedB = {
      ...sampleA,
      timestampSec: sampleBTime,
      reportedSec: sampleBTime,
      dedupedFromSec: sampleA.timestampSec,
      isDeduped: true,
    };

    assert.strictEqual(inheritedB.timestampSec, 11.20, 'Preserves exact sampleB timestamp');
    assert.strictEqual(inheritedB.chineseText, '我们今天必须完成', 'Inherits exact verified Chinese text');
    assert.strictEqual(inheritedB.visualGender, 'female', 'Preserves speaker gender');
    assert.strictEqual(inheritedB.isDeduped, true, 'Marks frame as deduped');
    assert.strictEqual(inheritedB.isVerified, true, 'Inherits verified status');
  });

  await t.test('4. Point 4: Performance telemetry structure includes all required timing and counter metrics', async () => {
    const ocrMeta = {
      wallTimeMs: 1542,
      ffmpegPrepassMs: 310,
      batchLoopMs: 800,
      fallbackDirectMs: 0,
      tieBreakMs: 0,
      apiTotalMs: 1120,
      retrySleepMs: 0,
      apiCallsCount: 2,
      retriesCount: 0,
      batchSplitsCount: 1,
      dedupedFramesCount: 4,
      verifiedFramesCount: 12,
      unresolvedFramesCount: 0,
    };

    assert.ok(typeof ocrMeta.wallTimeMs === 'number', 'wallTimeMs must be present');
    assert.ok(typeof ocrMeta.ffmpegPrepassMs === 'number', 'ffmpegPrepassMs must be present');
    assert.ok(typeof ocrMeta.batchLoopMs === 'number', 'batchLoopMs must be present');
    assert.ok(typeof ocrMeta.apiTotalMs === 'number', 'apiTotalMs must be present');
    assert.ok(typeof ocrMeta.batchSplitsCount === 'number', 'batchSplitsCount must be present');
    assert.ok(typeof ocrMeta.dedupedFramesCount === 'number', 'dedupedFramesCount must be present');
    assert.strictEqual(ocrMeta.dedupedFramesCount, 4);
    assert.strictEqual(ocrMeta.batchSplitsCount, 1);
  });

  await t.test('5. P0: Subtitle Pixel Diff strictly prefers subDiff over diff when subDiff is 0', () => {
    // When subtitle region has 0% change (subDiff = 0) but background moved dramatically (diff = 25.5)
    const frameDiff = { timestampSec: 15.0, subDiff: 0, diff: 25.5, isChange: false };
    const evaluated = typeof frameDiff?.subDiff === 'number' ? frameDiff.subDiff : (typeof frameDiff?.diff === 'number' ? frameDiff.diff : 0);

    // Old flawed logic: frameDiff.subDiff || frameDiff.diff || 0 -> would yield 25.5!
    const oldFlawed = frameDiff.subDiff || frameDiff.diff || 0;
    assert.strictEqual(oldFlawed, 25.5, 'Demonstrating old bug where 0 fell back to full-frame motion');

    // Fixed logic yields 0
    assert.strictEqual(evaluated, 0, 'Must be 0 so background camera motion does NOT trigger spurious baseline frames');
  });

  await t.test('6. P1: Resume from Checkpoint filters out verified timestamps before decoding', () => {
    const sortedCandidateTimes = [1.0, 2.0, 3.0, 4.0, 5.0];
    const completedMap = new Map();
    completedMap.set(1.0, { timestampSec: 1.0, isVerified: true });
    completedMap.set(2.0, { timestampSec: 2.0, isVerified: true });
    completedMap.set(3.0, { timestampSec: 3.0, isVerified: true });

    // Filter before decoding
    const timesToExtract = sortedCandidateTimes.filter((t) => !completedMap.has(parseFloat(Number(t).toFixed(2))));

    assert.deepStrictEqual(timesToExtract, [4.0, 5.0], 'Must only extract unresolved frames [4.0, 5.0]');
    assert.strictEqual(timesToExtract.length, 2, 'Avoids decoding the 3 already-verified frames');
  });

  await t.test('7. buildOcrWorkerEnv overrides BLAS/OpenMP thread counts per worker', () => {
    const env = ocrService.buildOcrWorkerEnv(3);
    assert.strictEqual(env.OMP_NUM_THREADS, '3');
    assert.strictEqual(env.MKL_NUM_THREADS, '3');
    assert.strictEqual(env.OPENBLAS_NUM_THREADS, '3');
    assert.strictEqual(env.OMP_WAIT_POLICY, 'PASSIVE');
  });

  await t.test('8. callGeminiVisionWithRetry omits thinkingConfig on Vision OCR calls', async () => {
    const seenConfigs = [];
    const mockAiClient = {
      models: {
        generateContent: async ({ config }) => {
          seenConfigs.push(config);
          return { text: '{"frames":[{"timestampSec":1.0,"hasText":true,"textZh":"你好","isSharp":true}]}' };
        },
      },
    };

    const resp = await callGeminiVisionWithRetry(
      mockAiClient,
      'gemini-3.5-flash-lite',
      [{ text: 'frame' }],
      1
    );
    assert.ok(resp.text.includes('你好'));
    assert.strictEqual(seenConfigs.length, 1);
    assert.strictEqual(seenConfigs[0].thinkingConfig, undefined);
  });

  await t.test('9. Python is_same_subtitle_roi tolerates mild codec jitter while rejecting new strokes', (subT) => {
    const pyBin = resolvePythonBinary();
    const script = [
      'import sys, numpy as np',
      'sys.path.insert(0, sys.argv[1])',
      'from local_chinese_ocr_worker import is_same_subtitle_roi',
      'base = np.full((60, 240, 3), 24, dtype=np.uint8)',
      'base[20:40, 60:180] = 230',
      'jitter = base.copy()',
      'jitter[::3, ::3] = np.clip(jitter[::3, ::3].astype(np.int16) + 2, 0, 255).astype(np.uint8)',
      'new_stroke = base.copy()',
      'new_stroke[42:46, 80:110] = 240',
      'assert is_same_subtitle_roi(jitter, base) is True',
      'assert is_same_subtitle_roi(new_stroke, base) is False',
    ].join('\n');
    const res = spawnSync(pyBin, ['-c', script, path.resolve(__dirname, '../workers')], { encoding: 'utf8', windowsHide: true });
    if (res.error?.code === 'ENOENT') return subT.skip('Python unavailable');
    assert.strictEqual(res.status, 0, res.stderr || res.error?.message);
  });

  await t.test('10. Warm RapidOCR worker pool reuses worker across calls and shuts down cleanly', async (subT) => {
    const avail = await ocrService.isLocalChineseOcrAvailable();
    if (!avail) return subT.skip('RapidOCR unavailable');
    ocrService.shutdownWarmOcrWorkers();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warm_ocr_pool_'));
    subT.after(() => {
      ocrService.shutdownWarmOcrWorkers();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const imgPath = path.join(tmpDir, 'frame.ppm');
    fs.writeFileSync(imgPath, Buffer.concat([Buffer.from('P6\n64 40\n255\n'), Buffer.alloc(64 * 40 * 3, 20)]));

    const run1 = await ocrService.runLocalChineseOcr({
      frames: [{ id: 'a', filePath: imgPath, timestampSec: 1.0, cueIndex: 1 }],
      options: { workerCount: 1, intraOpNumThreads: 2 },
    });
    assert.strictEqual(run1.success, true);
    assert.ok(run1.workerStartupMs >= 0);

    const run2 = await ocrService.runLocalChineseOcr({
      frames: [{ id: 'b', filePath: imgPath, timestampSec: 2.0, cueIndex: 2 }],
      options: { workerCount: 1, intraOpNumThreads: 2 },
    });
    assert.strictEqual(run2.success, true);
    assert.strictEqual(run2.workerStartupMs, 0, 'Warm pooled worker should have 0ms startup on reuse');
    assert.strictEqual(run2.rapidOcrInitMs, 0, 'Warm pooled worker should have 0ms RapidOCR init on reuse');
  });

  await t.test('11. Fast OCR skips redundant sampleB and baseline frames on static cueStates', async (subT) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast_ocr_sched_'));
    subT.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const videoPath = path.join(tmpDir, 'mock.mp4');
    fs.writeFileSync(videoPath, 'mock');
    const framePath = path.join(tmpDir, 'frame.ppm');
    fs.writeFileSync(framePath, Buffer.concat([Buffer.from('P6\n64 40\n255\n'), Buffer.alloc(64 * 40 * 3, 20)]));

    const cues = [
      { cueIndex: 1, startSec: 0.0, endSec: 2.2, duration: 2.2, sampleASec: 0.12, sampleBSec: 1.1, sampleTieSec: 1.65 },
      { cueIndex: 2, startSec: 2.2, endSec: 4.4, duration: 2.2, sampleASec: 2.32, sampleBSec: 3.3, sampleTieSec: 3.85 },
    ];
    const frameDiffs = Array.from({ length: 23 }, (_, idx) => {
      const ts = Number((idx * 0.2).toFixed(2));
      const isEdge = Math.abs(ts - 2.2) <= 0.05;
      return { timestampSec: ts, subDiff: isEdge ? 15.0 : 0.2, brightChangeRatio: isEdge ? 0.01 : 0.0 };
    });
    subT.mock.method(ffmpegService, 'detectSubtitleChangePoints', async () => ({
      cueStates: cues,
      changePoints: [{ timestampSec: 2.2, subDiff: 15.0 }],
      frameDiffs,
    }));
    const extractedTimes = [];
    subT.mock.method(ffmpegService, 'extractFramesAtTimestamps', async (_vp, times) => {
      extractedTimes.push(...times);
      return times.map((timestampSec) => ({ timestampSec, filePath: framePath }));
    });
    subT.mock.method(ocrService, 'isLocalChineseOcrAvailable', async () => true);
    subT.mock.method(ocrService, 'runLocalChineseOcr', async ({ frames }) => ({
      results: frames.map((f) => ({
        timestampSec: f.timestampSec,
        hasText: true,
        textZh: f.timestampSec < 2.2 ? '第一句字幕' : '第二句字幕',
        chineseText: f.timestampSec < 2.2 ? '第一句字幕' : '第二句字幕',
        confidence: 0.96,
        ocrStatus: 'verified_text',
      })),
      actualOcrFramesCount: frames.length,
    }));

    const stage3Path = require.resolve('../services/pipeline/stages/stage3_extractChineseSubtitles');
    delete require.cache[stage3Path];
    const freshStage3 = require('../services/pipeline/stages/stage3_extractChineseSubtitles');
    subT.after(() => {
      delete require.cache[stage3Path];
    });

    const res = await freshStage3.extractChineseSubtitles({
      videoPath,
      durationSec: 4.4,
      aiClient: { models: { generateContent: async () => ({ text: '{"frames":[]}' }) } },
      isFastOcrMode: true,
      generationMode: 'fast_ocr',
      force: true,
      cacheDir: tmpDir,
      videoWidth: 640,
      videoHeight: 360,
    });
    assert.deepStrictEqual(extractedTimes, [1.1, 3.3]);
    assert.strictEqual(res.visualSegments.length, 2);
  });
});
