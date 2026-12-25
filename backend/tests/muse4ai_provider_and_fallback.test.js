'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  MUSE4AI_PROMPT_VERSION,
  MUSE4AI_MAX_PROMPT_CHARS,
  isMuse4AIGeminiFallbackEnabled,
  redactMuse4AISecret,
  extractAllMuse4AIKeys,
  detectMuse4AIMeaningLoss,
  preservesMuse4AIShortening,
  buildCompactSpokenRules,
  buildMuse4AITranslationPrompt,
  buildMuse4AISingleLinePrompt,
  planMuse4AIPrompts,
  parseMuse4AILineResponse,
  runMuse4AITask,
  createSmartMuse4AIClient,
} = require('../services/muse4aiClientService');
const { SKILL_PREFIX, DIALOGUE_PROMPT_VERSION } = require('../services/dialoguePrompt');
const { resolveTranslationProvider } = require('../services/openaiClientService');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { buildSeriesSummary } = require('../services/episode/episodeSummary');
const { GENERATION_MODES } = require('../services/pipeline/pipelineTypes');

function createMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeFakeCues() {
  return [
    {
      segmentId: 1,
      id: 1,
      sourceCueId: 'cue_1',
      startSec: 0.2,
      endSec: 1.8,
      duration: 1.6,
      originalChineseText: '他救了你呢',
      chineseText: '他救了你呢',
      speaker: 'តួឯកស្រី',
      voiceGender: 'female',
    },
    {
      segmentId: 2,
      id: 2,
      sourceCueId: 'cue_2',
      startSec: 2.0,
      endSec: 3.5,
      duration: 1.5,
      originalChineseText: '快走吧',
      chineseText: '快走吧',
      speaker: 'តួឯកប្រុស',
      voiceGender: 'male',
    },
  ];
}

function makeMockGeminiClient(replyMap) {
  let calls = 0;
  return {
    get calls() { return calls; },
    provider: 'gemini',
    isOpenAI: false,
    pool: { keys: ['mock-gemini-key'] },
    models: {
      async generateContent({ contents }) {
        calls += 1;
        const promptText = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
        const text = typeof replyMap === 'function' ? replyMap(promptText, calls) : JSON.stringify(replyMap);
        return {
          text,
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
        };
      },
    },
  };
}

test('resolveTranslationProvider honors muse4ai explicitly', () => {
  assert.equal(resolveTranslationProvider({ requestedProvider: 'muse4ai' }), 'muse4ai');
  assert.equal(resolveTranslationProvider({ requestedProvider: 'muse' }), 'muse4ai');
  assert.equal(resolveTranslationProvider({ requestedProvider: 'gemini' }), 'gemini');
});

test('redactMuse4AISecret strips msk_ keys and Bearer tokens', () => {
  const sample = 'Error auth Bearer msk_super_secret_1234567890 failed with msk_another_secret';
  const redacted = redactMuse4AISecret(sample);
  assert.equal(redacted.includes('super_secret'), false);
  assert.equal(redacted.includes('another_secret'), false);
  assert.match(redacted, /\[REDACTED\]/);
});

test('buildMuse4AITranslationPrompt includes cast sheet, slot budget, v17 rules, and fits under 30000 chars', () => {
  const prompt = buildMuse4AITranslationPrompt({
    dialoguePayload: makeFakeCues().map((c, idx) => ({
      index: idx + 1,
      segmentId: c.segmentId,
      sourceCueId: c.sourceCueId,
      durationSec: c.duration,
      maxKhmerWords: 5,
      maxKhmerChars: 20,
      hardMaxKhmerChars: 20,
      sourceChineseToTranslate: c.originalChineseText,
      detectedGender: c.voiceGender,
    })),
    effectiveGenre: 'modern',
    customGlossaryPrompt: '[SERIES CHARACTER GLOSSARY]: 林峰 -> "Lin Feng"',
    relationshipSummary: 'couple -> បង/អូន',
    batchNum: 1,
    totalBatches: 1,
    isFastOcrMode: true,
  });
  assert.ok(prompt.length < MUSE4AI_MAX_PROMPT_CHARS, `Expected < ${MUSE4AI_MAX_PROMPT_CHARS}, got ${prompt.length}`);
  assert.match(prompt, /v17_spoken_khmer_dubbing_lexicon/);
  assert.match(prompt, /Lin Feng/);
  assert.match(prompt, /maxKhmerChars/);
  assert.match(prompt, /hardMaxKhmerChars/);
  assert.match(prompt, /1 cue in = 1 cue out/);
  assert.match(prompt, /បង\/អូន/);
});

