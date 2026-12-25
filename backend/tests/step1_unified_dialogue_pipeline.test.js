'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  DIALOGUE_PROMPT_VERSION,
  SKILL_PREFIX,
  buildDialogueCue,
  buildSingleDialogueCue,
  buildDialoguePrompt,
  dialoguePromptContext,
} = require('../services/dialoguePrompt');
const {
  countKhmerChars,
  computeDialogueBudget,
  detectDialogueBookishIssues,
  hasRepeatedPronoun3Plus,
  repeatedWord,
  verifyDialogue,
  validateOptions,
} = require('../services/dialogueVerifier');
const {
  MUSE4AI_PROMPT_VERSION,
  MUSE4AI_MAX_PROMPT_CHARS,
  isMuse4AIGeminiFallbackEnabled,
  fitMuse4AIPrompt,
  planMuse4AIPrompts,
  runMuse4AITask,
  createSmartMuse4AIClient,
} = require('../services/muse4aiClientService');
const {
  generateModeSpecificScript,
} = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const {
  DEFAULT_TRANSLATION_CACHE_SCHEMA_VERSION,
  getTranslationCacheKey,
  computeKhmerSlotBudget,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const {
  translateAndValidateKhmer,
} = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');
const {
  retranslateSingleDialogue,
  retranslateBatchDialogues,
} = require('../services/geminiService');
const {
  runRepairBrokenSegmentsJob,
} = require('../services/repairBrokenService');
const { GENERATION_MODES } = require('../services/pipeline/pipelineTypes');
const { ProductionJobQueue, JOB_STATUS } = require('../services/pipeline/productionJobQueue');

const EXPECTED_PREFIX = 'Use skill khmer_dubbing_translation. Translate the real feeling, not word count.';
const EXPECTED_VERSION = 'v18_shared_feeling_context';

function captureConsoleLogs(fn) {
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => {
    logs.push(args.map((a) => String(a)).join(' '));
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = origLog;
    })
    .then((result) => ({ result, logs }));
}

function make12CueScene() {
  const cnLines = [
    '你终于来了',
    '我等你好久了',
    '路上堵车了',
    '别解释了',
    '快坐下吧',
    '你你你想干嘛',
    '我只是想帮你',
    '真的吗',
    '当然是真的',
    '好吧我相信你',
    '那我们走吧',
    '等等我拿包',
  ];
  const khDrafts = [
    'ទីបំផុតឯងមកដល់ហើយ',
    'ខ្ញុំចាំឯងយូរហើយ',
    'ផ្លូវស្ទះចរាចរណ៍',
    'កុំបកស្រាយអី',
    'ឆាប់អង្គុយចុះ',
    'ឯងឯងឯងឯងចង់ធ្វើអី',
    'ខ្ញុំគ្រាន់តែចង់ជួយឯង',
    'ពិតមែនហ្អេ?',
    'ពិតប្រាកដណាស់',
    'បាន ខ្ញុំជឿឯង',
    'តោះពួកយើងទៅ',
    'ចាំបន្តិចខ្ញុំយកកាបូប',
  ];
  return cnLines.map((cn, idx) => ({
    id: idx + 1,
    segmentId: idx + 1,
    sourceCueId: `cue_${idx + 1}`,
    startSec: idx * 2,
    endSec: idx * 2 + 2,
    duration: 2.0,
    originalChineseText: cn,
    chineseText: cn,
    khmerTranslatedText: khDrafts[idx],
    khmerText: khDrafts[idx],
    speaker: idx % 2 === 0 ? 'Lin Feng' : 'Su Mei',
    speakerId: idx % 2 === 0 ? 'spk_lin' : 'spk_su',
    voiceGender: idx % 2 === 0 ? 'male' : 'female',
    verifiedSpeakerGender: idx % 2 === 0 ? 'male' : 'female',
    addressee: idx % 2 === 0 ? 'Su Mei' : 'Lin Feng',
  }));
}

