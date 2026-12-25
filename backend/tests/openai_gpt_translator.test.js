const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isValidOpenAIKey,
  extractAllOpenAIKeys,
  resolveOpenAIPrimaryModel,
  resolveOpenAICascadeModels,
  resolveTranslationProvider,
  createSmartOpenAIClient,
} = require('../services/openaiClientService');
const { createPipelineWorkerHandler } = require('../services/pipeline/jobWorker');
const { ProductionJobQueue, JOB_STATUS } = require('../services/pipeline/productionJobQueue');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { retranslateBatchDialogues } = require('../services/geminiService');

test('resolveTranslationProvider & key extraction respect env and explicit overrides', () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevPref = process.env.TRANSLATION_PROVIDER;
  try {
    delete process.env.OPENAI_API_KEY;
    delete process.env.TRANSLATION_PROVIDER;
    assert.equal(extractAllOpenAIKeys().length, 0);
    assert.equal(resolveTranslationProvider(), 'gemini');
    assert.equal(resolveTranslationProvider({ requestedProvider: 'openai' }), 'openai');

    process.env.OPENAI_API_KEY = 'sk-test-1,sk-test-2';
    assert.deepEqual(extractAllOpenAIKeys(), ['sk-test-1', 'sk-test-2']);
    assert.equal(resolveTranslationProvider(), 'openai');
    assert.equal(resolveTranslationProvider({ requestedProvider: 'gemini' }), 'gemini');
    assert.equal(resolveOpenAIPrimaryModel('gemini-2.5-flash'), 'gpt-4o-mini');
    assert.equal(resolveOpenAIPrimaryModel('gpt-4o'), 'gpt-4o');
    assert.deepEqual(resolveOpenAICascadeModels('gpt-4o')[0], 'gpt-4o');
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevPref === undefined) delete process.env.TRANSLATION_PROVIDER;
    else process.env.TRANSLATION_PROVIDER = prevPref;
  }
});

test('createSmartOpenAIClient rotates on 429 and exposes Gemini-compatible response', async () => {
  const calls = [];
  const client = createSmartOpenAIClient('sk-rate-limited,sk-healthy', {
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      if (calls.length === 1) {
        return {
          ok: false,
          status: 429,
          text: async () => JSON.stringify({ error: { message: 'rate limit' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
      };
    },
  });

  const resp = await client.models.generateContent({
    model: 'gpt-4o-mini',
    contents: ['Return JSON only:\n{"ok": true}'],
    config: { temperature: 0.2, responseMimeType: 'application/json' },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, 'Bearer sk-rate-limited');
  assert.equal(calls[1].auth, 'Bearer sk-healthy');
  assert.equal(calls[1].body.response_format.type, 'json_object');
  assert.equal(resp.text, '{"ok":true}');
  assert.equal(resp.usageMetadata.totalTokenCount, 16);
});

test('Stage 6 Mode A translates Chinese dialogue through OpenAI GPT client without Gemini override', async () => {
  let seenModel = null;
  const mockOpenAiClient = createSmartOpenAIClient('sk-stage6-test', {
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      seenModel = payload.model;
      assert.equal(payload.response_format?.type, 'json_object');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'ការសាកល្បង',
                detectedGenre: 'modern_romance',
                characters: [{ speakerId: 'spk_male_lead', speaker: 'តួឯកប្រុស', gender: 'male' }],
                segments: [{
                  index: 1,
                  segmentId: 1,
                  sourceCueId: 'cue_1',
                  speakerId: 'spk_male_lead',
                  speaker: 'តួឯកប្រុស',
                  gender: 'male',
                  voiceGender: 'male',
                  khmerText: 'អ្នកឆាប់ទៅមុនចុះ ខ្ញុំនៅទប់ពីក្រោយ!',
                }],
              }),
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
        }),
      };
    },
  });

  const res = await generateModeSpecificScript({
    mode: 'dialogue',
    generationMode: 'fast_ocr',
    aiClient: mockOpenAiClient,
    modelName: 'gpt-4o-mini',
    useTranslationCache: false,
    reconciledSegments: [{
      id: 1,
      segmentId: 1,
      sourceCueId: 'cue_1',
      startSec: 1.0,
      endSec: 2.8,
      originalChineseText: '你先走，我断后！',
      chineseText: '你先走，我断后！',
      voiceGender: 'male',
    }],
  });

  assert.equal(seenModel, 'gpt-4o-mini');
  assert.equal(res.translationReport.translatedCount, 1);
  assert.equal(res.scriptSegments.length, 1);
  assert.equal(res.scriptSegments[0].khmerTranslatedText, 'អ្នកឆាប់ទៅមុនចុះ ខ្ញុំនៅទប់ពីក្រោយ!');
});