test('Muse4AI counts the exact POST prompt (with SKILL_PREFIX) and blocks 30001 before health or task creation', async () => {
  assert.equal(MUSE4AI_MAX_PROMPT_CHARS, 30000);
  let calls = 0;
  const prefix = `${SKILL_PREFIX}\n`;
  const exactPrompt = prefix + '។'.repeat(30000 - prefix.length - 2) + '🎬';
  assert.equal(exactPrompt.length, 30000);
  const request = {
    apiKey: 'msk_budget_test_only',
    prompt: exactPrompt,
    skipHealthCheck: true,
    fetchImpl: async (_, init) => {
      calls++;
      const sentPrompt = JSON.parse(init.body).prompt;
      assert.ok(sentPrompt.startsWith(SKILL_PREFIX));
      assert.equal(sentPrompt.length, 30000);
      return Response.json({ task: { id: 'size', status: 'done', result: { text: 'ok' } } });
    },
  };
  await runMuse4AITask(request);
  await assert.rejects(runMuse4AITask({ ...request, prompt: request.prompt + '!', skipHealthCheck: false }),
    { code: 'MUSE4AI_PROMPT_TOO_LARGE', nonRetryable: true, retryable: false });
  assert.equal(calls, 1);
});

test('Muse4AI propagates delayed prompt size rejections as permanent failures', async () => {
  let posts = 0;
  await assert.rejects(runMuse4AITask({
    apiKey: 'msk_budget_test_only', prompt: 'ខ្មែរ', skipHealthCheck: true,
    fetchImpl: async url => {
      if (url.endsWith('/tasks')) {
        posts++;
        return Response.json({ task: { id: 'later', status: 'queued' } });
      }
      return Response.json({ task: { id: 'later', status: 'failed', error: { code: 'prompt_too_long' } } });
    },
  }), { code: 'MUSE4AI_PROMPT_TOO_LARGE', nonRetryable: true, retryable: false });
  assert.equal(posts, 1);
});

test('Muse4AI trims glossary/relations, then shrinks ±5 context to 3/2/1/0, then genre BEFORE touching rules', () => {
  const options = {
    dialoguePayload: [{ index: 1, sourceChineseToTranslate: '你好吗' }],
    customGlossaryPrompt: 'optional glossary',
    relationshipSummary: 'optional relation',
    genreGuidelines: 'genre title\noptional details',
    previousContext: 'p1\np2\np3\np4\np5',
    upcomingContext: 'u1\nu2\nu3\nu4\nu5',
    userDirection: 'a',
  };
  const available = 30000 - buildMuse4AITranslationPrompt(options).length;
  const build = extra => buildMuse4AITranslationPrompt({ ...options, userDirection: 'a'.repeat(1 + available + extra) });
  // Fits exact 30,000: keeps full ±5 context, glossary, relations, genre, and full rules
  const full = build(0);
  assert.equal(full.length, 30000);
  assert.match(full, /p1\np2\np3\np4\np5/);
  assert.match(full, /optional glossary/);
  assert.match(full, /optional relation/);
  // Step 1: drops relations & glossary BEFORE trimming ±5 context or rules
  const step1 = build(1);
  assert.doesNotMatch(step1, /optional relation/);
  assert.match(step1, /p1\np2\np3\np4\np5/);
  assert.match(step1, /CORE REGRESSION EXAMPLES/);
  const step2 = build(20);
  assert.doesNotMatch(step2, /optional glossary/);
  assert.match(step2, /p1\np2\np3\np4\np5/);
  assert.match(step2, /CORE REGRESSION EXAMPLES/);
  // Step 2: shrinks ±5 context -> ±3 -> ±2 -> ±1 -> 0 while preserving genre & rules
  const ctx3 = build(45);
  assert.match(ctx3, /p3\np4\np5/);
  assert.doesNotMatch(ctx3, /p2|u4/);
  assert.match(ctx3, /optional details/);
  assert.match(ctx3, /CORE REGRESSION EXAMPLES/);
  const ctx0 = build(120);
  assert.doesNotMatch(ctx0, /reference only/);
  assert.match(ctx0, /optional details/);
  assert.match(ctx0, /CORE REGRESSION EXAMPLES/);
  // Step 3: shortens genre guidance BEFORE touching rules
  const shortGenre = build(135);
  assert.doesNotMatch(shortGenre, /optional details/);
  assert.match(shortGenre, /CORE REGRESSION EXAMPLES/);
});

test('EP2-sized glossary fits single-cue main and repair prompts without cutting names, source or slot data', () => {
  const cue = Object.freeze({ index: 12, sourceCueId: 'id_"12', speaker: 'Lin Feng',
    sourceChineseToTranslate: '林峰，去哪儿？', durationSec: 1.1, maxKhmerWords: 3,
    maxKhmerChars: 14, hardMaxKhmerChars: 14, maxFitKhmerChars: 17 });
  const customGlossaryPrompt = '[SERIES CHARACTER GLOSSARY]: 林峰 -> "Lin Feng", ' + 'unrelated'.repeat(1650);
  for (const prompt of [
    buildMuse4AITranslationPrompt({ dialoguePayload: [cue], customGlossaryPrompt }),
    buildMuse4AISingleLinePrompt({ payloadItem: cue, customGlossaryPrompt }),
  ]) {
    assert.ok(prompt.length <= 30000);
    assert.ok(prompt.includes(JSON.stringify(cue)));
    assert.ok(prompt.includes(buildCompactSpokenRules()));
    assert.match(prompt, /林峰 -> "Lin Feng"/);
    assert.doesNotMatch(prompt, /unrelated/);
  }
});