test('Req #1 & #2: One shared dialoguePrompt builder serves batch, repair, and single-line with exact prefix and full ±5/cast/genre/slot context', async () => {
  assert.equal(SKILL_PREFIX, EXPECTED_PREFIX);
  assert.equal(DIALOGUE_PROMPT_VERSION, EXPECTED_VERSION);
  assert.equal(MUSE4AI_PROMPT_VERSION, EXPECTED_VERSION);

  const rows = make12CueScene();
  const seriesGlossary = {
    characters: [
      { chineseName: '林峰', pinyinName: 'Lin Feng', gender: 'male' },
      { chineseName: '苏梅', pinyinName: 'Su Mei', gender: 'female' },
    ],
    relationships: [
      { from: 'Su Mei', to: 'Lin Feng', relationshipType: 'couple', selfKh: 'អូន', otherKh: 'បង', reverseSelfKh: 'បង', reverseOtherKh: 'អូន' },
    ],
  };
  const castRegistry = [
    { speakerId: 'spk_lin', name: 'Lin Feng', gender: 'male' },
    { speakerId: 'spk_su', name: 'Su Mei', gender: 'female' },
  ];

  // 1) Step 1 batch prompt via Stage 6 (mocked Muse4AI)
  const batchPrompts = [];
  const stage6Client = {
    isMuse4AI: true,
    employee: 'translator',
    models: {
      async generateContent({ contents }) {
        batchPrompts.push(String(contents[0] || ''));
        if (batchPrompts.length === 1) {
          return {
            text: JSON.stringify({
              segments: [
                { index: 6, segmentId: 6, sourceCueId: 'cue_6', speaker: 'Su Mei', gender: 'female', khmerText: 'ឯង ឯង ឯង ចង់ធ្វើអី?' },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            speaker: 'Su Mei',
            gender: 'female',
            khmerText: 'ឯង…ឯងចង់ធ្វើអី?',
          }),
        };
      },
    },
  };

  const stage6Out = await generateModeSpecificScript({
    mode: GENERATION_MODES.MODE_A_DIALOGUE,
    generationMode: GENERATION_MODES.FAST_OCR,
    reconciledSegments: rows,
    targetIndices: [5], // cue #6 (has 5 previous cues #1..#5 AND 5 next cues #7..#11)
    seriesGlossary,
    castRegistry,
    genre: 'modern',
    aiClient: stage6Client,
    modelName: 'muse4ai:@translator',
    useTranslationCache: false,
    force: true,
    retryDelayMs: 0,
  });

  assert.equal(batchPrompts.length, 2, 'Pass 1 + exactly 1 repair pass');
  assert.equal(stage6Out.scriptSegments[5].khmerText, 'ឯង…ឯងចង់ធ្វើអី?');
  assert.equal(stage6Out.scriptSegments[5].translationPromptVersion, EXPECTED_VERSION);

  // 2) Single-line បកប្រែ AI button via retranslateSingleDialogue (mocked Muse4AI)
  const singlePrompts = [];
  const singleClient = {
    isMuse4AI: true,
    employee: 'translator',
    models: {
      async generateContent({ contents }) {
        singlePrompts.push(String(contents[0] || ''));
        return {
          text: JSON.stringify({
            chinese: '你你你想干嘛',
            options: [
              { style: 'classical', text: 'ឯង…ឯងចង់ធ្វើអី?' },
              { style: 'compact', text: 'ឯង…ឯងរកធ្វើអី?' },
              { style: 'dramatic', text: 'ឯង…ឯងហ៊ានធ្វើអីហ្នឹង!' },
            ],
            note: '',
          }),
        };
      },
    },
  };

  const singleRes = await retranslateSingleDialogue('你你你想干嘛', null, {
    aiClient: singleClient,
    translationProvider: 'muse4ai',
    segmentIndex: 5,
    durationSec: 2.0,
    speaker: 'Su Mei',
    gender: 'female',
    verifiedSpeakerGender: 'female',
    addressee: 'Lin Feng',
    currentKhmer: 'ឯងឯងឯងឯងចង់ធ្វើអី',
    genre: 'modern',
    castRegistry,
    seriesGlossary,
    previousCues: rows.slice(0, 5),
    nextCues: rows.slice(6, 11),
  });

  assert.equal(singlePrompts.length, 1);
  assert.equal(singleRes.providerUsed, 'muse4ai');
  assert.equal(singleRes.promptVersion, EXPECTED_VERSION);
  assert.equal(singleRes.maxKhmerChars, 30);
  assert.equal(singleRes.maxKhmerWords, undefined);
  assert.equal(singleRes.options[0].text, 'ឯង…ឯងចង់ធ្វើអី?');

  // 3) Repair path via repairBrokenService -> Stage 6 (mocked Muse4AI)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step1-shared-repair-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  const seriesId = 'series_shared_repair';
  const episodeId = 'ep_1';
  const seriesDir = path.join(projectsDir, seriesId);
  fs.mkdirSync(path.join(seriesDir, 'episodes', episodeId, 'audio'), { recursive: true });
  const repairSegs = rows.map((r, i) => (i === 5 ? { ...r, khmerText: 'សន្ទនា', khmerTranslatedText: 'សន្ទនា' } : r));
  fs.writeFileSync(
    path.join(seriesDir, 'series.json'),
    JSON.stringify({
      id: seriesId,
      genre: 'modern',
      translationProvider: 'muse4ai',
      glossary: seriesGlossary,
      episodes: [{ id: episodeId, episodeNumber: 1, scriptData: { hasScript: true, segments: repairSegs } }],
    })
  );

  const repairPrompts = [];
  const repairClient = {
    isMuse4AI: true,
    employee: 'translator',
    models: {
      async generateContent({ contents }) {
        repairPrompts.push(String(contents[0] || ''));
        return {
          text: JSON.stringify({
            segments: [
              { index: 6, segmentId: 6, sourceCueId: 'cue_6', speaker: 'Su Mei', gender: 'female', khmerText: 'ឯង…ឯងចង់ធ្វើអី?' },
            ],
          }),
        };
      },
    },
  };

  try {
    const queue = new ProductionJobQueue({ maxConcurrency: 1, baseUploadsDir: tmpRoot });
    queue.workerHandler = async (job, signal) => runRepairBrokenSegmentsJob(job, {
      projectsDir,
      baseUploadsDir: tmpRoot,
      queue,
      signal,
      aiClient: repairClient,
    });
    const { jobData } = queue.enqueueJob({
      seriesId,
      episodeId,
      mode: 'repair_broken',
      totalSegments: 1,
      config: { isRepairBroken: true, repairText: true, repairVoice: false, skipTts: true, translationProvider: 'muse4ai' },
      baseUploadsDir: tmpRoot,
    });
    await new Promise((r) => setTimeout(r, 150));
    const done = queue.getJob(jobData.jobId);
    assert.equal(done.status, JOB_STATUS.COMPLETED);
    assert.equal(done.finalResult.textFixed, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  assert.equal(repairPrompts.length, 1);

  // Verify ALL THREE paths (batch, repair, single-line) share the exact prefix, v18 version, full ±5 context, speaker/gender/addressee/cast/genre/currentKhmer/slotSec, and ZERO maxKhmerWords
  for (const [label, prompt] of [
    ['batch', batchPrompts[0]],
    ['stage6_repair', batchPrompts[1]],
    ['single_line', singlePrompts[0]],
    ['repair_job', repairPrompts[0]],
  ]) {
    assert.ok(prompt.startsWith(EXPECTED_PREFIX), `${label}: must start with exact SKILL_PREFIX`);
    assert.ok(prompt.includes(EXPECTED_VERSION), `${label}: must carry v18 version`);
    assert.ok(prompt.includes('v17_spoken_khmer_dubbing_lexicon'), `${label}: must include v17 lexicon`);
    assert.ok(prompt.includes('GENRE: modern'), `${label}: must include genre`);
    assert.ok(prompt.includes('CAST:'), `${label}: must include cast roster`);
    assert.ok(prompt.includes('Su Mei'), `${label}: must include speaker`);
    assert.ok(prompt.includes('female'), `${label}: must include speaker gender`);
    assert.ok(prompt.includes('Lin Feng'), `${label}: must include addressee`);
    assert.ok(prompt.includes('"slotSec":2'), `${label}: must include slotSec`);
    assert.ok(prompt.includes('"maxKhmerChars":30'), `${label}: must include char budget from slotSec`);
    assert.ok(prompt.includes('"currentKhmer":'), `${label}: must include currentKhmer`);
    assert.ok(prompt.includes('Previous 5 + next 5 cues'), `${label}: must include ±5 cues header`);
    assert.ok(prompt.includes('你终于来了'), `${label}: must include prev-5 cue #1`);
    assert.ok(prompt.includes('快坐下吧'), `${label}: must include prev-1 cue #5`);
    assert.ok(prompt.includes('我只是想帮你'), `${label}: must include next+1 cue #7`);
    assert.ok(prompt.includes('那我们走吧'), `${label}: must include next+5 cue #11`);
    assert.equal(prompt.includes('maxKhmerWords'), false, `${label}: must NEVER contain maxKhmerWords`);
  }
});

test('Req #2 (Frontend ESM): dialogueTranslation.js builds full ±5/speaker/gender/addressee/cast/glossary/slotSec context and guards null/-1 index', async () => {
  const modUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/dialogueTranslation.js')
  ).href;
  const { buildDialogueContext, resolveDialogueSegmentIndex, dialogueSlot } = await import(modUrl);

  const rows = make12CueScene();
  const activeSeries = {
    genre: 'modern',
    translationProvider: 'muse4ai',
    glossary: {
      characters: [{ chineseName: '林峰', pinyinName: 'Lin Feng' }],
      terms: [{ term: '灵石', khmer: 'ថ្មវិញ្ញាណ' }],
      relationships: [{ from: 'Su Mei', to: 'Lin Feng', relationshipType: 'couple', selfKh: 'អូន', otherKh: 'បង' }],
    },
  };
  const activeEpisode = { id: 'ep_1', scriptData: { detectedGenre: 'modern', segments: rows } };

  const ctx = buildDialogueContext({
    activeSeries,
    activeEpisode,
    scriptData: activeEpisode.scriptData,
    segmentIndex: 5,
    targetSegment: rows[5],
  });
  assert.equal(ctx.speaker, 'Su Mei');
  assert.equal(ctx.gender, 'female');
  assert.equal(ctx.addressee, 'Lin Feng');
  assert.equal(ctx.durationSec, 2);
  assert.equal(ctx.maxKhmerChars, 30);
  assert.equal(ctx.genre, 'modern');
  assert.equal(ctx.translationProvider, 'muse4ai');
  assert.equal(ctx.previousCues.length, 5);
  assert.equal(ctx.nextCues.length, 5);
  assert.equal(ctx.previousCues[0].chineseText, '你终于来了');
  assert.equal(ctx.nextCues[4].chineseText, '那我们走吧');
  assert.ok(ctx.seriesGlossary.characters.length === 1);
  assert.equal(ctx.maxKhmerWords, undefined);

  // Stale -1 index or missing segments must never throw
  assert.equal(resolveDialogueSegmentIndex(rows, -1, rows[5]), 5);
  assert.equal(resolveDialogueSegmentIndex(null, -1, null), -1);
  assert.deepEqual(dialogueSlot(null, null), { startSec: 0, endSec: null, durationSec: 1.5, maxKhmerChars: 23 });
  const safeCtx = buildDialogueContext({
    activeSeries: null,
    activeEpisode: null,
    scriptData: null,
    segmentIndex: -1,
    targetSegment: { id: 9, originalChineseText: '快走', durationSec: 1.2 },
  });
  assert.equal(safeCtx.durationSec, 1.2);
  assert.equal(safeCtx.maxKhmerChars, 18);
  assert.deepEqual(safeCtx.previousCues, []);
  assert.deepEqual(safeCtx.nextCues, []);
});

test('Req #3: Stutter/feeling rules, multi-cue 30k splitting preserving ±5 cues & full rules, single-cue trim order, and hard 30k cap', async () => {
  const rows = make12CueScene();
  const hugeGlossary = '[SERIES CHARACTER GLOSSARY (LOCKED PINYIN)]: 林峰 -> "Lin Feng", ' +
    Array.from({ length: 300 }, (_, i) => `角色${i} -> "Role ${i}"`).join(', ');

  // 1) Multi-cue approaching 30k splits batch while preserving ±5 prev/next cues AND full rules (never degrades rules/context before splitting!)
  const ctx = dialoguePromptContext(rows, { effectiveGenre: 'modern' });
  const multiCues = rows.map((r, i) => buildDialogueCue(rows, i, 2.0, {
    extraPadding: 'x'.repeat(800),
  }));
  const plans = planMuse4AIPrompts({
    ...ctx,
    customGlossaryPrompt: hugeGlossary,
    dialoguePayload: multiCues,
  }, 'batch');
  assert.ok(plans.length >= 2, `Expected multi-cue batch >30k to split, got ${plans.length}`);
  assert.equal(plans.reduce((sum, p) => sum + p.cues.length, 0), multiCues.length);
  for (const slice of plans) {
    assert.ok(slice.promptChars <= MUSE4AI_MAX_PROMPT_CHARS, `Slice exceeded 30k: ${slice.promptChars}`);
    assert.ok(slice.prompt.startsWith(EXPECTED_PREFIX));
    assert.equal(slice.contextWindow, 5, 'Multi-cue split MUST preserve full ±5 neighbor context');
    assert.equal(slice.tight, false, 'Multi-cue split MUST preserve full rules');
    assert.ok(slice.prompt.includes('Previous 5 + next 5 cues'));
    assert.ok(slice.prompt.includes('CORE REGRESSION EXAMPLES'));
  }

  // 2) Single-cue degradation trims glossary -> context BEFORE rules (tight LAST), and never exceeds 30,000
  const baseSingle = {
    dialoguePayload: [buildSingleDialogueCue(rows[5], 2.0)],
    effectiveGenre: 'modern',
    genreGuidelines: 'modern title\n' + 'g'.repeat(400),
    customGlossaryPrompt: 'GLOSSARY_MARKER ' + 'z'.repeat(1200),
    relationshipSummary: 'REL_MARKER ' + 'r'.repeat(600),
    previousCues: rows.slice(0, 5),
    nextCues: rows.slice(6, 11),
  };
  const baseLen = buildDialoguePrompt(baseSingle).length;
  const overBy = (delta) => fitMuse4AIPrompt(
    { ...baseSingle, userDirection: 'd'.repeat(Math.max(1, 30000 - baseLen + delta)) },
    'single',
    { allowDegrade: true }
  );
  // Slightly over -> trims relations/glossary FIRST while keeping ±5 context and full rules
  const trimGlossaryOnly = overBy(300);
  assert.ok(trimGlossaryOnly.promptChars <= 30000);
  assert.equal(trimGlossaryOnly.prompt.includes('REL_MARKER'), false);
  assert.equal(trimGlossaryOnly.contextWindow, 5);
  assert.equal(trimGlossaryOnly.tight, false);
  // Much further over -> trims context BEFORE tight rules
  const trimContext = overBy(2600);
  assert.ok(trimContext.promptChars <= 30000);
  assert.ok(trimContext.contextWindow < 5);
  assert.equal(trimContext.tight, false);
  // Extreme over -> LAST RESORT tight: true still <= 30000
  const trimTight = overBy(4500);
  assert.ok(trimTight.promptChars <= 30000);
  assert.equal(trimTight.tight, true);

  // 3) Hard cap in runMuse4AITask: auto-prepends SKILL_PREFIX if missing AND blocks >30,000 before ANY HTTP send
  let fetchCalls = 0;
  const resOk = await runMuse4AITask({
    apiKey: 'msk_unit_prefix_check',
    prompt: 'ខ្មែរតេស្ត',
    skipHealthCheck: true,
    fetchImpl: async (_url, init) => {
      fetchCalls++;
      const body = JSON.parse(init.body);
      assert.ok(body.prompt.startsWith(EXPECTED_PREFIX), 'runMuse4AITask must guarantee exact SKILL_PREFIX');
      assert.ok(body.prompt.length <= 30000);
      return Response.json({ task: { id: 't1', status: 'done', result: { text: 'ok' } } });
    },
  });
  assert.equal(fetchCalls, 1);
  assert.equal(resOk.provider, 'muse4ai');
  assert.equal(resOk.employee, 'translator');
  assert.ok(resOk.promptChars > 0 && resOk.promptChars <= 30000);

  await assert.rejects(
    () => runMuse4AITask({
      apiKey: 'msk_unit_prefix_check',
      prompt: 'a'.repeat(30001),
      skipHealthCheck: true,
      fetchImpl: async () => {
        fetchCalls++;
        return Response.json({});
      },
    }),
    { code: 'MUSE4AI_PROMPT_TOO_LARGE', nonRetryable: true }
  );
  assert.equal(fetchCalls, 1, 'Never sends HTTP request when prompt > 30000');

  // 4) Stutter = feeling rules in verifier: 1 natural repeat passes, 3-5 repeats rejected, deleted stutter rejected, acting labels rejected
  const stutterCue = { sourceChineseToTranslate: '你你你你想干嘛', durationSec: 2.0 };
  assert.equal(verifyDialogue(stutterCue, 'ឯង…ឯងចង់ធ្វើអី?').ok, true, '1 natural Khmer stutter repeat with … must PASS');
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '别别别这样', durationSec: 1.5 }, 'កុំ…កុំធ្វើចឹង!').ok, true);
  assert.equal(verifyDialogue(stutterCue, 'ឯង ឯង ឯង ឯង ឯង ចង់ធ្វើអី?').issues.includes('PRONOUN_REPEATED_3PLUS'), true);
  assert.equal(verifyDialogue(stutterCue, 'ឯងឯងឯងចង់ធ្វើអី?').issues.includes('PRONOUN_REPEATED_3PLUS'), true);
  assert.equal(verifyDialogue(stutterCue, 'ឯងចង់ធ្វើអី?').issues.includes('MISSING_STUTTER'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '别哭了', durationSec: 1.5 }, '[យំ] កុំយំអី').issues.includes('SOUND_LABEL'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '你在哭什么', durationSec: 2.0 }, 'ឯងយំរឿងអី?').ok, true);
});

