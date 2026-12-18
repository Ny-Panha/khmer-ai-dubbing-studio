'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  generateModeSpecificScript,
  resetStage6ModelCache,
  callStage6GenerateWithTimeout,
} = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const {
  buildStage6OrderedModels,
  STAGE6_CASCADE_MODELS,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const { GENERATION_MODES } = require('../services/pipeline/pipelineTypes');
const {
  createSmartGenAIClient,
  resetInvalidKeys,
} = require('../services/geminiKeyManager');
const {
  geminiQuotaTracker,
  parseGeminiRateLimitDetails,
} = require('../services/geminiQuotaTracker');
const { createSmartOpenAIClient } = require('../services/openaiClientService');
const { ProductionJobQueue, JOB_STATUS } = require('../services/pipeline/productionJobQueue');

function snapshotQuotaTracker() {
  return {
    persistEnabled: geminiQuotaTracker.persistEnabled,
    settings: { ...geminiQuotaTracker.settings },
    pacificDate: geminiQuotaTracker.pacificDate,
    keys: new Map(
      Array.from(geminiQuotaTracker.keys.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    models: new Map(
      Array.from(geminiQuotaTracker.models.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    aliases: new Map(geminiQuotaTracker.modelQuotaAliases || []),
  };
}

function restoreQuotaTracker(snap) {
  geminiQuotaTracker.persistEnabled = snap.persistEnabled;
  geminiQuotaTracker.settings = snap.settings;
  geminiQuotaTracker.pacificDate = snap.pacificDate;
  geminiQuotaTracker.keys = snap.keys;
  geminiQuotaTracker.models = snap.models;
  geminiQuotaTracker.modelQuotaAliases = snap.aliases;
}

function makeTestCues(count = 4) {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    segmentId: idx + 1,
    sourceCueId: `cue_0_${(idx + 1) * 200}_${idx + 1}`,
    startSec: idx * 2 + 1,
    endSec: idx * 2 + 2.6,
    duration: 1.6,
    originalChineseText: `测试对白第${idx + 1}句内容`,
    speaker: 'តួអង្គ',
    speakerSource: 'ocr_only',
    voiceGender: 'male',
  }));
}

test('1. Fast OCR Stage 6 skips daily-exhausted & recent-503/504 strong models and jumps straight to healthy Flash-Lite with live progress', async () => {
  const snap = snapshotQuotaTracker();
  resetInvalidKeys();
  geminiQuotaTracker.persistEnabled = false;
  geminiQuotaTracker.keys.clear();
  geminiQuotaTracker.models.clear();
  geminiQuotaTracker.modelQuotaAliases.clear();

  const keys = [
    'AIzaSyStage6TestKey_One_111111111',
    'AIzaSyStage6TestKey_Two_222222222',
    'AIzaSyStage6TestKey_Three_3333333',
  ];

  try {
    const now = Date.now();
    // Simulate exact ep_5 failure telemetry:
    // - 5 strong models daily-exhausted across all 3 keys (including shared Google alias messages)
    // - gemini-4-hydrogen recently 503 high demand
    // - gemini-3-flash-preview recently 504 deadline exceeded
    // - gemini-3.5-flash-lite healthy on keys 2 & 3
    for (const k of keys) {
      geminiQuotaTracker.recordRateLimit(
        k,
        {
          status: 429,
          message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-3.6-flash, description: Generate content requests per day limit exceeded on Free Tier.',
        },
        { model: 'gemini-3.5-flash', now }
      );
      geminiQuotaTracker.recordRateLimit(
        k,
        {
          status: 429,
          message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash, description: Generate content requests per day limit exceeded on Free Tier.',
        },
        { model: 'gemini-3.7-flash', now }
      );
      geminiQuotaTracker.recordRateLimit(
        k,
        {
          status: 429,
          message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash, description: Generate content requests per day limit exceeded on Free Tier.',
        },
        { model: 'gemini-flash-latest', now }
      );
    }
    geminiQuotaTracker.recordModelProbeStatus('gemini-4-hydrogen', { statusCode: 503, message: 'High demand', latencyMs: 3800, now });
    geminiQuotaTracker.recordModelProbeStatus('gemini-3-flash-preview', { statusCode: 504, message: 'DEADLINE_EXCEEDED', latencyMs: 42000, now });

    // Verify shared Google alias detection propagated 3.5-flash -> 3.6-flash and 3.7-flash -> 3.8-flash
    assert.equal(geminiQuotaTracker.getModelAvailabilityTier('gemini-3.6-flash', keys, now).tier, 'daily_exhausted');
    assert.equal(geminiQuotaTracker.getModelAvailabilityTier('gemini-3.8-flash', keys, now).tier, 'daily_exhausted');
    assert.equal(geminiQuotaTracker.getModelAvailabilityTier('gemini-3.5-flash-lite', keys, now).tier, 'ready');

    const ordered = buildStage6OrderedModels('gemini-3.5-flash', STAGE6_CASCADE_MODELS, null, null, keys);
    assert.equal(ordered[0], 'gemini-3.5-flash-lite', `Expected healthy flash-lite first when all strong models are exhausted/503/504, got: ${ordered.join(', ')}`);
    assert.equal(ordered.includes('gemini-3.5-flash'), false, 'Daily-exhausted strong model must be omitted when healthy models exist');
    assert.equal(ordered.includes('gemini-3.6-flash'), false, 'Daily-exhausted alias model must be omitted when healthy models exist');
    assert.equal(ordered.includes('gemini-3.8-flash'), false, 'Daily-exhausted alias model must be omitted when healthy models exist');
    assert.equal(ordered.includes('gemini-flash-latest'), false, 'Daily-exhausted flash-latest must be omitted when healthy models exist');

    const attemptedModels = [];
    const progressEvents = [];
    const mockPoolClient = {
      pool: { keys },
      models: {
        generateContent: async ({ model }) => {
          attemptedModels.push(model);
          return {
            text: JSON.stringify({
              summary: 'សង្ខេបខ្លី',
              detectedGenre: 'modern',
              segments: [
                { index: 1, speaker: 'តួប្រុស 1', gender: 'male', khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា។' },
                { index: 2, speaker: 'តួប្រុស 1', gender: 'male', khmerText: 'តើយើងទៅណាឥឡូវ?' },
              ],
            }),
          };
        },
      },
    };

    const startedAt = Date.now();
    const res = await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: makeTestCues(2),
      durationSec: 12,
      aiClient: mockPoolClient,
      modelName: 'gemini-3.5-flash-lite',
      useTranslationCache: false,
      retryDelayMs: 0,
      onProgress: (ev) => progressEvents.push(ev),
    });
    const elapsedMs = Date.now() - startedAt;

    assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite'], 'Must jump straight to healthy flash-lite in 1 request with 0 dead-model calls');
    assert.ok(elapsedMs < 1000, `Expected fast completion, took ${elapsedMs}ms`);
    assert.equal(res.scriptSegments.length, 2);
    assert.equal(res.translationReport.translatedCount, 2);
    assert.ok(progressEvents.length >= 2, 'Stage 6 must emit live progress events during batch execution');
  } finally {
    restoreQuotaTracker(snap);
  }
});

test('2. Quality priority preserved: when a strong Flash model has ready quota, it stays ahead of Flash-Lite', () => {
  const snap = snapshotQuotaTracker();
  geminiQuotaTracker.persistEnabled = false;
  geminiQuotaTracker.keys.clear();
  geminiQuotaTracker.models.clear();
  geminiQuotaTracker.modelQuotaAliases.clear();

  const keys = [
    'AIzaSyStage6StrongKey_1111111111',
    'AIzaSyStage6StrongKey_2222222222',
  ];

  try {
    const now = Date.now();
    for (const k of keys) {
      geminiQuotaTracker.recordRateLimit(
        k,
        { status: 429, message: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded' },
        { model: 'gemini-3.5-flash', now }
      );
    }

    const ordered = buildStage6OrderedModels('gemini-3.5-flash', STAGE6_CASCADE_MODELS, null, null, keys);
    assert.equal(ordered[0], 'gemini-3.6-flash', 'Healthy strong Flash model must stay ahead of Flash-Lite');
    assert.equal(ordered.includes('gemini-3.5-flash'), false, 'Daily-exhausted 3.5-flash must be skipped');
    assert.ok(
      ordered.indexOf('gemini-3.8-flash') < ordered.indexOf('gemini-3.5-flash-lite'),
      'All ready strong Flash models must stay ahead of Flash-Lite'
    );
  } finally {
    restoreQuotaTracker(snap);
  }
});

test('3. GeminiKeyPool skips all-cooldown model at 0ms (0 HTTP calls) and respects AbortSignal without zombie loops', async () => {
  const snap = snapshotQuotaTracker();
  resetInvalidKeys();
  geminiQuotaTracker.persistEnabled = false;
  geminiQuotaTracker.keys.clear();
  geminiQuotaTracker.models.clear();
  geminiQuotaTracker.modelQuotaAliases.clear();

  const keys = [
    'AIzaSyPoolSkipKey_1_11111111111',
    'AIzaSyPoolSkipKey_2_22222222222',
    'AIzaSyPoolSkipKey_3_33333333333',
    'AIzaSyPoolSkipKey_4_44444444444',
  ];

  try {
    const now = Date.now();
    const details = parseGeminiRateLimitDetails(
      'Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-3.6-flash, description: requests per day limit exceeded',
      now
    );
    assert.equal(details.isDaily, true);
    assert.equal(details.reportedModel, 'gemini-3.6-flash');

    for (const k of keys) {
      geminiQuotaTracker.recordRateLimit(
        k,
        {
          status: 429,
          message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-3.6-flash, description: requests per day limit exceeded',
        },
        { model: 'gemini-3.5-flash', now }
      );
    }

    const smartClient = createSmartGenAIClient(keys.join(','));
    let httpCalls = 0;
    for (const k of keys) {
      smartClient.pool.clientCache.set(k, {
        models: {
          generateContent: async () => {
            httpCalls += 1;
            const err = new Error('429 RESOURCE_EXHAUSTED');
            err.status = 429;
            throw err;
          },
        },
      });
    }

    const t0 = Date.now();
    await assert.rejects(
      () => smartClient.models.generateContent({ model: 'gemini-3.5-flash', contents: ['hi'] }),
      (err) => {
        assert.equal(err.status, 429);
        assert.equal(err.skippedByCooldown, true);
        assert.equal(err.allKeysDailyExhausted, true);
        return true;
      }
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(httpCalls, 0, 'Must NOT fire doomed HTTP calls when all keys are already in daily RPD cooldown');
    assert.ok(elapsedMs < 100, `Pre-check skip must complete in <100ms, took ${elapsedMs}ms`);

    // Verify AbortSignal halts rotation immediately during 429 backoff
    const abortCtrl = new AbortController();
    let abortableCalls = 0;
    for (const k of keys) {
      smartClient.pool.clientCache.set(k, {
        models: {
          generateContent: async () => {
            abortableCalls += 1;
            setTimeout(() => abortCtrl.abort(), 15);
            const err = new Error('429 RESOURCE_EXHAUSTED: Please retry in 30s');
            err.status = 429;
            throw err;
          },
        },
      });
    }

    await assert.rejects(
      () => smartClient.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: ['hi'],
        config: { abortSignal: abortCtrl.signal },
      }),
      (err) => err.name === 'AbortError'
    );
    assert.equal(abortableCalls, 1, 'Aborted call must stop immediately instead of continuing zombie key rotation');
  } finally {
    restoreQuotaTracker(snap);
  }
});

test('4. Stage 6 aborts hung model requests on deadline, records 504 telemetry, enforces cumulative batch & recovery budgets, and respects OpenAI abortSignal', async () => {
  const snap = snapshotQuotaTracker();
  geminiQuotaTracker.persistEnabled = false;
  geminiQuotaTracker.keys.clear();
  geminiQuotaTracker.models.clear();
  geminiQuotaTracker.modelQuotaAliases.clear();

  try {
    // 4A. Hung model gets real abortSignal on deadline, records 504 telemetry, and cascades to healthy model
    let hungAbortFired = false;
    const seenModels = [];
    const cascadeClient = {
      models: {
        generateContent: async ({ model, config }) => {
          seenModels.push(model);
          if (model === 'gemini-3.5-flash') {
            return await new Promise((_, reject) => {
              config?.abortSignal?.addEventListener('abort', () => {
                hungAbortFired = true;
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              }, { once: true });
            });
          }
          return {
            text: JSON.stringify({
              summary: 'តេស្ត Timeout Rescue',
              detectedGenre: 'modern',
              segments: [{ index: 1, speaker: 'តួប្រុស 1', gender: 'male', khmerText: 'សួស្តីបងប្រុស!' }],
            }),
          };
        },
      },
    };

    const res = await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: makeTestCues(1),
      durationSec: 5,
      aiClient: cascadeClient,
      modelName: 'gemini-3.5-flash',
      useTranslationCache: false,
      retryDelayMs: 0,
      batchTimeoutMs: 70,
      batchTotalBudgetMs: 500,
    });

    assert.equal(hungAbortFired, true, 'Hung underlying request MUST receive abortSignal when Stage 6 deadline expires');
    assert.deepEqual(seenModels, ['gemini-3.5-flash', 'gemini-3.6-flash']);
    assert.equal(res.scriptSegments[0].khmerTranslatedText, 'សួស្តីបងប្រុស!');
    const probeRec = geminiQuotaTracker.models.get('gemini-3.5-flash');
    assert.equal(probeRec?.lastProbeCode, 504, 'Client-side Stage 6 timeout must record 504 in geminiQuotaTracker');

    // 4B. When ALL models hang silently, cumulative batchTotalBudgetMs stops cascade cleanly (never hangs 3.5 minutes)
    let allHangAttempts = 0;
    const allHungClient = {
      models: {
        generateContent: async ({ config }) => {
          allHangAttempts += 1;
          return await new Promise((_, reject) => {
            config?.abortSignal?.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            }, { once: true });
          });
        },
      },
    };

    const budgetStart = Date.now();
    await assert.rejects(
      () => generateModeSpecificScript({
        mode: GENERATION_MODES.MODE_A_DIALOGUE,
        generationMode: GENERATION_MODES.FAST_OCR,
        reconciledSegments: makeTestCues(2),
        durationSec: 10,
        aiClient: allHungClient,
        modelName: 'gemini-3.5-flash',
        useTranslationCache: false,
        retryDelayMs: 0,
        batchTimeoutMs: 70,
        batchTotalBudgetMs: 170,
      }),
      (err) => {
        assert.equal(err.code, 'TRANSLATION_TIMEOUT');
        assert.equal(err.status, 504);
        return true;
      }
    );
    const budgetElapsed = Date.now() - budgetStart;
    assert.ok(allHangAttempts <= 3, `Cumulative budget must cap hanging cascade attempts (got ${allHangAttempts})`);
    assert.ok(budgetElapsed < 600, `Cumulative budget must finish quickly (took ${budgetElapsed}ms)`);

    // 4C. OpenAI client immediately respects external abortSignal passed by callStage6GenerateWithTimeout
    let openAiCalls = 0;
    const openAiClient = createSmartOpenAIClient('sk-test-key-11111111,sk-test-key-22222222', {
      timeoutMs: 5000,
      fetchImpl: async (_url, { signal }) => {
        openAiCalls += 1;
        return await new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const e = new Error('fetch aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        });
      },
    });
    await assert.rejects(
      () => callStage6GenerateWithTimeout(
        openAiClient,
        { model: 'gpt-4o-mini', contents: ['hello'], config: {} },
        { timeoutMs: 60, modelName: 'gpt-4o-mini' }
      ),
      (err) => err.name === 'TimeoutError' && err.status === 504
    );
    assert.equal(openAiCalls, 1, 'OpenAI client must abort on Stage 6 deadline instead of retrying remaining keys');

    // 4D. Missing-segment recovery retry budget caps hanging rescue calls cleanly and preserves translated lines
    let recoveryCallCount = 0;
    const partialHangClient = {
      models: {
        generateContent: async ({ contents, config }) => {
          const prompt = String(contents?.[0] || '');
          if (prompt.includes('RECOVER MISSING') || prompt.includes('RECOVER SINGLE')) {
            recoveryCallCount += 1;
            return await new Promise((_, reject) => {
              config?.abortSignal?.addEventListener('abort', () => {
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              }, { once: true });
            });
          }
          // Return 3 of 4 segments so 1 triggers recovery retry
          return {
            text: JSON.stringify({
              summary: 'សាកល្បង Recovery Budget',
              detectedGenre: 'modern',
              segments: [
                { index: 1, speaker: 'តួប្រុស 1', gender: 'male', khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា។' },
                { index: 2, speaker: 'តួប្រុស 1', gender: 'male', khmerText: 'តើយើងទៅណាឥឡូវ?' },
                { index: 3, speaker: 'តួប្រុស 1', gender: 'male', khmerText: 'ប្រញាប់ឡើងកុំយឺត!' },
              ],
            }),
          };
        },
      },
    };
    const recStart = Date.now();
    const recRes = await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: makeTestCues(4),
      durationSec: 12,
      aiClient: partialHangClient,
      modelName: 'gemini-3.5-flash',
      useTranslationCache: false,
      retryDelayMs: 0,
      batchTimeoutMs: 60,
      rescueTimeoutMs: 50,
      recoveryBudgetMs: 130,
    });
    const recElapsed = Date.now() - recStart;
    assert.equal(recRes.translationReport.translatedCount, 3, 'Must preserve already-translated lines when recovery budget caps');
    assert.equal(recRes.translationReport.untranslatedCount, 1);
    assert.ok(recoveryCallCount >= 1 && recoveryCallCount <= 4, `Expected bounded recovery attempts, got ${recoveryCallCount}`);
    assert.ok(recElapsed < 700, `Recovery budget must terminate quickly, took ${recElapsed}ms`);
  } finally {
    restoreQuotaTracker(snap);
  }
});