test('Muse4AI compacts only examples and whitespace as last resort, and splits protected payloads in order', () => {
  const dialoguePayload = [1, 2].map(index => ({ index, sourceCueId: 'id' + index,
    sourceChineseToTranslate: '字'.repeat(7500), durationSec: 3.1, hardMaxKhmerChars: 47 }));
  const plans = planMuse4AIPrompts({ dialoguePayload }, 'batch');
  assert.equal(plans.length, 2);
  const rules = buildCompactSpokenRules().split('CORE REGRESSION EXAMPLES')[0].replace(/\s/g, '');
  plans.forEach(({ prompt, savedChars, systemSavedChars, originalChars }, i) => {
    assert.ok(prompt.length <= 30000);
    assert.ok(prompt.startsWith(SKILL_PREFIX));
    assert.ok(prompt.replace(/\s/g, '').includes(rules));
    assert.ok(prompt.includes(JSON.stringify(dialoguePayload[i])));
    assert.match(prompt, /MUSE4AI EXECUTION OVERLAY/);
    assert.ok(systemSavedChars > 0);
    assert.equal(savedChars, originalChars - prompt.length);
  });
});

test('Stage 6 preserves batch cast by speaker ID and Chinese alias through an oversized glossary and single repair', async () => {
  const cues = makeFakeCues();
  cues[0].speakerId = 'female-lead';
  cues[0].originalChineseText = '林峰救了你呢';
  const seriesGlossary = {
    characters: [{ chineseName: '林峰', pinyinName: 'Lin Feng' }],
    seriesSpeakerMap: {
      'female-lead': { name: 'Xu Qing', chineseName: '徐青' },
      extra: { name: 'Unrelated '.repeat(1500) },
    },
  };
  const sent = [];
  const fallbackClient = makeMockGeminiClient({});
  const aiClient = { isMuse4AI: true, fallbackClient, models: {
    async generateContent({ contents }) {
      sent.push(contents[0]);
      const reply = sent.length === 1
        ? { segments: [
            { index: 1, segmentId: 1, sourceCueId: 'cue_1', khmerText: 'តើអ្នកដឹងទេថាគេជួយឯងឬ?' },
            { index: 2, segmentId: 2, sourceCueId: 'cue_2', khmerText: 'តោះទៅលឿន!' },
          ] }
        : { speaker: 'Xu Qing', gender: 'female', khmerText: 'Lin Feng ជួយឯងណា!' };
      return { text: JSON.stringify(reply) };
    },
  } };
  const out = await generateModeSpecificScript({
    generationMode: GENERATION_MODES.FAST_OCR, aiClient, reconciledSegments: cues,
    seriesGlossary, useTranslationCache: false, retryDelayMs: 0,
  });
  assert.equal(sent.length, 2);
  assert.match(sent[1], /CUE #1:/);
  assert.ok(out.museStats.promptSizes.every(record => record.originalChars > 38000));
  assert.deepEqual(out.museStats.promptSizes.map(r => r.promptChars), sent.map(p => p.length));
  for (const prompt of sent) {
    assert.ok(prompt.length <= 30000);
    assert.match(prompt, /徐青 -> "Xu Qing"/);
    assert.match(prompt, /林峰 -> "Lin Feng"/);
    assert.match(prompt, /林峰救了你呢/);
    assert.match(prompt, /hardMaxKhmerChars/);
    assert.doesNotMatch(prompt, /Unrelated/);
  }
  assert.equal(out.usage.muse4aiRequests, 2);
  assert.equal(fallbackClient.calls, 0);
});

async function repairCachedCue(source, khmer, duration, reply) {
  const prompts = [];
  const aiClient = { isMuse4AI: true, models: {
    async generateContent({ contents }) {
      prompts.push(contents[0]);
      return { text: JSON.stringify(reply) };
    },
  } };
  const cue = {
    ...makeFakeCues()[0], originalChineseText: source, chineseText: source, startSec: 0, endSec: duration, duration,
    khmerText: khmer, khmerTranslatedText: khmer, translationStatus: 'translated',
  };
  const out = await generateModeSpecificScript({
    generationMode: GENERATION_MODES.FAST_OCR, aiClient, reconciledSegments: [cue],
    useTranslationCache: false, force: false, retryDelayMs: 0,
  });
  assert.deepEqual(out.museStats.promptSizes.map(entry => entry.promptChars), prompts.map(p => p.length));
  assert.ok(prompts.every(p => p.length <= 30000));
  const [segment] = out.scriptSegments;
  assert.equal(segment.sourceCueId, 'cue_1');
  assert.equal(segment.originalChineseText, source);
  assert.equal(segment.startSec, 0);
  assert.equal(segment.endSec, duration);
  return { segment, prompts };
}

test('Muse4AI shortening keeps explicit numbers, units and negation even in a full slot', () => {
  const full = detectMuse4AIMeaningLoss('他已经三天没醒了', 'ដេកបីថ្ងៃ', { maxKhmerChars: 8, durationSec: 0.6 });
  assert.deepEqual(full.droppedClasses, ['negation']);
  assert.equal(preservesMuse4AIShortening('没醒', 'ពីរថ្ងៃមិនភ្ញាក់', 'ដេក2ថ្ងៃ'), false);
  assert.equal(preservesMuse4AIShortening('七天', 'ប្រាំពីរថ្ងៃ', '៧ថ្ងៃ'), true);
  assert.equal(preservesMuse4AIShortening('七天', 'ប្រាំពីរថ្ងៃ', '៧ខែ'), false);
  assert.equal(preservesMuse4AIShortening('虽然', 'ទោះបីជាយ៉ាងណា', 'យ៉ាងណា'), true);
});

test('Single-cue repair skips changed quantities and pronoun-dropped candidates, keeping shorter faithful line flagged for review', async () => {
  const { prompts, segment } = await repairCachedCue('她已经睡了三天了', 'នាងដេកបីថ្ងៃហើយ', 0.6, {
    khmerText: 'នាងដេក២ថ្ងៃ', alternatives: ['នាងដេក៣ខែ', 'ដេក៣ថ្ងៃ', 'នាងដេកបីថ្ងៃ'],
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /alternatives/);
  assert.equal(segment.khmerTranslatedText, 'នាងដេកបីថ្ងៃ');
  assert.equal(segment.translationWarning, 'OVER_DURATION_BUDGET');
  assert.equal(segment.reviewNeeded, true);
});

test('Shortening cannot replace a meaningful negative line with an affirmative one (and repairs at most ONCE)', async () => {
  const previous = 'បីថ្ងៃមិនភ្ញាក់';
  const { prompts, segment } = await repairCachedCue('她已经三天没醒了', previous, 0.6, {
    khmerText: 'ដេក៣ថ្ងៃ', alternatives: ['ដេក3ថ្ងៃ', 'ដេក២ថ្ងៃ'],
  });
  assert.equal(prompts.length, 1);
  assert.equal(segment.khmerTranslatedText, previous);
  assert.equal(segment.reviewNeeded, true);
});

test('A negative source can rescue a bad first translation, even when a faithful line needs more time', async () => {
  const faithful = 'នាង៣ថ្ងៃមិនភ្ញាក់';
  const { prompts, segment } = await repairCachedCue('她已经三天没醒了', 'នាងដេក៣ថ្ងៃ', 0.6, {
    khmerText: faithful, alternatives: ['នាងដេក៣ថ្ងៃ', 'នាងគេង៣ថ្ងៃ'],
  });
  assert.match(prompts[0], /MISSING_NEGATION/);
  assert.equal(segment.khmerTranslatedText, faithful);
  assert.equal(segment.translationWarning, 'OVER_DURATION_BUDGET');
  assert.equal(segment.reviewNeeded, true);
});

test('An optional Muse4AI style repair applies once only if it improves the cue', async () => {
  const previous = 'តើគាត់បែបនេះវះឬ?';
  for (const [khmerText, expected] of [['តើអ្នកធ្វើយ៉ាងដូចម្តេច?', previous], ['គាត់ចឹងវះអត់?', 'គាត់ចឹងវះអត់?']]) {
    const { prompts, segment } = await repairCachedCue('这样要开刀吗', previous, 1.4, { khmerText });
    assert.equal(prompts.length, 1);
    assert.equal(segment.khmerTranslatedText, expected);
  }
});

test('Oversized protected input fails one queue attempt before any Muse4AI or Gemini request', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { ProductionJobQueue, JOB_STATUS } = require('../services/pipeline/productionJobQueue');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-budget-queue-'));
  const queue = new ProductionJobQueue({ persistenceDir: dir, maxConcurrentJobs: 1 });
  const fallbackClient = makeMockGeminiClient({});
  const muse = makeMockGeminiClient({});
  const cues = makeFakeCues();
  cues[1].originalChineseText = '无法缩短'.repeat(3000);
  let attempts = 0;
  try {
    queue.registerWorkerHandler(async () => {
      attempts++;
      return generateModeSpecificScript({
        generationMode: GENERATION_MODES.FAST_OCR,
        aiClient: { isMuse4AI: true, models: muse.models, fallbackClient },
        reconciledSegments: cues, useTranslationCache: false, retryDelayMs: 0,
      });
    });
    const settled = new Promise(resolve => queue.events.once('worker_settled', resolve));
    const job = queue.enqueueJob({ seriesId: 'budget', episodeId: 'ep_2', videoPath: 'unused.mp4',
      retryPolicy: { maxRetries: 3, retryCount: 0 } });
    await settled;
    const result = queue.getJob(job.jobId);
    assert.equal(result.status, JOB_STATUS.FAILED);
    assert.match(result.error, /cue #2.*exceeds 30000/);
    assert.equal(result.retryPolicy.retryCount, 0);
    assert.equal(attempts, 1);
    assert.equal(muse.calls + fallbackClient.calls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Muse4AI rejects a repair size error once with no fallback or second round', async () => {
  const fallbackClient = makeMockGeminiClient({});
  let sends = 0;
  const aiClient = createSmartMuse4AIClient({
    apiKey: 'msk_repair_size_test', disableGeminiFallback: false, fallbackClient,
    fetchImpl: async url => {
      if (url.endsWith('/health')) return Response.json({ ok: true, service: 'muse4ai' });
      sends++;
      if (sends > 1) return Response.json({ code: 'prompt_too_large' }, { status: 422 });
      const segments = [
        { index: 1, segmentId: 1, sourceCueId: 'cue_1', khmerText: 'តើអ្នកដឹងទេថាគេជួយឯងឬ?' },
        { index: 2, segmentId: 2, sourceCueId: 'cue_2', khmerText: 'តោះទៅលឿន!' },
      ];
      return Response.json({ task: { id: 'size', status: 'done', result: { text: JSON.stringify({ segments }) } } });
    },
  });
  await assert.rejects(generateModeSpecificScript({
    generationMode: GENERATION_MODES.FAST_OCR, aiClient,
    reconciledSegments: makeFakeCues(), useTranslationCache: false,
  }), { code: 'MUSE4AI_PROMPT_TOO_LARGE', nonRetryable: true });
  assert.equal(sends, 2);
  assert.equal(fallbackClient.calls, 0);
});

test('Muse4AI waiting_account on the first poll cancels once and skips repair in Muse-only mode', async () => {
  const paths = [];
  const aiClient = createSmartMuse4AIClient({
    apiKey: 'msk_waiting_account_test', disableGeminiFallback: true,
    fetchImpl: async url => {
      const { pathname, search } = new URL(url);
      paths.push(pathname + search);
      if (pathname === '/v1/health') return Response.json({ ok: true, service: 'muse4ai' });
      const status = pathname.endsWith('/wait') ? 'waiting_account' : 'queued';
      return Response.json({ task: { id: 'pause', status }, timed_out: status === 'waiting_account' });
    },
  });
  await assert.rejects(generateModeSpecificScript({
    generationMode: GENERATION_MODES.FAST_OCR, aiClient,
    reconciledSegments: makeFakeCues(), useTranslationCache: false,
  }), { code: 'MUSE4AI_WAITING_ACCOUNT', nonRetryable: true });
  assert.deepEqual(paths, ['/v1/health', '/v1/tasks', '/v1/tasks/pause/wait?timeout=5', '/v1/tasks/pause/cancel']);
});

test('parseMuse4AILineResponse enforces strict 1-in = 1-out and Khmer script', () => {
  const expected = [{ index: 1, segmentId: 1, sourceCueId: 'cue_1' }, { index: 2, segmentId: 2, sourceCueId: 'cue_2' }];
  const ok = parseMuse4AILineResponse('1. គេជួយឯងណា!\n2. តោះទៅលឿនឡើង!', expected);
  assert.ok(ok);
  assert.equal(ok.segments.length, 2);
  assert.equal(ok.segments[0].khmerText, 'គេជួយឯងណា!');
  assert.equal(ok.segments[1].sourceCueId, 'cue_2');

  assert.equal(parseMuse4AILineResponse('1. គេជួយឯងណា!', expected), null);
  assert.equal(parseMuse4AILineResponse('1. Hello\n2. World', expected), null);
});

test('runMuse4AITask works against local loopback OpenAPI server (happy, auth error, timeout+cancel, waiting_account)', async () => {
  const cancelledCodes = [];
  let mode = 'done';
  const mock = await createMockServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'muse4ai', instance: 'test' }));
      return;
    }
    if (url.pathname === '/v1/tasks' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer msk_valid_test_key_12345') {
        res.writeHead(401, { 'Content-Type': 'application/problem+json' });
        res.end(JSON.stringify({ code: 'invalid_api_key', detail: 'bad key msk_valid_test_key_12345' }));
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task: { id: 'V-9001', status: 'queued' } }));
      return;
    }
    if (url.pathname === '/v1/tasks/V-9001/wait' && req.method === 'GET') {
      if (mode === 'waiting_account') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task: { id: 'V-9001', status: 'waiting_account' }, timed_out: false }));
        return;
      }
      if (mode === 'timeout') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ task: { id: 'V-9001', status: 'running' }, timed_out: true }));
          }
        }, 1200);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        task: { id: 'V-9001', status: 'done', result: { text: 'គេជួយឯងណា!' } },
        timed_out: false,
      }));
      return;
    }
    if (url.pathname === '/v1/tasks/V-9001/cancel' && req.method === 'POST') {
      cancelledCodes.push('V-9001');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task: { id: 'V-9001', status: 'cancelled' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const okRes = await runMuse4AITask({
      prompt: 'test',
      apiKey: 'msk_valid_test_key_12345',
      baseUrl: mock.baseUrl,
      employee: 'translator',
      timeoutMs: 5000,
    });
    assert.equal(okRes.taskId, 'V-9001');
    assert.equal(okRes.text, 'គេជួយឯងណា!');

    await assert.rejects(
      () => runMuse4AITask({
        prompt: 'test',
        apiKey: 'msk_wrong_key_value_9999',
        baseUrl: mock.baseUrl,
        employee: 'translator',
        timeoutMs: 5000,
      }),
      (err) => err.code === 'MUSE4AI_AUTH_ERROR' && !err.message.includes('msk_valid_test_key_12345')
    );

    mode = 'waiting_account';
    await assert.rejects(
      () => runMuse4AITask({
        prompt: 'test',
        apiKey: 'msk_valid_test_key_12345',
        baseUrl: mock.baseUrl,
        employee: 'translator',
        timeoutMs: 5000,
      }),
      (err) => err.code === 'MUSE4AI_WAITING_ACCOUNT'
    );
    assert.ok(cancelledCodes.includes('V-9001'));

    cancelledCodes.length = 0;
    mode = 'timeout';
    await assert.rejects(
      () => runMuse4AITask({
        prompt: 'test',
        apiKey: 'msk_valid_test_key_12345',
        baseUrl: mock.baseUrl,
        employee: 'translator',
        timeoutMs: 350,
      }),
      (err) => err.code === 'MUSE4AI_TIMEOUT'
    );
    assert.ok(cancelledCodes.includes('V-9001'));
  } finally {
    await mock.close();
  }
});