test('retranslateBatchDialogues works cleanly with OpenAI JSON array responses', async () => {
  const mockOpenAiClient = createSmartOpenAIClient('sk-batch-test', {
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      // Shared dialoguePrompt requests a JSON object wrapper while parser still accepts JSON array replies cleanly
      assert.deepEqual(payload.response_format, { type: 'json_object' });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify([
                { id: 1, sourceCueId: 'cue_1', khmerText: 'សូមរង់ចាំបន្តិច!' },
              ]),
            },
          }],
          usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        }),
      };
    },
  });

  const out = await retranslateBatchDialogues(
    [{
      id: 1,
      sourceCueId: 'cue_1',
      startSec: 0.5,
      endSec: 2.0,
      originalChineseText: '等一下！',
      chineseText: '等一下！',
    }],
    null,
    { aiClient: mockOpenAiClient, modelName: 'gpt-4o-mini' }
  );

  assert.equal(out.length, 1);
  assert.equal(out[0].khmerTranslatedText, 'សូមរង់ចាំបន្តិច!');
});

test('non-ASCII and placeholder OPENAI_API_KEY values are rejected and fall back to Gemini', () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevPref = process.env.TRANSLATION_PROVIDER;
  try {
    delete process.env.TRANSLATION_PROVIDER;
    const badKeys = [
      'sk-xxxx_key_របស់បង',
      'sk-xxxx-placeholder',
      'your_openai_api_key_here',
      'sk-with space-12345',
      '<PUT_YOUR_KEY>',
      'short',
    ];
    for (const k of badKeys) {
      assert.equal(isValidOpenAIKey(k), false, `Expected invalid key: ${k}`);
    }
    assert.equal(isValidOpenAIKey('sk-test-1'), true);
    assert.equal(isValidOpenAIKey('sk-proj-abc123XYZ_7890'), true);

    process.env.OPENAI_API_KEY = 'sk-xxxx_key_របស់បង';
    assert.deepEqual(extractAllOpenAIKeys(), []);
    assert.equal(resolveTranslationProvider(), 'gemini');
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevPref === undefined) delete process.env.TRANSLATION_PROVIDER;
    else process.env.TRANSLATION_PROVIDER = prevPref;
  }
});

test('jobWorker clears force/forceRegen on auto-retry so Stage 3 OCR cache is reused', async () => {
  const tmpVideo = path.join(os.tmpdir(), `retry_cache_test_${Date.now()}.mp4`);
  fs.writeFileSync(tmpVideo, 'fake-mp4');
  const seenCalls = [];
  try {
    const handler = createPipelineWorkerHandler({ getJobSignal: () => undefined }, {
      extractAllGeminiKeys: () => ['AIzaSyTestKey1234567890'],
      runDubbingPipeline: async (params) => {
        seenCalls.push({ force: params.force, forceRegen: params.forceRegen });
        return { ok: true };
      },
    });

    await handler({
      jobId: 'job_retry_0',
      videoPath: tmpVideo,
      config: { force: true, forceRegen: true },
      retryPolicy: { retryCount: 0, maxRetries: 3 },
    });

    await handler({
      jobId: 'job_retry_1',
      videoPath: tmpVideo,
      config: { force: true, forceRegen: true },
      retryPolicy: { retryCount: 1, maxRetries: 3 },
    });

    assert.equal(seenCalls.length, 2);
    assert.equal(seenCalls[0].force, true);
    assert.equal(seenCalls[0].forceRegen, true);
    assert.equal(seenCalls[1].force, false);
    assert.equal(seenCalls[1].forceRegen, false);
  } finally {
    try { fs.unlinkSync(tmpVideo); } catch (_) {}
  }
});