test('5. ProductionJobQueue fails fast on allKeysDailyExhausted and includes concise reason on transient Auto-retry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage6_queue_retry_'));
  const queue = new ProductionJobQueue({ baseUploadsDir: tmpDir, maxConcurrency: 1 });

  try {
    // 5A. Daily-exhausted error must NOT burn Auto-retry 1/3..3/3
    let dailyAttempts = 0;
    queue.registerWorkerHandler(async (job) => {
      if (job.episodeId === 'ep_daily') {
        dailyAttempts += 1;
        const err = new Error('All keys daily exhausted across all cascade models');
        err.status = 429;
        err.allKeysDailyExhausted = true;
        err.nonRetryable = true;
        throw err;
      }
      const err = new Error('Timeout: Stage 6 request exceeded 30s deadline');
      err.status = 504;
      throw err;
    });

    const dailyJob = queue.enqueueJob({
      seriesId: 'series_timeout_test',
      episodeId: 'ep_daily',
      mode: 'fast_ocr',
      videoPath: path.join(tmpDir, 'ep_daily.mp4'),
    });

    await new Promise((resolve) => {
      const check = () => {
        const j = queue.getJob(dailyJob.jobId);
        if (j && (j.status === JOB_STATUS.FAILED || j.status === JOB_STATUS.RECOVERING)) {
          resolve();
        } else {
          setTimeout(check, 15);
        }
      };
      check();
    });

    const finalDaily = queue.getJob(dailyJob.jobId);
    assert.equal(finalDaily.status, JOB_STATUS.FAILED);
    assert.equal(dailyAttempts, 1, 'Daily-exhausted error must fail fast with 0 auto-retries');

    // 5B. Transient 504 timeout schedules Auto-retry 1/3 with concise cause surfaced in stageMessage
    const transientJob = queue.enqueueJob({
      seriesId: 'series_timeout_test',
      episodeId: 'ep_transient',
      mode: 'fast_ocr',
      videoPath: path.join(tmpDir, 'ep_transient.mp4'),
    });

    await new Promise((resolve) => {
      const check = () => {
        const j = queue.getJob(transientJob.jobId);
        if (j && j.status === JOB_STATUS.RECOVERING) {
          resolve();
        } else {
          setTimeout(check, 15);
        }
      };
      check();
    });

    const recovering = queue.getJob(transientJob.jobId);
    assert.equal(recovering.status, JOB_STATUS.RECOVERING);
    assert.match(recovering.stageMessage, /Auto-retry 1\/3/);
    assert.match(recovering.stageMessage, /30s deadline/);
    queue.cancelJob(transientJob.jobId);
  } finally {
    queue.clearMemoryForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. Playback/timeline pacing across closely spaced clips (#11 -> #12 -> #13 -> #14 near 00:58.32 / 00:59.80) stays monotonic with zero stall seeks', async () => {
  const timelineUtilsUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/timelineUtils.js')
  ).href;
  const audioSyncUtilsUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/audioSyncUtils.js')
  ).href;

  const { mapSourceToTimelineTime, resolveForwardPlaybackTransition } = await import(timelineUtilsUrl);
  const { computeSegmentAudioSyncTarget, computeLiveVideoAudioPlan } = await import(audioSyncUtilsUrl);

  const clips = [
    { id: 'clip-11', start: 54.4, end: 56.6, sourceStart: 54.4, sourceEnd: 56.6, isDialogue: true },
    { id: 'clip-12', start: 56.6, end: 57.4, sourceStart: 56.6, sourceEnd: 57.4, isDialogue: true },
    { id: 'clip-13', start: 57.4, end: 58.32, sourceStart: 57.4, sourceEnd: 58.32, isDialogue: true },
    { id: 'clip-14', start: 58.32, end: 59.8, sourceStart: 58.32, sourceEnd: 59.8, isDialogue: true },
  ];

  // Monotonic mapping across tightly spaced boundaries (every 20ms from 54.40 -> 59.80)
  let prevTl = -1;
  for (let ms = 54400; ms <= 59800; ms += 20) {
    const t = ms / 1000;
    const mapped = mapSourceToTimelineTime(t, clips, 0);
    assert.ok(Number.isFinite(mapped), `Mapped timeline time must stay finite at ${t}s`);
    assert.ok(mapped >= prevTl, `Timeline mapping regressed at ${t}s (${mapped} < ${prevTl})`);
    prevTl = mapped;
  }

  // Contiguous boundaries #11 -> #12 -> #13 -> #14 must flow naturally without forced forward seeks
  for (let idx = 0; idx < clips.length - 1; idx++) {
    const boundary = clips[idx].sourceEnd - 0.02;
    const trans = resolveForwardPlaybackTransition(clips, idx, boundary, 59.8);
    assert.equal(trans.nextClipIdx, idx + 1);
    assert.ok(
      trans.targetSrc <= boundary + 0.15,
      `Contiguous boundary #${11 + idx} -> #${12 + idx} must not trigger a seek storm`
    );
  }
  const endTrans = resolveForwardPlaybackTransition(clips, clips.length - 1, 59.78, 59.8);
  assert.equal(endTrans.action, 'end', 'Final clip #14 must terminate cleanly at 00:59.80');

  // Audio sync target & ducking gate stay strictly bounded across #13 -> #14 at 58.32s
  const seg14 = {
    id: 14,
    startSec: 58.32,
    endSec: 59.8,
    audioStartSec: 58.32,
    audioDurationSec: 1.48,
    finalAudioDuration: 1.48,
  };
  const syncAt5832 = computeSegmentAudioSyncTarget({ seg: seg14, now: 58.32, audioDuration: 1.48 });
  assert.equal(syncAt5832.inRange, true);
  assert.equal(syncAt5832.expectedOffset, 0);

  const plan = computeLiveVideoAudioPlan({
    time: 58.32,
    videoClips: clips,
    duckVal: 0.15,
    isSpeaking: true,
    hasSpeakingIntervals: true,
    isDemucsActive: true,
  });
  assert.equal(plan.videoMuted, true);
  assert.equal(plan.bgMuted, false);
});