test('Req #4: Selected provider respected everywhere (zero silent Gemini fallback) and logs provider + promptChars', async () => {
  assert.equal(isMuse4AIGeminiFallbackEnabled(), false, 'Gemini fallback must default OFF');

  // Missing Muse4AI key when translationProvider='muse4ai' MUST fail with MUSE4AI_MISSING_KEY (zero silent Gemini fallback)
  const prevKeys = {
    MUSE4AI_API_KEY: process.env.MUSE4AI_API_KEY,
    MUSE4AI_API_KEYS: process.env.MUSE4AI_API_KEYS,
    MUSE4AI_API_KEY1: process.env.MUSE4AI_API_KEY1,
    MUSE4AI_API_KEY2: process.env.MUSE4AI_API_KEY2,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  };
  try {
    delete process.env.MUSE4AI_API_KEY;
    delete process.env.MUSE4AI_API_KEYS;
    delete process.env.MUSE4AI_API_KEY1;
    delete process.env.MUSE4AI_API_KEY2;
    process.env.GEMINI_API_KEY = 'AIzaMockGeminiKeyShouldNeverBeUsed12345';

    await assert.rejects(
      () => retranslateSingleDialogue('快走吧', 'AIzaMockGeminiKeyShouldNeverBeUsed12345', {
        translationProvider: 'muse4ai',
      }),
      (err) => err.code === 'MUSE4AI_MISSING_KEY' && err.nonRetryable === true
    );

    await assert.rejects(
      () => retranslateBatchDialogues(
        [{ id: 1, originalChineseText: '快走吧', startSec: 0, endSec: 2 }],
        'AIzaMockGeminiKeyShouldNeverBeUsed12345',
        { translationProvider: 'muse4ai' }
      ),
      (err) => err.code === 'MUSE4AI_MISSING_KEY' && err.nonRetryable === true
    );
  } finally {
    for (const [k, v] of Object.entries(prevKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  // Muse4AI client logs provider + employee + promptChars, and Gemini client runs ONLY when selected
  let geminiCalls = 0;
  const mockGemini = {
    provider: 'gemini',
    models: {
      async generateContent() {
        geminiCalls++;
        return {
          text: JSON.stringify({
            chinese: '快走吧',
            options: [
              { style: 'classical', text: 'ឆាប់ទៅ!' },
              { style: 'compact', text: 'ទៅលឿន!' },
              { style: 'dramatic', text: 'តោះទៅភ្លាម!' },
            ],
          }),
        };
      },
    },
  };

  const museClient = createSmartMuse4AIClient({
    apiKey: 'msk_log_test_key_12345',
    employee: 'translator',
    fallbackClient: mockGemini,
    skipHealthCheck: true,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/health')) return Response.json({ ok: true, service: 'muse4ai' });
      return Response.json({
        task: {
          id: 'V-LOG-1',
          status: 'done',
          result: {
            text: JSON.stringify({
              chinese: '快走吧',
              options: [
                { style: 'classical', text: 'តោះទៅលឿន!' },
                { style: 'compact', text: 'ទៅលឿន!' },
                { style: 'dramatic', text: 'ឆាប់ទៅភ្លាម!' },
              ],
            }),
          },
        },
      });
    },
  });

  const { result: museSingle, logs: museLogs } = await captureConsoleLogs(() =>
    retranslateSingleDialogue('快走吧', null, { aiClient: museClient, translationProvider: 'muse4ai', durationSec: 1.5 })
  );
  assert.equal(museSingle.providerUsed, 'muse4ai');
  assert.equal(geminiCalls, 0);
  assert.ok(museLogs.some((l) => /\[Dialogue\] provider=muse4ai mode=single_line promptChars=\d+/.test(l)));
  assert.ok(museLogs.some((l) => /\[Dialogue\] provider=muse4ai employee=@translator promptChars=\d+/.test(l)));

  const { result: gemSingle, logs: gemLogs } = await captureConsoleLogs(() =>
    retranslateSingleDialogue('快走吧', null, { aiClient: mockGemini, translationProvider: 'gemini', durationSec: 1.5 })
  );
  assert.equal(gemSingle.providerUsed, 'gemini');
  assert.equal(geminiCalls, 1);
  assert.ok(gemLogs.some((l) => /\[Dialogue\] provider=gemini mode=single_line promptChars=\d+/.test(l)));
});

test('Req #5: Char budget from slotSec (never word count), never drops pronoun/negation/key noun/quantity, accurate Khmer regexes', () => {
  // Char budget formula: max(6, round(slotSec * 15)), zero maxKhmerWords
  assert.deepEqual(computeDialogueBudget(0.3), { durationSec: 0.3, slotSec: 0.3, maxKhmerChars: 6 });
  assert.deepEqual(computeDialogueBudget(1.0), { durationSec: 1.0, slotSec: 1.0, maxKhmerChars: 15 });
  assert.deepEqual(computeDialogueBudget(2.0), { durationSec: 2.0, slotSec: 2.0, maxKhmerChars: 30 });
  assert.deepEqual(computeDialogueBudget(0), { durationSec: null, slotSec: null, maxKhmerChars: null });
  const stage6Budget = computeKhmerSlotBudget(1.5);
  assert.equal(stage6Budget.maxKhmerChars, 23);
  assert.equal(stage6Budget.maxKhmerWords, undefined);

  const cue = buildDialogueCue([{ originalChineseText: '你好', duration: 1.5 }], 0);
  assert.equal(cue.slotSec, 1.5);
  assert.equal(cue.maxKhmerChars, 23);
  assert.equal(cue.maxKhmerWords, undefined);

  // Never drop pronoun, negation, key noun, or quantity
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '我不想去公司', durationSec: 2.0 }, 'ទៅក្រុមហ៊ុន').issues.includes('MISSING_PRONOUN'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '我不想去公司', durationSec: 2.0 }, 'ទៅក្រុមហ៊ុន').issues.includes('MISSING_NEGATION'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '我不想去公司', durationSec: 2.0 }, 'ខ្ញុំអត់ចង់ទៅទេ').issues.includes('MISSING_KEY_TERM'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '他三天没醒', durationSec: 2.0 }, 'គាត់អត់ភ្ញាក់').issues.includes('MISSING_QUANTITY'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '我不想去公司', durationSec: 2.5 }, 'ខ្ញុំអត់ចង់ទៅក្រុមហ៊ុនទេ').ok, true);

  // Edge cases fixed in dialogueVerifier: អ្នកណាស់ ("you very much") passes while អ្នកណា ("who") fails; 服气了没 -> ព្រមចាញ់នៅ? passes
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '这很适合你', durationSec: 2.0 }, 'សមនឹងអ្នកណាស់').ok, true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '这很适合你', durationSec: 2.0 }, 'សមនឹងអ្នកណា').issues.includes('MISSING_PRONOUN'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '服气了没', durationSec: 2.0 }, 'ព្រមចាញ់នៅ?').ok, true);
  assert.equal(countKhmerChars('  សួស្តី!  '), 7);
});