test('Stage 6 Muse4AI happy path returns 1-in = 1-out with 0 Gemini calls', async () => {
  const cues = makeFakeCues();
  const mock = await createMockServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'muse4ai' }));
    }
    if (url.pathname === '/v1/tasks' && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ task: { id: 'V-101', status: 'queued' } }));
    }
    if (url.pathname === '/v1/tasks/V-101/wait') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        task: {
          id: 'V-101',
          status: 'done',
          result: {
            text: JSON.stringify({
              detectedGenre: 'modern',
              segments: [
                { index: 1, segmentId: 1, sourceCueId: 'cue_1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'គេជួយឯងណា!' },
                { index: 2, segmentId: 2, sourceCueId: 'cue_2', speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'តោះទៅលឿន!' },
              ],
            }),
          },
        },
        timed_out: false,
      }));
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const geminiFallback = makeMockGeminiClient({ segments: [] });
    const museClient = createSmartMuse4AIClient({
      apiKey: 'msk_test_happy_123456',
      baseUrl: mock.baseUrl,
      employee: 'translator',
      fallbackClient: geminiFallback,
    });
    const out = await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: cues,
      durationSec: 4,
      aiClient: museClient,
      modelName: 'muse4ai:@translator',
      seriesId: 'test_muse_happy',
      episodeId: 'ep_1',
      useTranslationCache: false,
      retryDelayMs: 0,
    });
    assert.equal(out.providerUsed, 'muse4ai');
    assert.equal(out.fallbackUsed, false);
    assert.equal(geminiFallback.calls, 0);
    assert.equal(out.scriptSegments.length, 2);
    assert.equal(out.scriptSegments[0].khmerTranslatedText, 'គេជួយឯងណា!');
    assert.equal(out.scriptSegments[1].khmerTranslatedText, 'តោះទៅលឿន!');
    assert.equal(out.museStats.chunksSucceeded, 1);
    assert.equal(out.museStats.chunkTimingsMs.length, 1);
  } finally {
    await mock.close();
  }
});