test('7. Step 1 Stage 6 Fast optimizations: zero thinkingBudget, cached winning Lite model, degradedLite before readyStrong, compact trimmed payload, and zero cascade sleep', async () => {
  const snap = snapshotQuotaTracker();
  resetStage6ModelCache();
  geminiQuotaTracker.persistEnabled = false;
  geminiQuotaTracker.keys.clear();
  geminiQuotaTracker.models.clear();
  geminiQuotaTracker.modelQuotaAliases.clear();

  const keys = [
    'AIzaSyFastOptKey_1_1111111111',
    'AIzaSyFastOptKey_2_2222222222',
  ];

  try {
    // A. In fast_ocr (preferFlashLite=true), degradedLite stays ahead of slow readyStrong
    const now = Date.now();
    geminiQuotaTracker.recordModelProbeStatus('gemini-3.5-flash-lite', { statusCode: 503, message: 'High demand', latencyMs: 3000, now });
    geminiQuotaTracker.recordModelProbeStatus('gemini-3.1-flash-lite', { statusCode: 503, message: 'High demand', latencyMs: 3000, now });
    geminiQuotaTracker.recordModelProbeStatus('gemini-flash-lite-latest', { statusCode: 503, message: 'High demand', latencyMs: 3000, now });
    const fastOrdered = buildStage6OrderedModels('gemini-3.5-flash-lite', STAGE6_CASCADE_MODELS, null, null, keys, { preferFlashLite: true });
    assert.ok(
      fastOrdered.indexOf('gemini-3.1-flash-lite') < fastOrdered.indexOf('gemini-3.5-flash'),
      `Expected degradedLite ahead of readyStrong in fast_ocr, got: ${fastOrdered.join(', ')}`
    );

    // B. Reset model status for clean Stage 6 runtime check:
    // Ep 1 fails on 3.5-flash-lite (503) and succeeds on 3.1-flash-lite with 0ms cascade sleep,
    // passing thinkingBudget: 0 and compact JSON without null/empty fast_ocr bloat.
    // Ep 2 reuses cached 3.1-flash-lite directly in 1 call without wasting time on 3.5-flash-lite.
    geminiQuotaTracker.models.clear();
    const ep1Attempts = [];
    const ep2Attempts = [];
    let capturedPrompt = '';
    let capturedConfig = null;

    const makeMockClient = (logArr) => ({
      pool: { keys },
      models: {
        generateContent: async ({ model, contents, config }) => {
          logArr.push(model);
          if (model === 'gemini-3.5-flash-lite') {
            geminiQuotaTracker.recordModelProbeStatus(model, { statusCode: 503, message: '503 high demand', latencyMs: 200 });
            const err = new Error('503 UNAVAILABLE: high demand');
            err.status = 503;
            throw err;
          }
          capturedPrompt = String(contents?.[0] || '');
          capturedConfig = config;
          return {
            text: JSON.stringify({
              summary: 'សង្ខេប',
              detectedGenre: 'modern',
              segments: [
                { index: 1, speaker: 'តួប្រុស', gender: 'male', khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា តើយើងទៅណាឥឡូវ?' },
              ],
            }),
          };
        },
      },
    });

    const t0 = Date.now();
    await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: makeTestCues(1),
      durationSec: 5,
      aiClient: makeMockClient(ep1Attempts),
      modelName: 'gemini-3.5-flash-lite',
      useTranslationCache: false,
      retryDelayMs: 1500,
    });
    const ep1Ms = Date.now() - t0;

    assert.deepEqual(ep1Attempts, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    assert.ok(ep1Ms < 350, `Fast OCR model cascade must skip backoff sleep on model switch (took ${ep1Ms}ms)`);
    assert.equal(capturedConfig?.thinkingConfig?.thinkingBudget, 0, 'Stage 6 must pass thinkingBudget: 0 for Flash-Lite');

    // Verify compact trimmed JSON payload in fast_ocr
    const payloadMatch = capturedPrompt.match(/INPUT SEGMENTS TO TRANSLATE \(Batch 1\):\n([^\n]+)\n\nReturn JSON ONLY/);
    assert.ok(payloadMatch, 'Prompt must serialize compact single-line JSON array for dialoguePayload');
    const parsedPayload = JSON.parse(payloadMatch[1]);
    assert.equal(parsedPayload.length, 1);
    assert.equal(parsedPayload[0].acousticPitchHz, undefined);
    assert.equal(parsedPayload[0].cueVoicePitchTag, undefined);
    assert.equal(parsedPayload[0].cueVisualFaceTag, undefined);
    assert.equal(parsedPayload[0].speakerVisualHint, undefined);
    assert.equal(parsedPayload[0].surroundingAudioContext, undefined);
    assert.equal(parsedPayload[0].ocrSubtitleText, undefined);
    assert.equal(parsedPayload[0].startTime, undefined);

    // Ep 2 reuses winning 3.1-flash-lite immediately
    await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: makeTestCues(1),
      durationSec: 5,
      aiClient: makeMockClient(ep2Attempts),
      modelName: 'gemini-3.5-flash-lite',
      useTranslationCache: false,
    });
    assert.deepEqual(ep2Attempts, ['gemini-3.1-flash-lite'], 'Subsequent episode must reuse cached winning Lite model immediately');
  } finally {
    resetStage6ModelCache();
    restoreQuotaTracker(snap);
  }
});

