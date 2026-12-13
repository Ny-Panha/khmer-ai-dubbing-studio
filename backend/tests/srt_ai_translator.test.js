'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  parseRawSrtCues,
  selectBestSourceSrt,
  sanitizeKhmerCueForTts,
  verifyTranslatedCues,
} = require('../services/srtTranslator/srtQualityVerifier');
const {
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