test('ProductionJobQueue does not auto-retry fatal ByteString header errors', async () => {
  const tmpQueueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue_bytestring_'));
  let invocations = 0;
  const queue = new ProductionJobQueue({
    persistenceDir: tmpQueueDir,
    maxConcurrentJobs: 1,
  });
  try {
    queue.registerWorkerHandler(async () => {
      invocations += 1;
      throw new TypeError('Cannot convert argument to a ByteString because the character at index 19 has a value of 6042 which is greater than 255.');
    });

    const job = queue.enqueueJob({
      seriesId: 'series_test',
      episodeId: 'ep_test',
      videoPath: 'dummy.mp4',
      retryPolicy: { maxRetries: 3, retryCount: 0 },
    });

    await new Promise((resolve) => {
      const done = () => {
        const cur = queue.getJob(job.jobId);
        if (cur && (cur.status === JOB_STATUS.FAILED || cur.status === JOB_STATUS.COMPLETED)) {
          resolve();
        }
      };
      queue.events.on('worker_settled', done);
      done();
    });

    const finalJob = queue.getJob(job.jobId);
    assert.equal(invocations, 1);
    assert.equal(finalJob.status, JOB_STATUS.FAILED);
    assert.equal(finalJob.retryPolicy.retryCount, 0);
  } finally {
    try { fs.rmSync(tmpQueueDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('resolveBatchTranslationMatches prevents off-by-one row shifts via echoed sourceChinese', () => {
  const { resolveBatchTranslationMatches } = require('../services/pipeline/stages/stage6PromptAndConsistency');
  const expected = [
    { index: 62, segmentId: 62, sourceCueId: 'cue_62', sourceChineseToTranslate: '但不被你驾驭' },
    { index: 63, segmentId: 63, sourceCueId: 'cue_63', sourceChineseToTranslate: '这位患者' },
    { index: 64, segmentId: 64, sourceCueId: 'cue_64', sourceChineseToTranslate: '你干什么快躺下' },
    { index: 65, segmentId: 65, sourceCueId: 'cue_65', sourceChineseToTranslate: '我要出院' },
    { index: 66, segmentId: 66, sourceCueId: 'cue_66', sourceChineseToTranslate: '不行你伤还没好呢' },
  ];
  // Simulate AI dropping #62 and shifting indexes -1 (putting #66 Khmer inside index 65)
  const shiftedAiOutput = [
    { index: 62, sourceCueId: 'cue_62', sourceChinese: '这位患者', khmerText: 'អ្នកជំងឺម្នាក់នេះ...' },
    { index: 63, sourceCueId: 'cue_63', sourceChinese: '你干什么快躺下', khmerText: 'ឯងធ្វើស្អីហ៎? ឆាប់ដេកចុះ!' },
    { index: 64, sourceCueId: 'cue_64', sourceChinese: '我要出院', khmerText: 'ខ្ញុំចង់ចេញពីមន្ទីរពេទ្យ។' },
    { index: 65, sourceCueId: 'cue_65', sourceChinese: '不行你伤还没好呢', khmerText: 'អត់ទេ របួសឯងមិនទាន់ជាផង។' },
  ];

  const matched = resolveBatchTranslationMatches(shiftedAiOutput, expected);
  assert.equal(matched[0], null, 'Dropped #62 must stay null for targeted retry instead of receiving #63');
  assert.equal(matched[1]?.khmerText, 'អ្នកជំងឺម្នាក់នេះ...');
  assert.equal(matched[2]?.khmerText, 'ឯងធ្វើស្អីហ៎? ឆាប់ដេកចុះ!');
  assert.equal(matched[3]?.khmerText, 'ខ្ញុំចង់ចេញពីមន្ទីរពេទ្យ។');
  assert.equal(matched[4]?.khmerText, 'អត់ទេ របួសឯងមិនទាន់ជាផង។');
});
