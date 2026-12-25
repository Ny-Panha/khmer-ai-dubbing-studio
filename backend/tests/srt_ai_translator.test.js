'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  parseRawSrtCues,
  selectBestSourceSrt,
  detectSourceLanguage,
  sanitizeKhmerCueForTts,
  verifyTranslatedCues,
  buildKhmerSrtText,
} = require('../services/srtTranslator/srtQualityVerifier');
const {
  getDubbingSystemInstruction,
  buildStoryProfilePrompt,
  buildChunkTranslatePrompt,
  buildRepairCuesPrompt,
  getSkillFilesStatus,
} = require('../services/srtTranslator/srtSkillPromptBuilder');
const {
  startSrtTranslationJob,
  resumeSrtTranslationJob,
  getSrtTranslationJob,
} = require('../services/srtTranslator/srtTranslatorEngine');
const {
  parseStrictJsonResponse,
  callAiJsonWithCascade,
  resetAiCallerState,
  getAiCallerStateSnapshot,
} = require('../services/srtTranslator/srtTranslatorAiCaller');
const { GeminiQuotaTracker } = require('../services/geminiQuotaTracker');
const { geminiQuotaTracker } = require('../services/geminiQuotaTracker');
const {
  DUBBING_CASCADE_MODELS,
  TRANSLATION_CASCADE_MODELS,
  VISION_CASCADE_MODELS,
  STEP1_TRANSLATION_CASCADE_MODELS,
  orderStep1TranslationModels,
  isFlashLiteModel,
} = require('../services/geminiModelCatalog');
const {
  STEP1_TRANSLATION_TASK,
  resolveGeminiModelsForTask,
} = require('../services/srtTranslator/srtTranslatorAiCaller');
const { retranslateBatchDialogues } = require('../services/geminiService');

const SAMPLE_ZH_SRT = [
  '1',
  '00:00:00,000 --> 00:00:02,000',
  '杜英蓉你睁一只眼干什么',
  '',
  '2',
  '00:00:02,100 --> 00:00:04,000',
  '挑衅我呢',
  '',
  '3',
  '00:00:04,100 --> 00:00:06,200',
  '把另一只眼也给老子睁开',
  '',
  '4',
  '00:00:06,500 --> 00:00:08,500',
  '夫人她挑衅我',
].join('\n');

test('selectBestSourceSrt picks cleanest source between zh-Hans and zh-Hant', () => {
  const dirtyHant = [
    '1',
    '00:00:00,000 --> 00:00:02,000',
    '',
    '',
    '2',
    '00:00:02,100 --> 00:00:04,000',
    '挑釁我呢',
  ].join('\n');

  const res = selectBestSourceSrt(SAMPLE_ZH_SRT, dirtyHant);
  assert.equal(res.selected, 'primary');
  assert.equal(res.base.totalCues, 4);
  assert.equal(res.base.emptyCount, 0);
  assert.equal(res.secondary.emptyCount, 1);
});

test('sanitizeKhmerCueForTts cleans Pinyin diacritics, Edge TTS rank A, symbols, leading punct, and script spacing', () => {
  assert.equal(
    sanitizeKhmerCueForTts('... - "Lín Fēngមកហើយ **កម្រិត A**!"'),
    'Lin Feng មកហើយ កម្រិត អា!'
  );
  assert.equal(
    sanitizeKhmerCueForTts('ឯងទៅ...មិនទៅឬ?'),
    'ឯងទៅ មិនទៅ ទេ?'
  );
});