test('Stage 6 Muse4AI defaults to ZERO silent Gemini fallback when app is closed', async () => {
  assert.equal(isMuse4AIGeminiFallbackEnabled(), false);
  const cues = makeFakeCues();
  const geminiFallback = makeMockGeminiClient({
    detectedGenre: 'modern',
    segments: [
      { index: 1, segmentId: 1, sourceCueId: 'cue_1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'គេជួយឯងណា!' },
      { index: 2, segmentId: 2, sourceCueId: 'cue_2', speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'ទៅលឿនឡើង!' },
    ],
  });
  const museClient = createSmartMuse4AIClient({
    apiKey: 'msk_test_closed_123456',
    baseUrl: 'http://127.0.0.1:1', // guaranteed unreachable closed loopback port
    employee: 'translator',
    timeoutMs: 1500,
    fallbackClient: geminiFallback,
  });

  await assert.rejects(
    () => generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: cues,
      durationSec: 4,
      aiClient: museClient,
      modelName: 'muse4ai:@translator',
      seriesId: 'test_muse_closed',
      episodeId: 'ep_1',
      useTranslationCache: false,
      retryDelayMs: 0,
    }),
    (err) => err.code === 'MUSE4AI_UNAVAILABLE'
  );
  assert.equal(geminiFallback.calls, 0, 'Must NEVER silently fall back to Gemini when Muse4AI is selected');
});