test('8. Stage 6 callStage6GenerateWithTimeout retries without thinkingConfig on generic 400 INVALID_ARGUMENT and caches model', async () => {
  resetStage6ModelCache();
  const seenConfigs = [];
  const fakeAiClient = {
    models: {
      generateContent: async ({ config }) => {
        seenConfigs.push({ hasThinkingConfig: Boolean(config?.thinkingConfig), thinkingConfig: config?.thinkingConfig || null });
        if (config?.thinkingConfig) {
          const err = new Error('Request contains an invalid argument.');
          err.status = 400;
          err.error = { code: 400, message: 'Request contains an invalid argument.', status: 'INVALID_ARGUMENT' };
          throw err;
        }
        return { text: '{"ok":true}' };
      },
    },
  };

  try {
    const first = await callStage6GenerateWithTimeout(
      fakeAiClient,
      { model: 'gemini-3.1-flash-lite', contents: ['hi'], config: { temperature: 0.2 } },
      { timeoutMs: 2000, modelName: 'gemini-3.1-flash-lite' }
    );
    assert.equal(first.text, '{"ok":true}');
    assert.equal(seenConfigs.length, 2, 'First call must try with thinkingConfig, catch generic 400, and retry once without it');
    assert.equal(seenConfigs[0].hasThinkingConfig, true);
    assert.equal(seenConfigs[1].hasThinkingConfig, false);

    // Second call for the same cached rejecting model must skip thinkingConfig upfront (1 request only)
    const second = await callStage6GenerateWithTimeout(
      fakeAiClient,
      { model: 'gemini-3.1-flash-lite', contents: ['hi2'], config: { temperature: 0.2 } },
      { timeoutMs: 2000, modelName: 'gemini-3.1-flash-lite' }
    );
    assert.equal(second.text, '{"ok":true}');
    assert.equal(seenConfigs.length, 3, 'Cached rejecting model must not send thinkingConfig on subsequent calls');
    assert.equal(seenConfigs[2].hasThinkingConfig, false);
  } finally {
    resetStage6ModelCache();
  }
});