test('quality-gate failure writes output SRT with completed_with_warnings and canResume=true', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt_quality_gate_'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'output');
  const mockClient = {
    models: {
      async generateContent({ contents }) {
        const text = String(contents || '');
        if (text.includes('castVoiceSheet')) {
          return { text: JSON.stringify({ storySlugEn: 'QualityGate', summaryKm: 'test', castVoiceSheet: [], lockedGlossary: [], asrHomophones: [] }) };
        }
        return { text: JSON.stringify({ translations: {
          '1': 'bad english', '2': 'bad english', '3': 'bad english', '4': 'bad english',
        } }) };
      },
    },
  };

  try {
    const { job, donePromise } = startSrtTranslationJob({
      primarySrtContent: SAMPLE_ZH_SRT,
      primaryFileName: 'quality-gate.zh.srt',
      provider: 'auto',
    }, { jobsDir, outputDir, mockClient });
    await donePromise;
    const finalJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(finalJob.status, 'completed_with_warnings');
    assert.equal(finalJob.stageCode, 'completed_with_warnings');
    assert.equal(finalJob.progress, 100);
    assert.equal(finalJob.verificationReport.passed, false);
    assert.equal(finalJob.qualityGateFailed, true);
    assert.equal(finalJob.canResume, true);
    assert.deepEqual(finalJob.remainingErrorCues, [1, 2, 3, 4]);
    assert.deepEqual(finalJob.verificationReport.failedCueIndices, [1, 2, 3, 4]);
    assert.equal(fs.existsSync(path.join(outputDir, finalJob.outputFileName)), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('verifyTranslatedCues catches Hanzi leak, disallowed English, and repeated junk while passing clean spoken Khmer', () => {
  const { cues } = parseRawSrtCues(SAMPLE_ZH_SRT);
  const badRes = verifyTranslatedCues(cues, {
    1: 'Du Yingrong 睁眼 ធ្វើស្អី?',
    2: 'provoking ខ្ញុំអ្ហេ?',
    3: 'បើកភ្នែកម្ខាងទៀតឱ្យអញភ្លាម!',
    4: '',
  });
  assert.equal(badRes.passed, false);
  assert.ok(badRes.errors.some((e) => e.code === 'HANZI_LEAK'));
  assert.ok(badRes.errors.some((e) => e.code === 'DISALLOWED_LATIN'));
  assert.ok(badRes.errors.some((e) => e.code === 'EMPTY_CUE'));

  const goodRes = verifyTranslatedCues(cues, {
    1: 'Du Yingrong ឯងបើកភ្នែកតែម្ខាងធ្វើស្អី?',
    2: 'ឌឺអញមែនអ្ហេ?!',
    3: 'បើកភ្នែកម្ខាងទៀតឱ្យអញភ្លាម!',
    4: 'លោកជំទាវ មើលនាងឌឺអញចុះ!',
  });
  assert.equal(goodRes.passed, true);
  assert.equal(goodRes.errorCount, 0);
  assert.equal(goodRes.warningCount, 0);
});

test('prompt builder loads srt-khmer skill status and constructs Stage 1, 2, 3 prompts cleanly', () => {
  const skillStatus = getSkillFilesStatus();
  assert.equal(skillStatus.skillLoaded, true);
  assert.equal(skillStatus.agentLoaded, true);

  const { cues } = parseRawSrtCues(SAMPLE_ZH_SRT);
  const p1 = buildStoryProfilePrompt({ fileName: 'demo.srt', cues });
  assert.match(p1, /castVoiceSheet/);
  assert.match(p1, /asrHomophones/);

  const profile = {
    storySlugEn: 'GeneralsManor',
    storyTitleKm: 'គ្រួសារមេទ័ពកំប្លែង',
    primaryGenre: 'historical_comedy',
    castVoiceSheet: [{ zhName: '杜英蓉', pinyinName: 'Du Yingrong', gender: 'female' }],
    lockedGlossary: [{ zh: '夫人', km: 'លោកជំទាវ' }],
    asrHomophones: [],
  };
  const p2 = buildChunkTranslatePrompt({
    storyProfile: profile,
    items: cues.map((c) => ({ index: c.index, durationSec: c.durationSec, zh: c.text })),
  });
  assert.match(p2, /Du Yingrong/);
  assert.match(p2, /translations/);

  const p3 = buildRepairCuesPrompt({
    storyProfile: profile,
    repairItems: [{ index: 1, zh: cues[0].text, oldKm: 'bad 睁眼', reasons: ['HANZI_LEAK'] }],
  });
  assert.match(p3, /HANZI_LEAK/);

  assert.deepEqual(parseStrictJsonResponse('```json\n{"translations":{"1":"សួស្តី"}}\n```'), {
    translations: { '1': 'សួស្តី' },
  });
});

test('startSrtTranslationJob runs full 3-stage pipeline with sub-split recovery, auto-repair, UTF-8 LF output & checkpoint resume', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-translator-test-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    let callNum = 0;
    const mockClient = {
      models: {
        async generateContent({ contents }) {
          callNum++;
          const text = String(contents || '');
          // Stage 1: Story Analysis
          if (text.includes('castVoiceSheet')) {
            return {
              text: JSON.stringify({
                storySlugEn: 'GeneralComedyTest',
                storyTitleKm: 'គ្រួសារមេទ័ពកំប្លែង',
                primaryGenre: 'historical_comedy',
                secondaryGenre: 'transmigration',
                summaryKm: 'រឿងកំប្លែងឆ្លងភពក្នុងគ្រួសារមេទ័ព។',
                actingStyleNotes: 'លេងសើច ឌឺដងគ្នា',
                castVoiceSheet: [{ zhName: '杜英蓉', pinyinName: 'Du Yingrong', gender: 'female', role: 'Protagonist' }],
                lockedGlossary: [{ zh: '夫人', km: 'លោកជំទាវ' }],
                asrHomophones: [],
              }),
            };
          }
          // Stage 3: Auto-repair for cue #2 Hanzi leak
          if (text.includes('REPAIR THE FOLLOWING')) {
            return {
              text: JSON.stringify({
                translations: {
                  '2': 'ឌឺអញមែនអ្ហេ?!',
                },
              }),
            };
          }
          // Stage 2: First chunk call deliberately drops cue #4 (triggers sub-split) and puts Hanzi in cue #2 (triggers auto-repair!)
          if (callNum === 2) {
            return {
              text: JSON.stringify({
                translations: {
                  '1': 'Du Yingrong ឯងបើកភ្នែកតែម្ខាងធ្វើស្អី?',
                  '2': '挑衅 អញមែនអ្ហេ?!',
                  '3': 'បើកភ្នែកម្ខាងទៀតឱ្យអញភ្លាម!',
                },
              }),
            };
          }
          // Sub-split fill for missing cue #4
          return {
            text: JSON.stringify({
              translations: {
                '4': 'លោកជំទាវ មើលនាងឌឺអញចុះ!',
              },
            }),
          };
        },
      },
    };

    const { job, donePromise } = startSrtTranslationJob(
      {
        primarySrtContent: SAMPLE_ZH_SRT,
        primaryFileName: 'raw_drama.zh-Hans.srt',
        provider: 'auto',
      },
      { jobsDir, outputDir, mockClient }
    );

    await donePromise;
    const finalJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.outputFileName, 'GeneralComedyTest.km.srt');
    assert.equal(finalJob.verificationReport.passed, true);
    assert.equal(finalJob.verificationReport.errorCount, 0);
    assert.equal(finalJob.verificationReport.cleanCues, 4);

    const outPath = path.join(outputDir, finalJob.outputFileName);
    assert.ok(fs.existsSync(outPath));
    const outBuf = fs.readFileSync(outPath);
    // Strict UTF-8 without BOM + LF line endings
    assert.equal(outBuf[0] === 0xef && outBuf[1] === 0xbb && outBuf[2] === 0xbf, false);
    const outStr = outBuf.toString('utf8');
    assert.equal(outStr.includes('\r\n'), false);
    assert.match(outStr, /Du Yingrong ឯងបើកភ្នែកតែម្ខាងធ្វើស្អី\?/);
    assert.match(outStr, /ឌឺអញមែនអ្ហេ\?!/);
    assert.match(outStr, /លោកជំទាវ មើលនាងឌឺអញចុះ!/);

    // Resume test: simulate partial checkpoint with 2 cues already done & storyProfile saved
    const resumeJobId = 'srt_resume_test_1';
    const resumeJobDir = path.join(jobsDir, resumeJobId);
    fs.mkdirSync(resumeJobDir, { recursive: true });
    const parsed = parseRawSrtCues(SAMPLE_ZH_SRT);
    fs.writeFileSync(path.join(resumeJobDir, 'source.json'), JSON.stringify({ srcCues: parsed.cues, secondaryCues: null }));
    fs.writeFileSync(
      path.join(resumeJobDir, 'checkpoint.json'),
      JSON.stringify({
        id: resumeJobId,
        status: 'cancelled',
        stageCode: 'cancelled',
        progress: 50,
        sourceFileName: 'resume.srt',
        outputFileName: 'ResumedDrama.km.srt',
        explicitOutputName: true,
        provider: 'auto',
        customDirection: '',
        chunkSize: 2,
        totalCues: 4,
        completedCues: 2,
        totalChunks: 2,
        completedChunks: 1,
        storyProfile: finalJob.storyProfile,
        kmByIndex: {
          '1': 'Du Yingrong ឯងបើកភ្នែកតែម្ខាងធ្វើស្អី?',
          '2': 'ឌឺអញមែនអ្ហេ?!',
        },
        logs: [],
      })
    );

    let resumeCalls = 0;
    const resumeMock = {
      models: {
        async generateContent({ contents }) {
          resumeCalls++;
          // Stage 1 MUST be skipped because storyProfile already exists in checkpoint
          assert.equal(String(contents).includes('castVoiceSheet'), false);
          return {
            text: JSON.stringify({
              translations: {
                '3': 'បើកភ្នែកម្ខាងទៀតឱ្យអញភ្លាម!',
                '4': 'លោកជំទាវ មើលនាងឌឺអញចុះ!',
              },
            }),
          };
        },
      },
    };

    const resumed = resumeSrtTranslationJob(resumeJobId, {}, { jobsDir, outputDir, mockClient: resumeMock });
    await resumed.donePromise;
    assert.equal(resumeCalls, 1);
    const resumedFinal = getSrtTranslationJob(resumeJobId, jobsDir);
    assert.equal(resumedFinal.status, 'completed');
    assert.equal(resumedFinal.verificationReport.passed, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function buildMultiChunkSrt(cueCount) {
  const lines = [];
  for (let i = 1; i <= cueCount; i++) {
    const startSec = (i - 1) * 2;
    const endSec = startSec + 1;
    const fmt = (sec) => {
      const m = String(Math.floor(sec / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      return `00:${m}:${s},000`;
    };
    lines.push(String(i), `${fmt(startSec)} --> ${fmt(endSec)}`, `测试台词第${i}句`, '');
  }
  return lines.join('\n');
}

function buildCleanTranslationsFromPrompt(promptText) {
  const translations = {};
  const re = /^(\d+)\|\d+(?:\.\d+)?s\|/gm;
  let m;
  while ((m = re.exec(String(promptText || ''))) !== null) {
    const idx = m[1];
    translations[idx] = `ឃ្លាសាកទី ${idx}!`;
  }
  return translations;
}

const MOCK_STORY_PROFILE_JSON = JSON.stringify({
  storySlugEn: 'QuotaResilienceTest',
  storyTitleKm: 'សាកល្បង Quota',
  primaryGenre: 'modern_drama',
  secondaryGenre: '',
  summaryKm: 'រឿងសាកល្បងប្រព័ន្ធរង់ចាំ Quota ។',
  actingStyleNotes: 'ធម្មជាតិ',
  castVoiceSheet: [],
  lockedGlossary: [],
  asrHomophones: [],
});

test('1) All models 429 RPM (short retry) then success -> job waits, completes, never fails, no cue lost', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-quota-wait-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    let chunkPhaseCalls = 0;
    const client = {
      models: {
        async generateContent({ model, contents }) {
          const text = String(contents || '');
          if (text.includes('castVoiceSheet')) {
            return { text: MOCK_STORY_PROFILE_JSON };
          }
          chunkPhaseCalls++;
          // First 2 calls (model-a and model-b in round 1) both hit 429 RPM with 1s retry
          if (chunkPhaseCalls <= 2) {
            const err = new Error(`429 RESOURCE_EXHAUSTED on ${model}`);
            err.status = 429;
            err.retryAfterSec = 1;
            err.minCooldownSec = 1;
            throw err;
          }
          return { text: JSON.stringify({ translations: buildCleanTranslationsFromPrompt(text) }) };
        },
      },
    };

    const { job, donePromise } = startSrtTranslationJob(
      {
        primarySrtContent: SAMPLE_ZH_SRT,
        primaryFileName: 'rpm_wait.srt',
        provider: 'gemini',
      },
      {
        jobsDir,
        outputDir,
        mockPlan: [{ provider: 'gemini', client, models: ['gemini-3.5-flash', 'gemini-3.6-flash'] }],
        quotaWaitConfig: { minWaitMs: 1050, maxWaitMs: 2500, jitterMs: 20, maxWaitRounds: 5 },
        concurrency: 1,
      }
    );

    await donePromise;
    const finalJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.completedCues, 4);
    assert.equal(finalJob.error, null);
    assert.ok(
      finalJob.logs.some((l) => /Quota cooldown|រង់ចាំ/.test(l.text)),
      'Expected quota cooldown wait log to be recorded'
    );
    const outPath = path.join(outputDir, finalJob.outputFileName);
    assert.ok(fs.existsSync(outPath));
    const parsedOut = parseRawSrtCues(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsedOut.totalCues, 4);
    assert.equal(parsedOut.emptyCount, 0);
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('2) Model A 503 once -> next chunk starts at lastGoodModel and skips Model A while cooled', async () => {
  resetAiCallerState();
  const callHistory = [];
  const logs = [];
  let modelAFailedOnce = false;

  const client = {
    models: {
      async generateContent({ model }) {
        callHistory.push(model);
        if (model === 'model-a' && !modelAFailedOnce) {
          modelAFailedOnce = true;
          const err = new Error('503 Service Unavailable');
          err.status = 503;
          err.retryAfterSec = 30;
          throw err;
        }
        return { text: JSON.stringify({ ok: true, model }) };
      },
    },
  };

  const mockPlan = [{ provider: 'gemini', client, models: ['model-a', 'model-b'] }];

  // Chunk 1: model-a returns 503 (only 1 attempt, no immediate retry), falls over to model-b
  const res1 = await callAiJsonWithCascade({
    prompt: 'chunk 1',
    systemInstruction: 'sys',
    mockPlan,
    onLog: (m) => logs.push(m),
  });
  assert.equal(res1.model, 'model-b');
  assert.deepEqual(callHistory, ['model-a', 'model-b']);

  // Chunk 2: starts directly at lastGoodModel (model-b), never calls cooled model-a
  const res2 = await callAiJsonWithCascade({
    prompt: 'chunk 2',
    systemInstruction: 'sys',
    mockPlan,
    onLog: (m) => logs.push(m),
  });
  assert.equal(res2.model, 'model-b');
  assert.deepEqual(callHistory, ['model-a', 'model-b', 'model-b']);

  // If model-b temporarily fails with non-cooldown error, cooled model-a is STILL skipped without HTTP call
  const failOncePlan = [
    {
      provider: 'gemini',
      models: ['model-a', 'model-b'],
      client: {
        models: {
          async generateContent({ model }) {
            callHistory.push(`p2:${model}`);
            if (model === 'model-b') {
              const err = new Error('400 Bad Request');
              err.status = 400;
              throw err;
            }
            return { text: JSON.stringify({ ok: true }) };
          },
        },
      },
    },
  ];
  await assert.rejects(
    () =>
      callAiJsonWithCascade({
        prompt: 'chunk 3',
        systemInstruction: 'sys',
        mockPlan: failOncePlan,
        quotaWaitConfig: { maxWaitRounds: 0 },
        onLog: (m) => logs.push(m),
      }),
    /400 Bad Request/
  );
  assert.equal(callHistory.includes('p2:model-a'), false, 'Cooled model-a must be skipped without HTTP call');
  assert.ok(logs.some((m) => m.includes('model-a') && m.includes('cooldown')));
  resetAiCallerState();
});

test('3) All models daily-exhausted -> job status becomes paused_quota and checkpoint is resumable', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-daily-paused-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    const srt60 = buildMultiChunkSrt(45);
    let chunkCalls = 0;

    const dailyFailClient = {
      models: {
        async generateContent({ model, contents }) {
          const text = String(contents || '');
          if (text.includes('castVoiceSheet')) {
            return { text: MOCK_STORY_PROFILE_JSON };
          }
          chunkCalls++;
          // Chunk 1 succeeds, then all models report daily exhaustion on Chunk 2
          if (chunkCalls === 1) {
            return { text: JSON.stringify({ translations: buildCleanTranslationsFromPrompt(text) }) };
          }
          const err = new Error(`429 Daily RPD exhausted on ${model}`);
          err.status = 429;
          err.allKeysDailyExhausted = true;
          throw err;
        },
      },
    };

    const { job, donePromise } = startSrtTranslationJob(
      {
        primarySrtContent: srt60,
        primaryFileName: 'daily_pause.srt',
        provider: 'gemini',
        chunkSize: 20,
      },
      {
        jobsDir,
        outputDir,
        mockPlan: [{ provider: 'gemini', client: dailyFailClient, models: ['gemini-3.5-flash', 'gemini-3.6-flash'] }],
        concurrency: 1,
      }
    );

    await donePromise;
    const pausedJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(pausedJob.status, 'paused_quota');
    assert.equal(pausedJob.stageCode, 'paused_quota');
    assert.equal(pausedJob.canResume, true);
    assert.equal(pausedJob.completedCues, 20);
    assert.ok(pausedJob.completedCues < pausedJob.totalCues);

    // Resume after daily quota resets
    resetAiCallerState();
    const healthyClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          assert.equal(text.includes('castVoiceSheet'), false, 'Resume must reuse checkpoint storyProfile');
          return { text: JSON.stringify({ translations: buildCleanTranslationsFromPrompt(text) }) };
        },
      },
    };

    const resumed = resumeSrtTranslationJob(
      job.id,
      {},
      {
        jobsDir,
        outputDir,
        mockPlan: [{ provider: 'gemini', client: healthyClient, models: ['gemini-3.5-flash'] }],
        concurrency: 1,
      }
    );
    await resumed.donePromise;
    const completedJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(completedJob.status, 'completed');
    assert.equal(completedJob.completedCues, 45);
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('4) One chunk fails once, others succeed -> requeue succeeds, completedChunks counts successes only, job completes', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-requeue-test-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    const srt60 = buildMultiChunkSrt(60); // 3 chunks of 20
    let failedChunk2Once = false;

    const flakyClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          if (text.includes('castVoiceSheet')) {
            return { text: MOCK_STORY_PROFILE_JSON };
          }
          // Fail chunk 2 (contains cue 21|) once with a non-cooldown error so worker requeues it
          if (/^21\|/m.test(text) && !failedChunk2Once) {
            failedChunk2Once = true;
            const err = new Error('Simulated chunk 2 transient failure');
            err.status = 400;
            throw err;
          }
          return { text: JSON.stringify({ translations: buildCleanTranslationsFromPrompt(text) }) };
        },
      },
    };

    const { job, donePromise } = startSrtTranslationJob(
      {
        primarySrtContent: srt60,
        primaryFileName: 'requeue_demo.srt',
        provider: 'gemini',
        chunkSize: 20,
      },
      {
        jobsDir,
        outputDir,
        mockPlan: [{ provider: 'gemini', client: flakyClient, models: ['gemini-3.5-flash'] }],
        concurrency: 3,
      }
    );

    await donePromise;
    const finalJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.completedChunks, 3);
    assert.equal(finalJob.completedCues, 60);
    assert.ok(finalJob.logs.some((l) => l.text.includes('ដាក់ចូលជួរសាកម្តងទៀត (1/3)')));
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('5) getRecommendedPacingDelayMs paces against catalog rpmLimit (5 for full Flash) and falls back to settings.rpmPerKey', () => {
  const tracker = new GeminiQuotaTracker({ persistEnabled: false });
  tracker.updateSettings({ useAllKeysFast: false, rpmPerKey: 15 });
  const key = 'AIzaSyTestKeyForPacing12345';
  const now = Date.now();
  // Record 4 requests in the last 10 seconds
  for (let i = 0; i < 4; i++) {
    tracker.recordSuccess(key, { model: 'gemini-3.5-flash', now: now - (4 - i) * 1000 });
  }
  // Full Flash model has catalog rpmLimit=5 -> floor(5 * 0.8) = 4 -> pacing engages (> 0)
  const flashDelay = tracker.getRecommendedPacingDelayMs(key, now, 'gemini-3.5-flash');
  assert.ok(flashDelay > 0, `Expected pacing delay > 0 for 5-RPM Flash model, got ${flashDelay}`);

  // Flash-Lite model has catalog rpmLimit=15 -> floor(15 * 0.8) = 12 -> no delay at 4 requests
  const liteDelay = tracker.getRecommendedPacingDelayMs(key, now, 'gemini-3.5-flash-lite');
  assert.equal(liteDelay, 0);

  // Unknown model falls back to settings.rpmPerKey (15) -> no delay at 4 requests
  const unknownDelay = tracker.getRecommendedPacingDelayMs(key, now, 'custom-unknown-model');
  assert.equal(unknownDelay, 0);
});

const SAMPLE_EN_SRT = [
  '1',
  '00:00:00,000 --> 00:00:02,200',
  'John Smith, why are you late again?',
  '',
  '2',
  '00:00:02,400 --> 00:00:04,500',
  'Sorry Sarah, traffic near Central Hospital was crazy.',
  '',
  '3',
  '00:00:04,700 --> 00:00:06,800',
  'Detective Miller is waiting for us right now.',
  '',
  '4',
  '00:00:07,000 --> 00:00:09,000',
  'Break a leg, John Smith!',
].join('\n');

test('EN-1) detectSourceLanguage classifies Chinese, English, mixed, and lets content override filename', () => {
  const zhCues = parseRawSrtCues(SAMPLE_ZH_SRT).cues;
  const enCues = parseRawSrtCues(SAMPLE_EN_SRT).cues;
  const mixedCues = [
    { index: 1, text: '杜英蓉你睁一只眼干什么' },
    { index: 2, text: 'John Smith, why are you late again today?' },
    { index: 3, text: '挑衅我呢快点说清楚' },
    { index: 4, text: 'Detective Miller is waiting at the station.' },
  ];

  assert.equal(detectSourceLanguage(zhCues, 'drama.srt'), 'zh');
  assert.equal(detectSourceLanguage(enCues, 'movie.en.srt'), 'en');
  assert.equal(detectSourceLanguage(mixedCues, 'bilingual.srt'), 'mixed');
  // Content MUST win over misleading filename
  assert.equal(detectSourceLanguage(enCues, 'misnamed.zh-Hans.srt'), 'en');
  assert.equal(detectSourceLanguage(zhCues, 'misnamed.en.srt'), 'zh');
});

test('EN-2) English mock job E2E: English Stage 1 + [EN] chunk prompt + allows John Smith + flags leaked English word', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-en-e2e-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    const capturedPrompts = [];
    const mockClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          capturedPrompts.push(text);
          // Stage 1: English Story Profile
          if (text.includes('castVoiceSheet')) {
            assert.match(text, /Analyze this English drama\/movie SRT/);
            assert.match(text, /ORIGINAL English spelling/i);
            assert.match(text, /NO Pinyin conversion/i);
            return {
              text: JSON.stringify({
                storySlugEn: 'DetectiveJohnSmith',
                storyTitleKm: 'អ្នកស៊ើបអង្កេត John Smith',
                primaryGenre: 'horror_thriller',
                secondaryGenre: 'modern_drama',
                summaryKm: 'រឿងស៊ើបអង្កេតរបស់ John Smith និង Sarah។',
                actingStyleNotes: 'ភាសានិយាយធម្មជាតិ ស្វាហាប់',
                castVoiceSheet: [
                  {
                    sourceName: 'John Smith',
                    displayName: 'John Smith',
                    gender: 'male',
                    role: 'Lead detective',
                    tone: 'Calm',
                    pronounRule: 'Uses បាទ',
                  },
                  {
                    sourceName: 'Sarah',
                    displayName: 'Sarah',
                    gender: 'female',
                    role: 'Partner',
                    tone: 'Direct',
                    pronounRule: 'Uses ចាស',
                  },
                ],
                lockedGlossary: [
                  { source: 'Central Hospital', km: 'មន្ទីរពេទ្យកណ្តាល', note: 'City hospital' },
                ],
                nameVariants: [],
              }),
            };
          }
          // Stage 3: Repair leaked English word "because" on cue 2
          if (text.includes('REPAIR THE FOLLOWING')) {
            assert.equal(text.includes('[ZH]'), false);
            return {
              text: JSON.stringify({
                translations: {
                  '2': 'សុំទោស Sarah ផ្លូវជិត មន្ទីរពេទ្យកណ្តាល ស្ទះខ្លាំងណាស់!',
                },
              }),
            };
          }
          // Stage 2: Chunk translation — must use [EN] / englishText and never [ZH]
          assert.match(text, /Input format: idx\|duration\|maxKhmerChars\|englishText/);
          assert.equal(text.includes('[ZH]'), false);
          return {
            text: JSON.stringify({
              translations: {
                '1': 'John Smith ម៉េចក៏ឯងមកយឺតទៀតហើយ?',
                '2': 'សុំទោស Sarah because ផ្លូវជិត មន្ទីរពេទ្យកណ្តាល ស្ទះខ្លាំងណាស់!',
                '3': 'អធិការ Miller កំពុងចាំពួកយើងឥឡូវនេះហើយ។',
                '4': 'ជូនពរឱ្យជោគជ័យណា John Smith!',
              },
            }),
          };
        },
      },
    };

    const { job, donePromise } = startSrtTranslationJob(
      {
        primarySrtContent: SAMPLE_EN_SRT,
        primaryFileName: 'movie.zh-Hans.srt', // misleading filename -> content must still detect 'en'
        provider: 'auto',
      },
      { jobsDir, outputDir, mockClient }
    );

    assert.equal(job.sourceLanguage, 'en');
    await donePromise;

    const finalJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.sourceLanguage, 'en');
    assert.equal(finalJob.verificationReport.passed, true);
    assert.equal(finalJob.verificationReport.errorCount, 0);
    // Repair must have been triggered for cue 2 ("because" leak)
    assert.ok(capturedPrompts.some((p) => p.includes('REPAIR THE FOLLOWING')));

    const outPath = path.join(outputDir, finalJob.outputFileName);
    assert.ok(fs.existsSync(outPath));
    const outStr = fs.readFileSync(outPath, 'utf8');
    assert.match(outStr, /John Smith ម៉េចក៏ឯងមកយឺតទៀតហើយ\?/);
    assert.equal(outStr.includes('because'), false);

    // Direct verifier check: allows "John Smith" but flags ordinary leaked English word "because"
    const enCues = parseRawSrtCues(SAMPLE_EN_SRT).cues;
    const directBad = verifyTranslatedCues(
      enCues,
      {
        1: 'John Smith ម៉េចក៏ឯងមកយឺតទៀតហើយ?',
        2: 'សុំទោស Sarah because ផ្លូវស្ទះ!',
        3: 'អធិការ Miller កំពុងចាំពួកយើងហើយ។',
        4: 'ជូនពរឱ្យជោគជ័យ John Smith!',
      },
      { sourceLanguage: 'en', storyProfile: finalJob.storyProfile }
    );
    assert.equal(directBad.passed, false);
    assert.ok(directBad.errors.some((e) => e.cue === 2 && e.code === 'DISALLOWED_LATIN'));
    assert.equal(directBad.errors.some((e) => e.cue === 1), false, 'John Smith must be allowed');
    assert.equal(directBad.errors.some((e) => e.cue === 4), false, 'John Smith must be allowed');
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('EN-3) Chinese prompt wording stays unchanged (zh regression lock)', () => {
  const { cues } = parseRawSrtCues(SAMPLE_ZH_SRT);
  const p1 = buildStoryProfilePrompt({ fileName: 'demo.srt', cues, sourceLanguage: 'zh' });
  assert.match(p1, /Analyze this Chinese drama\/movie SRT/);
  assert.match(p1, /asrHomophones/);

  const p2 = buildChunkTranslatePrompt({
    storyProfile: {
      storySlugEn: 'GeneralsManor',
      storyTitleKm: 'គ្រួសារមេទ័ពកំប្លែង',
      primaryGenre: 'historical_comedy',
      castVoiceSheet: [{ zhName: '杜英蓉', pinyinName: 'Du Yingrong', gender: 'female' }],
    },
    prevContext: [{ index: 1, srcText: cues[0].text, km: 'សាកល្បង' }],
    items: [{ index: 2, durationSec: 1.5, srcText: cues[1].text }],
    sourceLanguage: 'zh',
  });
  assert.match(p2, /CAST VOICE SHEET \(STRICT GENDER & PINYIN LOCK\):/);
  assert.match(p2, /#1: \[ZH\]/);
  assert.match(p2, /Input format: idx\|duration\|maxKhmerChars\|chineseText/);

  // English chunk prompt uses [EN] and never [ZH]
  const p2En = buildChunkTranslatePrompt({
    storyProfile: {
      storySlugEn: 'DetectiveStory',
      storyTitleKm: 'ស៊ើបអង្កេត',
      primaryGenre: 'modern_drama',
      castVoiceSheet: [{ sourceName: 'John Smith', displayName: 'John Smith', gender: 'male' }],
    },
    prevContext: [{ index: 1, srcText: 'John Smith is here.', km: 'John Smith មកដល់ហើយ។' }],
    items: [{ index: 2, durationSec: 1.5, srcText: 'Where is Sarah?' }],
    sourceLanguage: 'en',
  });
  assert.match(p2En, /#1: \[EN\]/);
  assert.match(p2En, /Input format: idx\|duration\|maxKhmerChars\|englishText/);
  assert.equal(p2En.includes('[ZH]'), false);
});

test('EN-4) Old checkpoint without sourceLanguage resumes safely as zh', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-legacy-cp-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    const legacyJobId = 'srt_legacy_no_lang_1';
    const legacyJobDir = path.join(jobsDir, legacyJobId);
    fs.mkdirSync(legacyJobDir, { recursive: true });
    const parsed = parseRawSrtCues(SAMPLE_ZH_SRT);
    fs.writeFileSync(path.join(legacyJobDir, 'source.json'), JSON.stringify({ srcCues: parsed.cues, secondaryCues: null }));
    // Deliberately omit sourceLanguage (old checkpoint schema)
    fs.writeFileSync(
      path.join(legacyJobDir, 'checkpoint.json'),
      JSON.stringify({
        id: legacyJobId,
        status: 'failed',
        stageCode: 'failed',
        progress: 50,
        sourceFileName: 'old_chinese_job.srt',
        outputFileName: 'OldChineseDrama.km.srt',
        explicitOutputName: true,
        provider: 'auto',
        customDirection: '',
        chunkSize: 2,
        totalCues: 4,
        completedCues: 2,
        totalChunks: 2,
        completedChunks: 1,
        storyProfile: {
          storySlugEn: 'OldChineseDrama',
          storyTitleKm: 'រឿងចិនចាស់',
          primaryGenre: 'historical_comedy',
          castVoiceSheet: [{ zhName: '杜英蓉', pinyinName: 'Du Yingrong', gender: 'female' }],
          lockedGlossary: [{ zh: '夫人', km: 'លោកជំទាវ' }],
          asrHomophones: [],
        },
        kmByIndex: {
          '1': 'Du Yingrong ឯងបើកភ្នែកតែម្ខាងធ្វើស្អី?',
          '2': 'ឌឺអញមែនអ្ហេ?!',
        },
        logs: [],
      })
    );

    const mockClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          // Must resume in Chinese mode ([ZH], chineseText)
          assert.match(text, /\[ZH\]/);
          assert.match(text, /chineseText/);
          return {
            text: JSON.stringify({
              translations: {
                '3': 'បើកភ្នែកម្ខាងទៀតឱ្យអញភ្លាម!',
                '4': 'លោកជំទាវ មើលនាងឌឺអញចុះ!',
              },
            }),
          };
        },
      },
    };

    const resumed = resumeSrtTranslationJob(legacyJobId, {}, { jobsDir, outputDir, mockClient });
    assert.equal(resumed.job.sourceLanguage, 'zh');
    await resumed.donePromise;
    const done = getSrtTranslationJob(legacyJobId, jobsDir);
    assert.equal(done.status, 'completed');
    assert.equal(done.sourceLanguage, 'zh');
    assert.equal(done.verificationReport.passed, true);
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Q-1) System instructions and chunk/repair prompts enforce short-text, speaker-pronoun, title-localization, name-consistency, and clean output across zh, en, mixed', () => {
  const requiredZhTitles = [
    '小姐=អ្នកនាង',
    '少爷=លោកប្រុស',
    '姑爷=កូនប្រសា',
    '老太太=យាយចាស់',
    '老公=ប្តី',
    '姐=បងស្រី',
    '妈=ម៉ាក់',
    '爸=ប៉ា',
    '哥=បងប្រុស',
    '弟=ប្អូនប្រុស',
    '妹=ប្អូនស្រី',
    '奶奶=យាយ',
    '爷爷=តា',
    '老师=គ្រូ',
    '总裁=លោកប្រធាន',
    '夫人=លោកស្រី',
  ];

  const profileZh = {
    storySlugEn: 'FamilyDrama',
    storyTitleKm: 'គ្រួសារ Lin Chuan',
    primaryGenre: 'modern_drama',
    castVoiceSheet: [
      { zhName: '林川', pinyinName: 'Lin Chuan', gender: 'male', role: 'Son-in-law' },
      { zhName: '老太太', pinyinName: 'Grandma', gender: 'female', role: 'Grandmother', pronounRule: 'Refers to self as យាយ' },
    ],
    lockedGlossary: [],
    asrHomophones: [],
  };

  for (const lang of ['zh', 'mixed']) {
    const sys = getDubbingSystemInstruction(lang);
    const chunk = buildChunkTranslatePrompt({
      storyProfile: profileZh,
      prevContext: [{ index: 1, srcText: '林川来了', km: 'Lin Chuan មកដល់ហើយ។' }],
      items: [
        { index: 2, durationSec: 1.8, srcText: '你们来老太太都难得这么开心' },
        { index: 3, durationSec: 1.6, srcText: '我上去给他穿衣服' },
      ],
      sourceLanguage: lang,
    });
    const repair = buildRepairCuesPrompt({
      storyProfile: profileZh,
      repairItems: [{ index: 2, durationSec: 1.8, srcText: '小姐少爷姑爷', oldKm: '小姐 少爷', reasons: ['HANZI_LEAK'] }],
      sourceLanguage: lang,
    });

    for (const text of [sys, chunk]) {
      assert.match(text, /3-8 Khmer words/);
      assert.match(text, /你们来老太太都难得这么开心.*អ្នកមក យាយសប្បាយចិត្តណាស់/);
      assert.match(text, /我上去给他穿衣服.*យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់/);
      assert.match(text, /小姐少爷姑爷.*អ្នកនាង លោកប្រុស កូនប្រសា/);
      assert.match(text, /林川\s*=\s*Lin Chuan/);
      assert.match(text, /harsh pronouns ONLY/i);
      assert.match(text, /empty cues stay empty/i);
      assert.match(text, /Thai/i);
      for (const pair of requiredZhTitles) {
        assert.ok(text.includes(pair), `${lang} prompt missing title mapping: ${pair}`);
      }
    }
    assert.match(chunk, /REUSE EXACT NAMES, TITLES & PRONOUNS/);
    assert.match(chunk, /Lin Chuan/);
    assert.equal(chunk.includes('castVoiceSheet'), false);
    assert.match(repair, /NON-OVERRIDABLE/);
    assert.match(repair, /小姐=អ្នកនាង/);
  }

  const sysEn = getDubbingSystemInstruction('en');
  const chunkEn = buildChunkTranslatePrompt({
    storyProfile: {
      storySlugEn: 'EnglishFamily',
      storyTitleKm: 'គ្រួសារ John Smith',
      primaryGenre: 'modern_drama',
      castVoiceSheet: [{ sourceName: 'John Smith', displayName: 'John Smith', gender: 'male', role: 'Lead' }],
    },
    prevContext: [{ index: 1, srcText: 'John Smith is upstairs.', km: 'John Smith នៅខាងលើ។' }],
    items: [{ index: 2, durationSec: 1.5, srcText: 'Miss, Young Master, welcome home!' }],
    sourceLanguage: 'en',
  });
  for (const text of [sysEn, chunkEn]) {
    assert.match(text, /3-8 Khmer words/);
    assert.match(text, /Speaker-aware pronouns/i);
    assert.match(text, /Miss=អ្នកនាង/);
    assert.match(text, /Young Master=លោកប្រុស/);
    assert.match(text, /harsh pronouns ONLY/i);
    assert.match(text, /empty cues stay empty/i);
    assert.equal(text.includes('[ZH]'), false);
  }
  assert.match(chunkEn, /John Smith/);
  assert.equal(chunkEn.includes('castVoiceSheet'), false);
});