test('Stage 6 Muse4AI bad bookish output repairs ONCE on Muse4AI with ZERO silent Gemini fallback', async () => {
  const cues = makeFakeCues();
  let taskCounter = 0;
  const mock = await createMockServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'muse4ai' }));
    }
    if (url.pathname === '/v1/tasks' && req.method === 'POST') {
      taskCounter += 1;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ task: { id: `V-20${taskCounter}`, status: 'queued' } }));
    }
    if (url.pathname.startsWith('/v1/tasks/V-20') && url.pathname.endsWith('/wait')) {
      const id = url.pathname.split('/')[3];
      const payload = id === 'V-201'
        ? {
            segments: [
              { index: 1, segmentId: 1, sourceCueId: 'cue_1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'តើអ្នកដឹងទេថាគេជួយឯងឬ?' },
              { index: 2, segmentId: 2, sourceCueId: 'cue_2', speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'តោះទៅលឿន!' },
            ],
          }
        : {
            speaker: 'តួឯកស្រី',
            gender: 'female',
            khmerText: 'តើអ្នកជឿឬ?',
          };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        task: { id, status: 'done', result: { text: JSON.stringify(payload) } },
        timed_out: false,
      }));
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const geminiFallback = makeMockGeminiClient({ segments: [] });
    const museClient = createSmartMuse4AIClient({
      apiKey: 'msk_test_bookish_123456',
      baseUrl: mock.baseUrl,
      employee: 'translator',
      fallbackClient: geminiFallback,
    });
    const out = await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: cues,
      durationSec: 4,
      aiClient: museClient,
      modelName: 'muse4ai:@translator',
      seriesId: 'test_muse_bookish',
      episodeId: 'ep_1',
      useTranslationCache: false,
      retryDelayMs: 0,
    });
    assert.equal(out.fallbackUsed, false);
    assert.equal(out.providerUsed, 'muse4ai');
    assert.equal(out.museStats.repairAttempts, 1);
    assert.equal(geminiFallback.calls, 0, 'Must NEVER silently fall back to Gemini on bad bookish output');
    assert.equal(out.scriptSegments[0].reviewNeeded, true);
    assert.equal(out.scriptSegments[0].translationPromptVersion, DIALOGUE_PROMPT_VERSION);
    assert.equal(out.scriptSegments[1].khmerTranslatedText, 'តោះទៅលឿន!');
  } finally {
    await mock.close();
  }
});

