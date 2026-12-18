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
} = require('../services/srtTranslator/srtTranslatorAiCaller');
const { GeminiQuotaTracker } = require('../services/geminiQuotaTracker');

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

test('quality-gate failure is terminal failed and does not write an output SRT', async () => {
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
    assert.equal(finalJob.status, 'failed');
    assert.equal(finalJob.stageCode, 'failed');
    assert.ok(finalJob.progress < 100);
    assert.equal(finalJob.verificationReport.passed, false);
    assert.equal(fs.existsSync(path.join(outputDir, finalJob.outputFileName)), false);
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
    translations[idx] = `ឃ្លាសាកល្បងទី ${idx} និយាយធម្មតា!`;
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