test('Q-2) Cue preservation: 1 cue in = 1 cue out, exact timings preserved, empty cues stay empty', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-cue-preserve-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  const srtWithEmptyCue = [
    '1',
    '00:00:00,000 --> 00:00:01,800',
    '你们来老太太都难得这么开心',
    '',
    '2',
    '00:00:02,000 --> 00:00:03,100',
    '',
    '',
    '3',
    '00:00:03,200 --> 00:00:05,000',
    '小姐少爷姑爷',
    '',
    '4',
    '00:00:05,100 --> 00:00:06,900',
    '林川，我上去给他穿衣服',
  ].join('\n');

  try {
    const parsedSrc = parseRawSrtCues(srtWithEmptyCue);
    assert.equal(parsedSrc.totalCues, 4);
    assert.equal(parsedSrc.emptyCount, 1);

    // Verifier allows empty cue #2 to stay empty, and rejects inventing text for empty cue #2
    const goodCheck = verifyTranslatedCues(
      parsedSrc.cues,
      {
        1: 'អ្នកមក យាយសប្បាយចិត្តណាស់',
        2: '',
        3: 'អ្នកនាង លោកប្រុស កូនប្រសា',
        4: 'Lin Chuan យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់',
      },
      { sourceLanguage: 'zh', allowedNames: ['Lin Chuan'] }
    );
    assert.equal(goodCheck.passed, true);
    assert.equal(goodCheck.errorCount, 0);

    const badEmptyInject = verifyTranslatedCues(
      parsedSrc.cues,
      {
        1: 'អ្នកមក យាយសប្បាយចិត្តណាស់',
        2: 'អូ៎',
        3: 'អ្នកនាង លោកប្រុស កូនប្រសា',
        4: 'Lin Chuan យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់',
      },
      { sourceLanguage: 'zh', allowedNames: ['Lin Chuan'] }
    );
    assert.equal(badEmptyInject.passed, false);
    assert.ok(badEmptyInject.errors.some((e) => e.cue === 2 && e.code === 'NON_EMPTY_FOR_EMPTY_SOURCE'));

    // Full pipeline: empty cue #2 must NOT be sent for translation and must stay empty in .km.srt with exact timings
    const seenChunkPrompts = [];
    const mockClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          if (text.includes('castVoiceSheet')) {
            return {
              text: JSON.stringify({
                storySlugEn: 'LinChuanFamily',
                storyTitleKm: 'គ្រួសារ Lin Chuan',
                primaryGenre: 'modern_drama',
                summaryKm: 'រឿងគ្រួសារ។',
                actingStyleNotes: 'ធម្មជាតិ',
                castVoiceSheet: [{ zhName: '林川', pinyinName: 'Lin Chuan', gender: 'male', role: 'Son-in-law' }],
                lockedGlossary: [],
                asrHomophones: [],
              }),
            };
          }
          seenChunkPrompts.push(text);
          // Empty cue #2 should not be included as a translation input line
          assert.equal(/^2\|/m.test(text), false, 'Empty source cue #2 must not be sent to AI');
          return {
            text: JSON.stringify({
              translations: {
                '1': 'អ្នកមក យាយសប្បាយចិត្តណាស់',
                '3': 'អ្នកនាង លោកប្រុស កូនប្រសា',
                '4': 'Lin Chuan យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់',
              },
            }),
          };
        },
      },
    };

    const { job, donePromise } = startSrtTranslationJob(
      {
        primarySrtContent: srtWithEmptyCue,
        primaryFileName: 'empty_cue_test.zh.srt',
        provider: 'auto',
      },
      { jobsDir, outputDir, mockClient }
    );
    await donePromise;

    const finalJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.verificationReport.passed, true);
    assert.equal(seenChunkPrompts.length, 1);

    const outStr = fs.readFileSync(path.join(outputDir, finalJob.outputFileName), 'utf8');
    const parsedOut = parseRawSrtCues(outStr);
    assert.equal(parsedOut.totalCues, 4);
    assert.deepEqual(
      parsedOut.cues.map((c) => ({ index: c.index, timing: c.timing })),
      parsedSrc.cues.map((c) => ({ index: c.index, timing: c.timing }))
    );
    assert.equal(parsedOut.cues[0].text, 'អ្នកមក យាយសប្បាយចិត្តណាស់');
    assert.equal(parsedOut.cues[1].text, '');
    assert.equal(parsedOut.cues[2].text, 'អ្នកនាង លោកប្រុស កូនប្រសា');
    assert.equal(parsedOut.cues[3].text, 'Lin Chuan យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់');

    // Direct buildKhmerSrtText check
    const built = buildKhmerSrtText(parsedSrc.cues, { 1: 'សួស្តី', 2: '', 3: 'បាទ', 4: 'ចាស' });
    assert.match(built, /2\n00:00:02,000 --> 00:00:03,100\n\n\n3\n/);
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Q-3) Resumed checkpoint with old conflicting actingStyleNotes cannot override new core dubbing rules', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-resume-precedence-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    const resumeJobId = 'srt_resume_old_style_1';
    const resumeJobDir = path.join(jobsDir, resumeJobId);
    fs.mkdirSync(resumeJobDir, { recursive: true });
    const parsed = parseRawSrtCues(SAMPLE_ZH_SRT);
    fs.writeFileSync(path.join(resumeJobDir, 'source.json'), JSON.stringify({ srcCues: parsed.cues, secondaryCues: null }));

    const conflictingLegacyNotes = 'OLD STYLE: Translate word-for-word in long textbook Khmer, keep Chinese titles 小姐/少爷, use vulgar swearing everywhere.';
    fs.writeFileSync(
      path.join(resumeJobDir, 'checkpoint.json'),
      JSON.stringify({
        id: resumeJobId,
        status: 'paused_quota',
        stageCode: 'paused_quota',
        progress: 50,
        sourceFileName: 'legacy_style.zh.srt',
        sourceLanguage: 'zh',
        outputFileName: 'LegacyResumeTest.km.srt',
        explicitOutputName: true,
        provider: 'auto',
        customDirection: '',
        chunkSize: 2,
        totalCues: 4,
        completedCues: 2,
        totalChunks: 2,
        completedChunks: 1,
        storyProfile: {
          storySlugEn: 'LegacyResumeTest',
          storyTitleKm: 'រឿងចាស់',
          primaryGenre: 'modern_drama',
          actingStyleNotes: conflictingLegacyNotes,
          castVoiceSheet: [{ zhName: '林川', pinyinName: 'Lin Chuan', gender: 'male', role: 'Lead' }],
          lockedGlossary: [],
          asrHomophones: [],
        },
        kmByIndex: {
          '1': 'Lin Chuan មកដល់ហើយ។',
          '2': 'ឌឺខ្ញុំមែនហ្អេ?!',
        },
        logs: [],
      })
    );

    const capturedCalls = [];
    const mockClient = {
      models: {
        async generateContent({ contents, config }) {
          capturedCalls.push({
            contents: String(contents || ''),
            systemInstruction: String(config?.systemInstruction || ''),
          });
          assert.equal(String(contents).includes('castVoiceSheet'), false, 'Resume must not re-run Stage 1');
          return {
            text: JSON.stringify({
              translations: {
                '3': 'បើកភ្នែកម្ខាងទៀតមក!',
                '4': 'លោកស្រី មើលនាងឌឺខ្ញុំចុះ!',
              },
            }),
          };
        },
      },
    };

    const resumed = resumeSrtTranslationJob(resumeJobId, {}, { jobsDir, outputDir, mockClient });
    await resumed.donePromise;

    assert.equal(capturedCalls.length, 1);
    const { contents, systemInstruction } = capturedCalls[0];
    // System instruction enforces non-overridable core rules
    assert.match(systemInstruction, /NON-OVERRIDABLE CORE DUBBING RULES \(ALWAYS TAKE PRECEDENCE OVER LEGACY STYLE NOTES\)/);
    assert.match(systemInstruction, /小姐=អ្នកនាង/);
    // Chunk prompt explicitly downgrades legacy actingStyleNotes below Core Dubbing Rules
    assert.match(contents, /Story flavor hint ONLY — MUST NOT override Core Dubbing Rules/);
    assert.match(contents, /CORE DUBBING RULES \(NON-OVERRIDABLE — APPLY EVEN ON RESUMED CHECKPOINTS\)/);
    assert.match(contents, /Lin Chuan/);
    assert.match(contents, /#1: \[ZH\].*=> \[KM\] Lin Chuan មកដល់ហើយ។/);

    const done = getSrtTranslationJob(resumeJobId, jobsDir);
    assert.equal(done.status, 'completed');
    assert.equal(done.verificationReport.passed, true);
    assert.equal(done.completedCues, 4);
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('B-1) Duration budget (max6ch + HARD MAX) and LIP_SYNC_LONG verifier error', () => {
  const chunkPrompt = buildChunkTranslatePrompt({
    storyProfile: { storyTitleKm: 'តេស្ត', primaryGenre: 'modern_drama' },
    items: [
      { index: 1, durationSec: 0.4, srcText: '当面戴绿帽子的吗' },
      { index: 2, durationSec: 2.0, srcText: '你别在这里胡说八道了' },
    ],
    sourceLanguage: 'zh',
  });
  assert.match(chunkPrompt, /1\|0\.40s\|max6ch\|当面戴绿帽子的吗/);
  assert.match(chunkPrompt, /2\|2\.00s\|max26ch\|/);
  assert.match(chunkPrompt, /maxKhmerChars is a HARD MAX/);

  const cues = [
    { index: 1, start: '00:00:00,000', end: '00:00:00,400', durationSec: 0.4, text: '当面戴绿帽子的吗' },
    { index: 2, start: '00:00:00,500', end: '00:00:02,500', durationSec: 2.0, text: '你别在这里胡说八道了' },
  ];
  const badRes = verifyTranslatedCues(cues, {
    1: 'នេះគឺជាឃ្លាវែងពេកសម្រាប់ស្លុតសូន្យចុចបួនវិនាទី', // > 20 chars in 0.4s -> LIP_SYNC_LONG error
    2: 'កុំមកនិយាយផ្តេសផ្តាសនៅទីនេះទៀត!',
  });
  assert.equal(badRes.passed, false);
  assert.ok(badRes.errors.some((e) => e.cue === 1 && e.code === 'LIP_SYNC_LONG'));
  assert.deepEqual(badRes.failedCueIndices, [1]);
  assert.equal(badRes.warnings.some((w) => w.cue === 1 && w.code === 'LIP_SYNC_LONG'), false);

  const okRes = verifyTranslatedCues(cues, {
    1: 'គេក្បត់មុខ?', // 11 chars <= 20
    2: 'អ្នកកុំមកនិយាយផ្តេសផ្តាសនៅទីនេះទៀតណា!', // <= 57.6 chars in 2.0s
  });
  assert.equal(okRes.passed, true);
  assert.deepEqual(okRes.failedCueIndices, []);
});

test('B-2/B-3/B-4/B-5) Prompts enforce pronoun direction, no invented pronouns, 14-item idiom glossary, split-sentence rule, and neighbor KM in repair prompt', () => {
  const sysZh = getDubbingSystemInstruction('zh');
  const sysEn = getDubbingSystemInstruction('en');
  const chunkZh = buildChunkTranslatePrompt({
    storyProfile: { storyTitleKm: 'តេស្ត', primaryGenre: 'modern_drama' },
    items: [{ index: 1, durationSec: 1.4, srcText: '你的未婚夫都不在乎' }],
    sourceLanguage: 'zh',
  });
  const chunkEn = buildChunkTranslatePrompt({
    storyProfile: { storyTitleKm: 'Test', primaryGenre: 'modern_drama' },
    items: [{ index: 1, durationSec: 1.4, srcText: 'Does your fiance not care?' }],
    sourceLanguage: 'en',
  });

  // B-2: Pronoun direction + bad/good example
  for (const txt of [sysZh, sysEn, chunkZh, chunkEn]) {
    assert.match(txt, /PRONOUN DIRECTION/);
    assert.match(txt, /ឲ្យខ្ញុំស្រឡាញ់បងមែន\?/);
  }
  assert.match(sysZh, /我 = the SPEAKER, 你 = the LISTENER/);
  assert.match(sysEn, /"I" = the SPEAKER, "you" = the LISTENER/);

  // B-3: No invented បង/អូន/ឯង unless cast sheet locks the pair
  for (const txt of [sysZh, sysEn, chunkZh, chunkEn]) {
    assert.match(txt, /NEVER invent .*បង\/អូន\/ឯង/);
    assert.match(txt, /ខ្ញុំ\/អ្នក\/គាត់\/នាង/);
  }
  assert.equal(sysZh.includes('ALWAYS use បង / អូន'), false);
  assert.equal(sysEn.includes('ALWAYS use បង / អូន'), false);
  assert.match(sysZh, /only when the cast sheet locks that pair/i);

  // B-4: All 14 idioms in ZH system + chunk reminder
  const idioms14 = [
    '戴绿帽子=ត្រូវគេក្បត់',
    '普信=ជឿជាក់ខ្លួនឯងពេក',
    '厚颜无耻=មុខក្រាស់',
    '脑子有毛病=ឆ្កួត',
    '吃醋=ប្រច័ណ្ឌ',
    '心疼=អាណិតឈឺចិត្តជំនួស',
    '撒娇=ធ្វើឫកគួរឲ្យស្រឡាញ់',
    '傲娇=រឹងមាត់ទន់ចិត្ត',
    '绿茶=ស្រីក្លែងធ្វើស្លូត',
    '渣男=ប្រុសថោកទាប',
    '白莲花=ស្រីធ្វើខ្លួនស្អាតស្អំ',
    '打脸=ធ្វើឲ្យខ្មាសមុខ',
    '逆袭=ងើបឡើងវិញឈ្នះគេ',
    '宠妻=តាមចិត្តប្រពន្ធខ្លាំង',
  ];
  for (const entry of idioms14) {
    assert.ok(sysZh.includes(entry), `sysZh missing idiom ${entry}`);
    assert.ok(chunkZh.includes(entry), `chunkZh missing idiom ${entry}`);
  }

  // B-5: Split-sentence rule + repair prompt neighbor KM & durations
  for (const txt of [sysZh, sysEn, chunkZh, chunkEn]) {
    assert.match(txt, /1\.4s.*0\.4s/);
    assert.match(txt, /សូម្បីគូដណ្តឹងនាង \+ គេក្បត់មុខក៏មិនខ្វល់\?/);
  }
  const repairPrompt = buildRepairCuesPrompt({
    storyProfile: { storyTitleKm: 'តេស្ត', primaryGenre: 'modern_drama' },
    repairItems: [
      {
        index: 2,
        durationSec: 0.4,
        prevSrc: '你的未婚夫都不在乎',
        prevKm: 'សូម្បីគូដណ្តឹងនាង',
        prevDurationSec: 1.4,
        srcText: '当面戴绿帽子的吗',
        nextSrc: '快走吧',
        nextKm: 'ទៅឲ្យលឿនទៅ',
        nextDurationSec: 1.0,
        oldKm: 'ដាក់មួកបៃតងនៅមុខគេមែនទេនាងអ្ហា',
        reasons: ['LIP_SYNC_LONG'],
      },
    ],
    sourceLanguage: 'zh',
  });
  assert.match(repairPrompt, /Cue #2 \(0\.40s, HARD MAX 6 Khmer chars\)/);
  assert.match(repairPrompt, /Prev \(1\.40s\): 你的未婚夫都不在乎/);
  assert.match(repairPrompt, /Prev KM \(1\.40s\): សូម្បីគូដណ្តឹងនាង/);
  assert.match(repairPrompt, /Next \(1\.00s\): 快走吧/);
  assert.match(repairPrompt, /Next KM \(1\.00s\): ទៅឲ្យលឿនទៅ/);
  assert.match(repairPrompt, /redistribute Khmer words proportional to the cue durations/);

  // Backwards compatibility when optional neighbor KM/duration fields are omitted
  const legacyRepairPrompt = buildRepairCuesPrompt({
    storyProfile: { storyTitleKm: 'តេស្ត', primaryGenre: 'modern_drama' },
    repairItems: [{ index: 1, durationSec: 1.5, srcText: '你好', oldKm: 'hello', reasons: ['DISALLOWED_LATIN'] }],
    sourceLanguage: 'zh',
  });
  assert.match(legacyRepairPrompt, /Cue #1 \(1\.50s, HARD MAX 20 Khmer chars\)/);
  assert.equal(legacyRepairPrompt.includes('Prev KM'), false);
});

test('B-6) completed_with_warnings writes .km.srt with remainingErrorCues and resume jumps straight to repair', async () => {
  resetAiCallerState();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-cww-resume-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');

  try {
    const firstRunClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          if (text.includes('castVoiceSheet')) {
            return {
              text: JSON.stringify({
                storySlugEn: 'WarnResumeDemo',
                storyTitleKm: 'តេស្ត Resume',
                primaryGenre: 'modern_drama',
                summaryKm: 'តេស្ត',
                actingStyleNotes: 'ធម្មជាតិ',
                castVoiceSheet: [],
                lockedGlossary: [],
                asrHomophones: [],
              }),
            };
          }
          if (text.includes('REPAIR ONLY THE LISTED CUES')) {
            // Still fails cue 2 during initial run
            return { text: JSON.stringify({ translations: { '2': 'bad english leak' } }) };
          }
          return {
            text: JSON.stringify({
              translations: {
                '1': 'នាងបើកភ្នែកតែម្ខាងធ្វើអី?',
                '2': 'bad english leak',
                '3': 'បើកភ្នែកម្ខាងទៀតមក!',
                '4': 'លោកស្រី នាងឌឺខ្ញុំហើយ!',
              },
            }),
          };
        },
      },
    };

    const { job, donePromise } = startSrtTranslationJob(
      {
        primarySrtContent: SAMPLE_ZH_SRT,
        primaryFileName: 'warn_resume.zh.srt',
        provider: 'auto',
      },
      { jobsDir, outputDir, mockClient: firstRunClient }
    );
    await donePromise;

    const warnJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(warnJob.status, 'completed_with_warnings');
    assert.equal(warnJob.canResume, true);
    assert.equal(warnJob.qualityGateFailed, true);
    assert.deepEqual(warnJob.remainingErrorCues, [2]);
    assert.deepEqual(warnJob.verificationReport.failedCueIndices, [2]);
    const outPath = path.join(outputDir, warnJob.outputFileName);
    assert.equal(fs.existsSync(outPath), true);

    // Resume: must NOT re-run Stage 1 or Stage 2; must jump straight to Stage 3 repair with Prev KM / Next KM
    const resumePrompts = [];
    const repairOnlyClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          resumePrompts.push(text);
          assert.equal(text.includes('castVoiceSheet'), false, 'Resume must not re-run Stage 1');
          assert.equal(text.includes('TRANSLATE EVERY SINGLE CUE BELOW'), false, 'Resume must skip Stage 2 when all cues exist');
          assert.match(text, /Prev KM/);
          assert.match(text, /Next KM/);
          return { text: JSON.stringify({ translations: { '2': 'ឌឺខ្ញុំមែនហ្អេ?!' } }) };
        },
      },
    };

    const resumed = resumeSrtTranslationJob(job.id, {}, { jobsDir, outputDir, mockClient: repairOnlyClient });
    await resumed.donePromise;

    assert.equal(resumePrompts.length, 1);
    const fixedJob = getSrtTranslationJob(job.id, jobsDir);
    assert.equal(fixedJob.status, 'completed');
    assert.equal(fixedJob.qualityGateFailed, false);
    assert.deepEqual(fixedJob.remainingErrorCues, []);
    assert.equal(fixedJob.canResume, false);
    assert.equal(fixedJob.verificationReport.passed, true);
    const finalSrt = fs.readFileSync(outPath, 'utf8');
    assert.match(finalSrt, /ឌឺខ្ញុំមែនហ្អេ\?!/);
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('B-7a) English title leak (General NOT whitelisted from glossary km) and profile scrubbing', async () => {
  // Real translationQuality.js + verifyTranslatedCues check
  const cues = [
    { index: 1, start: '00:00:00,000', end: '00:00:02,000', durationSec: 2.0, text: '将军来了' },
    { index: 2, start: '00:00:02,100', end: '00:00:04,100', durationSec: 2.0, text: '去樊楼吃饭' },
  ];
  const storyProfile = {
    lockedGlossary: [
      { zh: '将军', km: 'General' },
      { zh: '樊楼', km: 'ហាង Fanlou' },
    ],
  };

  const leaked = verifyTranslatedCues(
    cues,
    { 1: 'General មកដល់ហើយ!', 2: 'ទៅញ៉ាំបាយនៅ ហាង Fanlou។' },
    { storyProfile, sourceLanguage: 'zh' }
  );
  assert.equal(leaked.passed, false);
  assert.ok(leaked.errors.some((e) => e.cue === 1 && e.code === 'DISALLOWED_LATIN'));
  assert.deepEqual(leaked.failedCueIndices, [1]);

  const clean = verifyTranslatedCues(
    cues,
    { 1: 'លោកមេទ័ពមកដល់ហើយ!', 2: 'ទៅញ៉ាំបាយនៅ ហាង Fanlou។' },
    { storyProfile, sourceLanguage: 'zh' }
  );
  assert.equal(clean.passed, true);

  // Profile scrubbing on fresh Stage 1 output
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srt-scrub-profile-'));
  const jobsDir = path.join(tmpRoot, 'jobs');
  const outputDir = path.join(tmpRoot, 'SRT-KHMER');
  try {
    const mockClient = {
      models: {
        async generateContent({ contents }) {
          const text = String(contents || '');
          if (text.includes('castVoiceSheet')) {
            return {
              text: JSON.stringify({
                storySlugEn: 'ScrubTest',
                storyTitleKm: 'តេស្ត',
                primaryGenre: 'historical',
                summaryKm: 'តេស្ត',
                actingStyleNotes: "Use harsh pronouns and vulgar swearing, អញ/អ្ហែង ចុយ, General's daughter",
                castVoiceSheet: [
                  {
                    zhName: '杜英蓉',
                    pinyinName: 'Du Yingrong',
                    gender: 'female',
                    role: "General's daughter",
                    tone: 'Sharp, no vulgar swearing',
                    pronounRule: 'Uses អញ and អ្ហែង with bullies',
                  },
                ],
                lockedGlossary: [],
                asrHomophones: [],
              }),
            };
          }
          return {
            text: JSON.stringify({
              translations: {
                '1': 'Du Yingrong បើកភ្នែកធ្វើអី?',
                '2': 'ឌឺខ្ញុំមែនហ្អេ?!',
                '3': 'បើកភ្នែកម្ខាងទៀតមក!',
                '4': 'លោកស្រី នាងឌឺខ្ញុំហើយ!',
              },
            }),
          };
        },
      },
    };
    const { job, donePromise } = startSrtTranslationJob(
      { primarySrtContent: SAMPLE_ZH_SRT, primaryFileName: 'scrub.zh.srt', provider: 'auto' },
      { jobsDir, outputDir, mockClient }
    );
    await donePromise;
    const done = getSrtTranslationJob(job.id, jobsDir);
    const notes = done.storyProfile.actingStyleNotes;
    const cast0 = done.storyProfile.castVoiceSheet[0];
    assert.equal(/អញ|អ្ហែង|ចុយ|vulgar swearing|harsh pronouns|\bGeneral\b|\bdaughter\b/i.test(notes), false, `Unscrubbed notes: ${notes}`);
    assert.match(notes, /neutral pronouns/);
    assert.match(notes, /viewer-friendly tone/);
    assert.match(notes, /មេទ័ព/);
    assert.match(notes, /កូនស្រី/);
    assert.equal(/\bGeneral\b|\bdaughter\b/i.test(cast0.role), false, `Unscrubbed role: ${cast0.role}`);
    assert.match(cast0.role, /មេទ័ព/);
    assert.match(cast0.role, /កូនស្រី/);
    assert.equal(/អញ|អ្ហែង/.test(cast0.pronounRule), false, `Unscrubbed pronounRule: ${cast0.pronounRule}`);
    assert.match(cast0.pronounRule, /ខ្ញុំ/);
    assert.match(cast0.pronounRule, /អ្នក/);
  } finally {
    resetAiCallerState();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('B-7b) 503/504/ETIMEDOUT/JSON-body error detection (1 attempt per model) and 900s non-daily cooldown cap', async () => {
  const errorFactories = [
    () => Object.assign(new Error('Service unavailable'), { code: 503 }),
    () => {
      const cause = Object.assign(new Error('Gateway timeout'), { status: 504 });
      return Object.assign(new Error('Upstream failed'), { cause });
    },
    () => new Error('{"error":{"code":503,"message":"Model overloaded"}}'),
    () => Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    () => new Error('{"error":{"code":429,"message":"Rate limited"}}'),
  ];

  for (const makeErr of errorFactories) {
    resetAiCallerState();
    const callsByModel = { 'model-fail': 0, 'model-ok': 0 };
    const client = {
      models: {
        async generateContent({ model }) {
          callsByModel[model] = (callsByModel[model] || 0) + 1;
          if (model === 'model-fail') throw makeErr();
          return { text: JSON.stringify({ ok: true }) };
        },
      },
    };
    const res = await callAiJsonWithCascade({
      prompt: 'test',
      mockPlan: [{ provider: 'gemini', client, models: ['model-fail', 'model-ok'] }],
    });
    assert.equal(res.model, 'model-ok');
    assert.equal(callsByModel['model-fail'], 1, 'Failing model must get exactly 1 attempt before cooldown');
    assert.equal(callsByModel['model-ok'], 1);
    const snap = getAiCallerStateSnapshot();
    const cooled = snap.modelCooldowns['gemini:model-fail'];
    assert.ok(cooled && cooled.until > Date.now(), 'Failing model must be recorded in modelCooldowns');
  }

  // Cooldown cap: non-daily retryAfterSec=7200 capped at 900s
  resetAiCallerState();
  const capClient = {
    models: {
      async generateContent({ model }) {
        if (model === 'model-capped') {
          const err = new Error('429 Too Many Requests');
          err.status = 429;
          err.retryAfterSec = 7200;
          throw err;
        }
        return { text: JSON.stringify({ ok: true }) };
      },
    },
  };
  await callAiJsonWithCascade({
    prompt: 'test',
    mockPlan: [{ provider: 'gemini', client: capClient, models: ['model-capped', 'model-ok'] }],
  });
  const capEntry = getAiCallerStateSnapshot().modelCooldowns['gemini:model-capped'];
  assert.ok(capEntry, 'Expected cooldown entry for model-capped');
  assert.equal(capEntry.retryAfterSec, 900);
  assert.equal(capEntry.isDaily, false);

  // Daily-exhausted cooldown is NOT capped at 900s
  resetAiCallerState();
  const dailyClient = {
    models: {
      async generateContent({ model }) {
        if (model === 'model-daily') {
          const err = new Error('429 Daily RPD exhausted');
          err.status = 429;
          err.allKeysDailyExhausted = true;
          err.retryAfterSec = 7200;
          throw err;
        }
        return { text: JSON.stringify({ ok: true }) };
      },
    },
  };
  await callAiJsonWithCascade({
    prompt: 'test',
    mockPlan: [{ provider: 'gemini', client: dailyClient, models: ['model-daily', 'model-ok'] }],
  });
  const dailyEntry = getAiCallerStateSnapshot().modelCooldowns['gemini:model-daily'];
  assert.ok(dailyEntry, 'Expected cooldown entry for model-daily');
  assert.ok(dailyEntry.retryAfterSec > 900 && dailyEntry.retryAfterSec >= 3600, `Expected daily cooldown > 900s, got ${dailyEntry.retryAfterSec}`);
  assert.equal(dailyEntry.isDaily, true);
  resetAiCallerState();
});

test('Step 1 model order is Flash-first / Lite-last; other tasks keep their order', () => {
  const lite = STEP1_TRANSLATION_CASCADE_MODELS.filter(isFlashLiteModel);
  const flash = STEP1_TRANSLATION_CASCADE_MODELS.filter((m) => !isFlashLiteModel(m));
  assert.equal(STEP1_TRANSLATION_CASCADE_MODELS[0], 'gemini-3.5-flash', 'gemini-3.5-flash must lead Step 1');
  assert.deepEqual(flash, TRANSLATION_CASCADE_MODELS, 'strong Flash models keep their existing catalog order');
  assert.deepEqual(lite, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest']);
  assert.deepEqual(
    STEP1_TRANSLATION_CASCADE_MODELS.slice(-lite.length),
    lite,
    'every Flash-Lite model must sit after all strong Flash models'
  );
  assert.equal(STEP1_TRANSLATION_CASCADE_MODELS.length, DUBBING_CASCADE_MODELS.length);

  // Other tasks unchanged: default dubbing cascade (OCR/ASR etc.) still starts with Lite, vision keeps its order,
  // translation-only list (cast sheet / story profile) still has zero Lite models.
  assert.equal(DUBBING_CASCADE_MODELS[0], 'gemini-3.5-flash-lite');
  assert.deepEqual(VISION_CASCADE_MODELS.slice(0, 2), ['gemini-3.5-flash-lite', 'gemini-3.8-flash']);
  assert.equal(TRANSLATION_CASCADE_MODELS.some(isFlashLiteModel), false);

  // "Use First" pin goes first, everything else keeps Flash-first / Lite-last
  const pinned = orderStep1TranslationModels('gemini-3.7-flash');
  assert.equal(pinned[0], 'gemini-3.7-flash');
  assert.deepEqual(pinned.slice(1), STEP1_TRANSLATION_CASCADE_MODELS.filter((m) => m !== 'gemini-3.7-flash'));
  assert.deepEqual(orderStep1TranslationModels('auto'), STEP1_TRANSLATION_CASCADE_MODELS);
  assert.deepEqual(orderStep1TranslationModels('not-a-model'), STEP1_TRANSLATION_CASCADE_MODELS);
});

test('resolveGeminiModelsForTask: Step 1 is Flash-first with Lite last, other tasks have no Lite', () => {
  const prevPref = geminiQuotaTracker.settings.preferredModel;
  geminiQuotaTracker.settings.preferredModel = 'auto';
  try {
    const step1 = resolveGeminiModelsForTask(STEP1_TRANSLATION_TASK, null);
    assert.equal(step1[0], 'gemini-3.5-flash');
    assert.deepEqual(step1, STEP1_TRANSLATION_CASCADE_MODELS);

    const other = resolveGeminiModelsForTask(null, null);
    assert.deepEqual(other, TRANSLATION_CASCADE_MODELS, 'non-Step-1 tasks keep the existing strong-Flash-only list');
    assert.equal(other.some(isFlashLiteModel), false);

    // UI "Use First" pin (tracker preferredModel) is honored for Step 1 only
    geminiQuotaTracker.settings.preferredModel = 'gemini-3.6-flash';
    assert.equal(resolveGeminiModelsForTask(STEP1_TRANSLATION_TASK, null)[0], 'gemini-3.6-flash');
    assert.equal(resolveGeminiModelsForTask(null, null)[0], 'gemini-3.5-flash');
    // explicit request model wins over the UI pin
    assert.equal(resolveGeminiModelsForTask(STEP1_TRANSLATION_TASK, 'gemini-3.8-flash')[0], 'gemini-3.8-flash');
  } finally {
    geminiQuotaTracker.settings.preferredModel = prevPref;
  }
});

test('Step 1 cascade: Flash serves first, Lite engages only when Flash models are in 429 cooldown', async () => {
  resetAiCallerState();
  const calls = [];
  const healthy = {
    models: {
      async generateContent({ model }) {
        calls.push(model);
        return { text: JSON.stringify({ translations: { 1: 'ok' } }) };
      },
    },
  };
  const okRes = await callAiJsonWithCascade({
    prompt: 'test',
    task: STEP1_TRANSLATION_TASK,
    mockPlan: [{ provider: 'gemini', client: healthy, models: [...STEP1_TRANSLATION_CASCADE_MODELS] }],
  });
  assert.equal(okRes.model, 'gemini-3.5-flash');
  assert.deepEqual(calls, ['gemini-3.5-flash'], 'Lite models must never run while Flash is healthy');

  resetAiCallerState();
  const flashDownCalls = [];
  const flashDown = {
    models: {
      async generateContent({ model }) {
        flashDownCalls.push(model);
        if (!isFlashLiteModel(model)) {
          const err = new Error('429 RESOURCE_EXHAUSTED');
          err.status = 429;
          throw err;
        }
        return { text: JSON.stringify({ translations: { 1: 'ok' } }) };
      },
    },
  };
  const fallbackRes = await callAiJsonWithCascade({
    prompt: 'test',
    task: STEP1_TRANSLATION_TASK,
    mockPlan: [{ provider: 'gemini', client: flashDown, models: [...STEP1_TRANSLATION_CASCADE_MODELS] }],
  });
  assert.equal(fallbackRes.model, 'gemini-3.5-flash-lite', 'Lite fallback must engage when every Flash model is 429');
  const firstLiteIdx = flashDownCalls.findIndex(isFlashLiteModel);
  assert.ok(firstLiteIdx > 0);
  assert.equal(flashDownCalls.slice(0, firstLiteIdx).every((m) => !isFlashLiteModel(m)), true, 'all Flash models tried before the first Lite');
  assert.deepEqual(flashDownCalls.slice(0, firstLiteIdx), TRANSLATION_CASCADE_MODELS);
  const snap = getAiCallerStateSnapshot();
  assert.ok(snap.modelCooldowns['gemini:gemini-3.5-flash'], 'Flash 429 is recorded in the shared cooldown map');
  resetAiCallerState();
});

test('GeminiQuotaTracker.prioritizeAvailableModels liteLast promotes Lite only after strong Flash; default stays Lite-first', () => {
  const k1 = 'AIzaSyStep1LiteLast_1111';
  const k2 = 'AIzaSyStep1LiteLast_2222';
  const t0 = Date.UTC(2026, 10, 10, 12, 0, 0);
  const tracker = new GeminiQuotaTracker({ persistEnabled: false, now: t0 });
  const list = [...STEP1_TRANSLATION_CASCADE_MODELS];

  assert.deepEqual(
    tracker.prioritizeAvailableModels(list, [k1, k2], t0, { liteLast: true }),
    list,
    'all ready: Flash first, Lite last'
  );
  const defaultOrder = tracker.prioritizeAvailableModels(list, [k1, k2], t0);
  assert.equal(isFlashLiteModel(defaultOrder[0]), true, 'default behavior for other tasks is unchanged (Lite first)');

  const pinned = tracker.prioritizeAvailableModels(list, [k1, k2], t0, { liteLast: true, pinnedModel: 'gemini-3.7-flash' });
  assert.equal(pinned[0], 'gemini-3.7-flash');
  assert.equal(isFlashLiteModel(pinned[pinned.length - 1]), true);

  // Exhaust every strong Flash model on both keys: ready Lite models must move ahead of exhausted Flash.
  for (const model of TRANSLATION_CASCADE_MODELS) {
    for (const k of [k1, k2]) {
      tracker.recordRateLimit(
        k,
        { status: 429, message: 'Quota exceeded for GenerateRequestsPerDayPerProjectPerModel-FreeTier' },
        { model, now: t0 }
      );
    }
  }
  const exhausted = tracker.prioritizeAvailableModels(list, [k1, k2], t0 + 1000, { liteLast: true });
  assert.deepEqual(
    exhausted.slice(0, 3).sort(),
    ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'],
    'Lite fallback engages when all Flash models are quota-exhausted'
  );
  assert.deepEqual(exhausted.slice(3).sort(), [...TRANSLATION_CASCADE_MODELS].sort());
});

test('retranslateBatchDialogues (batch Step 1) tries gemini-3.5-flash first and only falls to Lite after all Flash fail', async () => {
  const prevPrioritize = geminiQuotaTracker.prioritizeAvailableModels;
  const prevPref = geminiQuotaTracker.settings.preferredModel;
  geminiQuotaTracker.prioritizeAvailableModels = (candidates) => candidates;
  geminiQuotaTracker.settings.preferredModel = 'auto';
  const cue = () => [{ id: 1, originalChineseText: '你和小川那么好', startSec: 0, endSec: 2.5 }];
  const okText = JSON.stringify([{ id: 1, khmerText: 'អ្នកជាមួយ Xiao Chuan ល្អនឹងគ្នាណាស់' }]);
  try {
    const healthyModels = [];
    const healthyClient = {
      models: {
        generateContent: async ({ model }) => {
          healthyModels.push(model);
          return { text: okText };
        },
      },
    };
    const updated = await retranslateBatchDialogues(cue(), null, { aiClient: healthyClient, timeoutMs: 2000 });
    assert.deepEqual(healthyModels, ['gemini-3.5-flash'], 'first call must go to gemini-3.5-flash, never Lite');
    assert.equal(updated[0].khmerText, 'អ្នកជាមួយ Xiao Chuan ល្អនឹងគ្នាណាស់');

    const downModels = [];
    const downClient = {
      models: {
        generateContent: async ({ model }) => {
          downModels.push(model);
          if (!isFlashLiteModel(model)) {
            const err = new Error('models/' + model + ' not found');
            err.status = 404;
            throw err;
          }
          return { text: okText };
        },
      },
    };
    await retranslateBatchDialogues(cue(), null, { aiClient: downClient, timeoutMs: 2000 });
    assert.deepEqual(downModels.slice(0, TRANSLATION_CASCADE_MODELS.length), TRANSLATION_CASCADE_MODELS);
    assert.equal(downModels[TRANSLATION_CASCADE_MODELS.length], 'gemini-3.5-flash-lite', 'Lite engages only after every Flash model failed');
    assert.equal(downModels.length, TRANSLATION_CASCADE_MODELS.length + 1);
  } finally {
    geminiQuotaTracker.prioritizeAvailableModels = prevPrioritize;
    geminiQuotaTracker.settings.preferredModel = prevPref;
  }
});

test('Step 1 prompts carry the SOURCE NAME WINS rule and the 小川 regression example (zh/en/mixed/chunk/repair)', () => {
  for (const lang of ['zh', 'en', 'mixed']) {
    const sys = getDubbingSystemInstruction(lang);
    assert.match(sys, /SOURCE NAME WINS OVER CAST SHEET/, `${lang} system prompt`);
    assert.match(sys, /name written in the source cue is the truth/i);
    assert.match(sys, /NEVER substitute a different character's name/);
    assert.ok(sys.includes('你和小川那么好'), `${lang} regression source line`);
    assert.ok(sys.includes('អ្នកជាមួយ Xiao Chuan ល្អនឹងគ្នាណាស់'), `${lang} regression output`);
    assert.ok(sys.includes('អូនជាមួយ Lin Chuan'), `${lang} must show the BAD example`);
    assert.match(sys, /romanize it consistently and keep that exact spelling/);
  }
  const profile = { castVoiceSheet: [{ sourceName: '林川', displayName: 'Lin Chuan', gender: 'male' }] };
  for (const lang of ['zh', 'en']) {
    const chunk = buildChunkTranslatePrompt({
      storyProfile: profile,
      items: [{ index: 1, durationSec: 1.5, srcText: '你和小川那么好' }],
      sourceLanguage: lang,
    });
    assert.match(chunk, /SOURCE NAME WINS OVER CAST SHEET/, `${lang} chunk prompt`);
    assert.ok(chunk.includes('Xiao Chuan'));
    const repair = buildRepairCuesPrompt({
      storyProfile: profile,
      repairItems: [{ index: 1, durationSec: 1.5, srcText: '你和小川那么好', oldKm: 'អូនជាមួយ Lin Chuan', reasons: ['CAST_NAME_MISMATCH'] }],
      sourceLanguage: lang,
    });
    assert.match(repair, /SOURCE NAME WINS OVER CAST SHEET/, `${lang} repair prompt`);
    assert.ok(repair.includes('Xiao Chuan'));
  }
});

test('verifyTranslatedCues flags a different cast name (小川 source + Lin Chuan output) and passes Xiao Chuan', () => {
  const storyProfile = {
    castVoiceSheet: [
      { sourceName: '林川', displayName: 'Lin Chuan', zhName: '林川', pinyinName: 'Lin Chuan', gender: 'male' },
      { sourceName: '小川', displayName: 'Xiao Chuan', zhName: '小川', pinyinName: 'Xiao Chuan', gender: 'male' },
    ],
    lockedGlossary: [],
  };
  const srcCues = [{ index: 1, text: '你和小川那么好', durationSec: 2.0, timing: '00:00:00,000 --> 00:00:02,000' }];

  const bad = verifyTranslatedCues(srcCues, { 1: 'អូនជាមួយ Lin Chuan ល្អនឹងគ្នាខ្លាំងណាស់' }, { sourceLanguage: 'zh', storyProfile });
  assert.equal(bad.passed, false);
  const mismatch = bad.errors.find((e) => e.code === 'CAST_NAME_MISMATCH');
  assert.ok(mismatch, 'CAST_NAME_MISMATCH error expected');
  assert.equal(mismatch.cue, 1);
  assert.match(mismatch.detail, /Xiao Chuan/);
  assert.match(mismatch.detail, /Lin Chuan/);
  assert.deepEqual(bad.failedCueIndices, [1], 'flagged cue is queued for auto-repair');

  const good = verifyTranslatedCues(srcCues, { 1: 'អ្នកជាមួយ Xiao Chuan ល្អនឹងគ្នាណាស់' }, { sourceLanguage: 'zh', storyProfile });
  assert.equal(good.errors.some((e) => e.code === 'CAST_NAME_MISMATCH'), false);
  assert.equal(good.passed, true, JSON.stringify(good.errors));

  // Conservative: 林川 in source + Lin Chuan in output is correct
  const lin = verifyTranslatedCues(
    [{ index: 1, text: '林川你来了', durationSec: 2.0, timing: '00:00:00,000 --> 00:00:02,000' }],
    { 1: 'Lin Chuan អ្នកមកហើយ' },
    { sourceLanguage: 'zh', storyProfile }
  );
  assert.equal(lin.errors.some((e) => e.code === 'CAST_NAME_MISMATCH'), false);

  // Conservative: source has no cast name => never flagged, even if output uses another cast name
  const noName = verifyTranslatedCues(
    [{ index: 1, text: '你来了', durationSec: 2.0, timing: '00:00:00,000 --> 00:00:02,000' }],
    { 1: 'Lin Chuan អ្នកមកហើយ' },
    { sourceLanguage: 'zh', storyProfile }
  );
  assert.equal(noName.errors.some((e) => e.code === 'CAST_NAME_MISMATCH'), false);

  // Conservative: source name 小川 is NOT in the cast list => no flag (only both-in-cast-list mismatches are flagged)
  const onlyLin = { castVoiceSheet: [{ sourceName: '林川', displayName: 'Lin Chuan', zhName: '林川', pinyinName: 'Lin Chuan' }] };
  const notInCast = verifyTranslatedCues(srcCues, { 1: 'អ្នកជាមួយ Lin Chuan ល្អនឹងគ្នាណាស់' }, { sourceLanguage: 'zh', storyProfile: onlyLin });
  assert.equal(notInCast.errors.some((e) => e.code === 'CAST_NAME_MISMATCH'), false);
});