test('Stage 6 Muse4AI accepts strict numbered-lines response (1 cue in = 1 cue out)', async () => {
  const cues = makeFakeCues();
  const mock = await createMockServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'muse4ai' }));
    }
    if (url.pathname === '/v1/tasks' && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ task: { id: 'V-301', status: 'queued' } }));
    }
    if (url.pathname === '/v1/tasks/V-301/wait') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        task: { id: 'V-301', status: 'done', result: { text: '1. គេជួយឯងណា!\n2. តោះទៅលឿន!' } },
        timed_out: false,
      }));
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const museClient = createSmartMuse4AIClient({
      apiKey: 'msk_test_lines_123456',
      baseUrl: mock.baseUrl,
      employee: 'translator',
      fallbackClient: makeMockGeminiClient({ segments: [] }),
    });
    const out = await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: cues,
      durationSec: 4,
      aiClient: museClient,
      modelName: 'muse4ai:@translator',
      seriesId: 'test_muse_lines',
      episodeId: 'ep_1',
      useTranslationCache: false,
      retryDelayMs: 0,
    });
    assert.equal(out.providerUsed, 'muse4ai');
    assert.equal(out.fallbackUsed, false);
    assert.equal(out.scriptSegments[0].khmerTranslatedText, 'គេជួយឯងណា!');
    assert.equal(out.scriptSegments[1].khmerTranslatedText, 'តោះទៅលឿន!');
  } finally {
    await mock.close();
  }
});

test('buildSeriesSummary exposes per-project translationProvider', () => {
  const s1 = buildSeriesSummary({ id: 'ser_a', title: 'A', translationProvider: 'muse4ai', episodes: [] });
  const s2 = buildSeriesSummary({ id: 'ser_b', title: 'B', episodes: [] });
  assert.equal(s1.translationProvider, 'muse4ai');
  assert.equal(s2.translationProvider, undefined);
});

test('extractAllMuse4AIKeys collects MUSE4AI_API_KEY1 and MUSE4AI_API_KEY2 in order', () => {
  const prev = {
    k: process.env.MUSE4AI_API_KEY,
    k1: process.env.MUSE4AI_API_KEY1,
    k2: process.env.MUSE4AI_API_KEY2,
    ks: process.env.MUSE4AI_API_KEYS,
  };
  try {
    delete process.env.MUSE4AI_API_KEY;
    delete process.env.MUSE4AI_API_KEYS;
    process.env.MUSE4AI_API_KEY1 = 'msk_unit_key_one_123456';
    process.env.MUSE4AI_API_KEY2 = 'msk_unit_key_two_123456';
    assert.deepEqual(extractAllMuse4AIKeys(), ['msk_unit_key_one_123456', 'msk_unit_key_two_123456']);
  } finally {
    if (prev.k === undefined) delete process.env.MUSE4AI_API_KEY; else process.env.MUSE4AI_API_KEY = prev.k;
    if (prev.k1 === undefined) delete process.env.MUSE4AI_API_KEY1; else process.env.MUSE4AI_API_KEY1 = prev.k1;
    if (prev.k2 === undefined) delete process.env.MUSE4AI_API_KEY2; else process.env.MUSE4AI_API_KEY2 = prev.k2;
    if (prev.ks === undefined) delete process.env.MUSE4AI_API_KEYS; else process.env.MUSE4AI_API_KEYS = prev.ks;
  }
});