test('9. Fast OCR caps strong-model fallbacks to <= 2 and caps strong attempt timeout to <= 10000ms', async () => {
  const snap = snapshotQuotaTracker();
  resetStage6ModelCache();
  geminiQuotaTracker.persistEnabled = false;
  geminiQuotaTracker.keys.clear();
  geminiQuotaTracker.models.clear();
  geminiQuotaTracker.modelQuotaAliases.clear();

  const keys = [
    'AIzaSyCapStrongKey_1_11111111',
    'AIzaSyCapStrongKey_2_22222222',
  ];

  try {
    // A. Both poolKeys and non-poolKeys branches cap strong models to <= 2 in preferFlashLite mode
    const orderedWithPool = buildStage6OrderedModels(
      'gemini-3.5-flash-lite',
      STAGE6_CASCADE_MODELS,
      null,
      null,
      keys,
      { preferFlashLite: true }
    );
    const strongWithPool = orderedWithPool.filter((m) => !/flash-lite/i.test(m));
    assert.ok(strongWithPool.length <= 2, `Expected <= 2 strong fallbacks with pool, got ${strongWithPool.length}: ${strongWithPool.join(', ')}`);

    const demoted = new Set(['gemini-3.5-flash-lite', 'gemini-3.5-flash']);
    const orderedNoPool = buildStage6OrderedModels(
      'gemini-3.5-flash-lite',
      STAGE6_CASCADE_MODELS,
      null,
      demoted,
      [],
      { preferFlashLite: true }
    );
    const strongNoPool = orderedNoPool.filter((m) => !/flash-lite/i.test(m));
    assert.ok(strongNoPool.length <= 2, `Expected <= 2 strong fallbacks without pool, got ${strongNoPool.length}: ${strongNoPool.join(', ')}`);
    assert.ok(
      orderedNoPool.indexOf('gemini-3.5-flash-lite') < orderedNoPool.indexOf(strongNoPool[0]),
      `Expected demoted Lite models ahead of strong fallbacks, got: ${orderedNoPool.join(', ')}`
    );

    // B. Runtime fast_ocr cascade tries Lite models first, stops after <= 2 strong models, and caps strong timeoutMs to <= 10000ms
    const attemptedModels = [];
    const seenTimeoutDelays = [];
    const origSetTimeout = global.setTimeout;

    global.setTimeout = function wrappedSetTimeout(fn, delay, ...rest) {
      if (Number.isFinite(delay) && delay >= 1000) {
        seenTimeoutDelays.push({ attemptIndex: attemptedModels.length, delay });
      }
      return origSetTimeout.call(this, fn, delay, ...rest);
    };

    try {
      const mockClient = {
        pool: { keys },
        models: {
          generateContent: async ({ model }) => {
            attemptedModels.push(model);
            if (/flash-lite/i.test(model) || model === 'gemini-3.5-flash') {
              const err = new Error('429 RESOURCE_EXHAUSTED');
              err.status = 429;
              throw err;
            }
            return {
              text: JSON.stringify({
                summary: 'សង្ខេប',
                detectedGenre: 'modern',
                segments: [
                  { index: 1, speaker: 'តួប្រុស', gender: 'male', khmerText: 'សួស្តីអ្នកទាំងអស់គ្នា តើយើងទៅណាឥឡូវ?' },
                ],
              }),
            };
          },
        },
      };

      const res = await generateModeSpecificScript({
        mode: GENERATION_MODES.MODE_A_DIALOGUE,
        generationMode: GENERATION_MODES.FAST_OCR,
        reconciledSegments: makeTestCues(1),
        durationSec: 5,
        aiClient: mockClient,
        modelName: 'gemini-3.5-flash-lite',
        useTranslationCache: false,
        retryDelayMs: 0,
      });

      assert.equal(res.scriptSegments.length, 1);
      const strongAttempted = attemptedModels.filter((m) => !/flash-lite/i.test(m));
      assert.ok(strongAttempted.length <= 2, `Expected at most 2 strong models attempted, got ${strongAttempted.join(', ')}`);
      const strongTimeouts = seenTimeoutDelays
        .map((x) => ({ model: attemptedModels[x.attemptIndex], delay: x.delay }))
        .filter((x) => x.model && !/flash-lite/i.test(x.model));
      assert.ok(strongTimeouts.length > 0, 'Expected recorded setTimeout calls for strong fallback attempt');
      for (const entry of strongTimeouts) {
        assert.ok(entry.delay <= 10000, `Expected fast_ocr strong fallback timeout <= 10000ms for ${entry.model}, got ${entry.delay}ms`);
      }
    } finally {
      global.setTimeout = origSetTimeout;
    }
  } finally {
    resetStage6ModelCache();
    restoreQuotaTracker(snap);
  }
});