test('Req #6: Verifier reject+repair ONCE, male បាទ / female ចាស boundaries, pure interjections vs Yeah/Yes/No/Okay, and v18 cache bump', async () => {
  // 1) Gender acknowledgment rules + false-positive boundaries (បាទជើង/បាទដៃ/បាទា/ព្រះបាទ, ចាស់)
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '好的', verifiedSpeakerGender: 'male', durationSec: 1.5 }, 'បាទ។').ok, true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '好的', verifiedSpeakerGender: 'male', durationSec: 1.5 }, 'ចាស។').issues.includes('ACKNOWLEDGMENT_GENDER_MISMATCH'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '好的', verifiedSpeakerGender: 'female', durationSec: 1.5 }, 'ចាស។').ok, true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '好的', verifiedSpeakerGender: 'female', durationSec: 1.5 }, 'បាទ។').issues.includes('ACKNOWLEDGMENT_GENDER_MISMATCH'), true);
  assert.equal(verifyDialogue({ sourceChineseToTranslate: '好的', verifiedSpeakerGender: 'male', durationSec: 1.5 }, 'បាទ ចាស។').issues.includes('ACKNOWLEDGMENT_GENDER_MISMATCH'), true);
  // Female speaker using បាទជើង / បាទដៃ / បាទា / ព្រះបាទ MUST NOT false-match male បាទ!
  for (const safeWord of ['ឈឺបាទជើងណាស់', 'បាទដៃក្ដៅណាស់', 'បាទារបស់គេ', 'ព្រះបាទជ័យវរ្ម័ន']) {
    const res = verifyDialogue({ sourceChineseToTranslate: '好痛', verifiedSpeakerGender: 'female', durationSec: 2.0 }, safeWord);
    assert.equal(res.issues.includes('ACKNOWLEDGMENT_GENDER_MISMATCH'), false, `False gender match on female "${safeWord}"`);
  }
  // Male speaker using ចាស់ ("old") MUST NOT false-match female ចាស!
  assert.equal(
    verifyDialogue({ sourceChineseToTranslate: '老房子', verifiedSpeakerGender: 'male', durationSec: 2.0 }, 'ផ្ទះចាស់ណាស់').issues.includes('ACKNOWLEDGMENT_GENDER_MISMATCH'),
    false
  );

  // 2) Bookish detection + 3+ repeat detection
  assert.equal(detectDialogueBookishIssues({ sourceChineseToTranslate: '你是谁' }, 'តើអ្នកជាអ្នកណាឬ?').needsRepair, true);
  assert.equal(detectDialogueBookishIssues({ sourceChineseToTranslate: '他被打了' }, 'គេត្រូវបានគេវាយ').needsRepair, true);
  assert.equal(detectDialogueBookishIssues({ sourceChineseToTranslate: '这样啊' }, 'បែបនេះអ្ហេ?').needsRepair, false, 'Single everyday spoken Tier-B must not false-reject');
  assert.equal(hasRepeatedPronoun3Plus('ខ្ញុំ ខ្ញុំ ខ្ញុំ ខ្លាច'), true);
  assert.equal(hasRepeatedPronoun3Plus('ខ្ញុំ…ខ្ញុំខ្លាច'), false);
  assert.equal(repeatedWord('ទៅ ទៅ ទៅ លឿន'), true);

  // 3) Pure interjections keep original (0 AI calls) vs Yeah/Yes/No/Okay translate short
  for (const interj of ['哈哈', '啊', '哦', '哼', '嗯', '唉', '呵呵', '呜呜']) {
    const res = verifyDialogue({ sourceChineseToTranslate: interj, durationSec: 1.0 }, '');
    assert.equal(res.ok, true, `Pure interjection "${interj}" should pass with empty text`);
    assert.equal(res.keepOriginal, true);
    assert.equal(res.skipTts, true);
    assert.equal(verifyDialogue({ sourceChineseToTranslate: interj, durationSec: 1.0 }, 'ហាហា').issues.includes('NON_SPEECH_TRANSLATED'), true);
  }

  for (const [en, goodKh, badKh] of [
    ['Yeah.', 'មែនហើយ!', 'Yeah'],
    ['Yes', 'បាទ!', 'អត់ទេ'],
    ['No.', 'អត់ទេ!', 'No'],
    ['Okay', 'បាន!', 'អត់បានទេ'],
  ]) {
    const good = verifyDialogue({ sourceChineseToTranslate: en, verifiedSpeakerGender: 'male', durationSec: 1.0 }, goodKh);
    assert.equal(good.keepOriginal, false, `${en} is spoken dialogue`);
    assert.equal(good.skipTts, false);
    assert.equal(good.ok, true, `Expected valid short reply "${goodKh}" for "${en}", got ${good.reason}`);

    const bad = verifyDialogue({ sourceChineseToTranslate: en, verifiedSpeakerGender: 'male', durationSec: 1.0 }, badKh);
    assert.equal(bad.ok, false, `Expected invalid short reply "${badKh}" for "${en}"`);
    assert.equal(bad.issues.includes('INVALID_SHORT_REPLY'), true);
  }

  // Pure interjection in retranslateSingleDialogue makes 0 AI calls
  let singleInterjCalls = 0;
  const interjSingleRes = await retranslateSingleDialogue('哈哈哈', null, {
    aiClient: { isMuse4AI: true, models: { async generateContent() { singleInterjCalls++; return { text: '{}' }; } } },
    translationProvider: 'muse4ai',
  });
  assert.equal(singleInterjCalls, 0);
  assert.equal(interjSingleRes.keepOriginal, true);
  assert.equal(interjSingleRes.skipTts, true);

  // 4) Single-line validateOptions + reject+repair AT MOST ONCE
  let singleRepairCalls = 0;
  const repairOnceClient = {
    isMuse4AI: true,
    models: {
      async generateContent({ contents }) {
        singleRepairCalls++;
        if (singleRepairCalls === 1) {
          return {
            text: JSON.stringify({
              chinese: '好的',
              options: [
                { style: 'classical', text: 'ចាស។' }, // wrong gender for male!
                { style: 'compact', text: 'តើអ្នកយល់ឬ?' }, // bookish!
                { style: 'dramatic', text: '' }, // empty!
              ],
            }),
          };
        }
        assert.match(String(contents[0]), /RETRY REPAIR:/);
        assert.match(String(contents[0]), /ACKNOWLEDGMENT_GENDER_MISMATCH/);
        return {
          text: JSON.stringify({
            chinese: '好的',
            options: [
              { style: 'classical', text: 'បាទ!' },
              { style: 'compact', text: 'បានហើយ!' },
              { style: 'dramatic', text: 'យល់ព្រមបាទ!' },
            ],
          }),
        };
      },
    },
  };
  const repairedSingle = await retranslateSingleDialogue('好的', null, {
    aiClient: repairOnceClient,
    translationProvider: 'muse4ai',
    verifiedSpeakerGender: 'male',
    durationSec: 1.5,
  });
  assert.equal(singleRepairCalls, 2, 'Must run Pass 1 + AT MOST 1 repair call');
  assert.equal(repairedSingle.options[0].text, 'បាទ!');
  assert.equal(validateOptions({ sourceChineseToTranslate: '好的', verifiedSpeakerGender: 'male', durationSec: 1.5 }, repairedSingle.options).ok, true);

  // Even when repair STILL fails on a bad option, single-line NEVER loops past 1 repair call
  let cappedCalls = 0;
  const cappedClient = {
    isMuse4AI: true,
    models: {
      async generateContent() {
        cappedCalls++;
        return {
          text: JSON.stringify({
            chinese: '他走了',
            options: [
              { style: 'classical', text: 'គាត់ទៅហើយ' },
              { style: 'compact', text: 'គាត់ទៅហើយ' }, // duplicate
              { style: 'dramatic', text: 'គាត់ទៅហើយ' }, // duplicate
            ],
          }),
        };
      },
    },
  };
  await retranslateSingleDialogue('他走了', null, { aiClient: cappedClient, translationProvider: 'muse4ai', durationSec: 2.0 });
  assert.equal(cappedCalls, 2, 'Reject+repair must cap strictly at 1 repair call');

  // 5) Stage 6 + Stage 7 parity & bumped v18 cache version
  assert.ok(DEFAULT_TRANSLATION_CACHE_SCHEMA_VERSION.includes(EXPECTED_VERSION));
  const v18Key = getTranslationCacheKey('快走吧', { seriesId: 's1', speaker: 'Lin Feng', voiceGender: 'male' });
  const v16Key = getTranslationCacheKey('快走吧', { seriesId: 's1', speaker: 'Lin Feng', voiceGender: 'male', schemaVersion: 'v16_no_auto_grandparent_pronouns' });
  assert.notEqual(v18Key, v16Key, 'Bumped v18 schema version must invalidate old v16 cache');

  const stage7 = await translateAndValidateKhmer({
    scriptSegments: [
      { id: 1, sourceCueId: 's1', startSec: 0, endSec: 2, originalChineseText: '你你你想干嘛', khmerText: 'ឯង…ឯងចង់ធ្វើអី?' },
      { id: 2, sourceCueId: 's2', startSec: 2, endSec: 3, originalChineseText: '好的', verifiedSpeakerGender: 'female', khmerText: 'បាទ។' },
      { id: 3, sourceCueId: 's3', startSec: 3, endSec: 4, originalChineseText: '哈哈哈', khmerText: '' },
    ],
  });
  assert.equal(stage7.validatedSegments[0].translationStatus, 'translated', 'Stage 7 allows 1 natural stutter repeat');
  assert.equal(stage7.validatedSegments[0].reviewNeeded, false);
  assert.equal(stage7.validatedSegments[1].translationStatus, 'review_needed', 'Stage 7 blocks female using បាទ');
  assert.equal(stage7.validatedSegments[1].reviewNeeded, true);
  assert.ok(stage7.validatedSegments[1].validationErrors.some((e) => e.includes('ACKNOWLEDGMENT_GENDER_MISMATCH')));
  assert.equal(stage7.validatedSegments[2].translationStatus, 'skipped_non_speech', 'Stage 7 skips pure interjection');
});