test('Muse-only mode (disableGeminiFallback) makes ZERO Gemini calls when Muse4AI is unreachable', async () => {
  const geminiSpy = makeMockGeminiClient({ segments: [] });
  const museOnly = createSmartMuse4AIClient({
    apiKey: 'msk_unit_only_1234567',
    baseUrl: 'http://127.0.0.1:1',
    employee: 'translator',
    timeoutMs: 1000,
    disableGeminiFallback: true,
    fallbackClient: geminiSpy,
  });
  assert.equal(museOnly.fallbackClient, null);
  await assert.rejects(() => generateModeSpecificScript({
    mode: GENERATION_MODES.MODE_A_DIALOGUE,
    generationMode: GENERATION_MODES.FAST_OCR,
    reconciledSegments: makeFakeCues(),
    durationSec: 4,
    aiClient: museOnly,
    modelName: 'muse4ai:@translator',
    seriesId: 'test_muse_only',
    episodeId: 'ep_1',
    useTranslationCache: false,
    retryDelayMs: 0,
  }));
  assert.equal(geminiSpy.calls, 0);
});

test('general Muse4AI prompt & meaning-loss detector have zero drama-specific hardcodes', () => {
  // General classes only: pronoun, negation, time, content_too_short (<70% budget)
  const dropPronounTime = detectMuse4AIMeaningLoss('我今天不想去公司', 'ទៅក្រុមហ៊ុន', { maxKhmerChars: 30 });
  assert.equal(dropPronounTime.meaningLoss, true);
  assert.ok(dropPronounTime.droppedClasses.includes('pronoun (first-person)'));
  assert.ok(dropPronounTime.droppedClasses.includes('negation'));
  assert.ok(dropPronounTime.droppedClasses.includes('time'));

  const fullOk = detectMuse4AIMeaningLoss('我今天不想去公司', 'ថ្ងៃនេះខ្ញុំមិនចង់ទៅក្រុមហ៊ុនទេ', { maxKhmerChars: 32 });
  assert.equal(fullOk.meaningLoss, false);

  // Content-too-short check without any noun word list
  const shortContent = detectMuse4AIMeaningLoss('老板开会讨论合同', 'ប្រជុំ', { maxKhmerChars: 24 });
  assert.equal(shortContent.meaningLoss, true);
  assert.ok(shortContent.droppedClasses.includes('content_too_short'));

  // Tight slot leading subject pronoun drop counts EVEN when ratio >= 70%
  const tightSubjDrop = detectMuse4AIMeaningLoss('我今天休沐', 'ថ្ងៃនេះឈប់', { maxKhmerChars: 10, durationSec: 0.74 });
  assert.equal(tightSubjDrop.meaningLoss, true);
  assert.ok(tightSubjDrop.ratio >= 0.70);
  assert.ok(tightSubjDrop.droppedClasses.includes('pronoun (first-person)'));

  const tightSubjOk = detectMuse4AIMeaningLoss('我今天休沐', 'ខ្ញុំសម្រាក', { maxKhmerChars: 10, durationSec: 0.74 });
  assert.equal(tightSubjOk.meaningLoss, false);

  const prompt = buildMuse4AITranslationPrompt({
    dialoguePayload: [{ index: 1, segmentId: 1, maxKhmerChars: 27, hardMaxKhmerChars: 27, sourceChineseToTranslate: '我们明天见面吧' }],
    effectiveGenre: 'modern',
  });
  assert.ok(prompt.length < MUSE4AI_MAX_PROMPT_CHARS, `Expected < ${MUSE4AI_MAX_PROMPT_CHARS}, got ${prompt.length}`);
  assert.match(prompt, new RegExp(MUSE4AI_PROMPT_VERSION));
  assert.match(prompt, /HARD RULES:/);
  assert.match(prompt, /80–100%/);
  assert.match(prompt, /BUDGET IS A HARD MAX, NOT A TARGET/);
  assert.match(prompt, /TIGHT SLOTS/);
  assert.match(prompt, /castRegistry/);
  // Confirm zero EP6-specific words were added to muse4aiClientService.js or its overlay
  // (shared DRAMA_DUBBING_SYSTEM_PROMPT from dubbingPromptRules.js is imported verbatim for Gemini parity).
  const fs = require('fs');
  const path = require('path');
  const serviceSrc = fs.readFileSync(path.join(__dirname, '../services/muse4aiClientService.js'), 'utf8');
  const overlayMarker = 'MUSE4AI EXECUTION OVERLAY';
  const overlayIdx = prompt.indexOf(overlayMarker);
  assert.ok(overlayIdx >= 0, 'Missing Muse4AI execution overlay in prompt');
  const overlayPart = prompt.slice(overlayIdx);
  for (const banned of ['逆子', '荷包', '登徒子', '休沐', '抢我', 'ទៅមើលកូនចង្រៃ']) {
    assert.equal(serviceSrc.includes(banned), false, `Found drama-specific hardcode in muse4aiClientService.js: ${banned}`);
    assert.equal(overlayPart.includes(banned), false, `Found drama-specific hardcode in Muse4AI overlay: ${banned}`);
  }
});
