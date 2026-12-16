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
const { parseStrictJsonResponse } = require('../services/srtTranslator/srtTranslatorAiCaller');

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
