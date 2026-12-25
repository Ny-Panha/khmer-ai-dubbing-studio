const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

const {
  retranslateSingleDialogue,
  retranslateBatchDialogues,
  isModelFallbackEligibleError,
} = require('../services/geminiService');
const scriptRoutes = require('../routes/scriptRoutes');

test('Retranslate Model Fallback & Route Error Mapping Suite', async (t) => {
  await t.test('1. isModelFallbackEligibleError classifies 429/503/504/404 vs 401/403/400 accurately', () => {
    assert.equal(isModelFallbackEligibleError({ status: 429, message: 'RESOURCE_EXHAUSTED' }), true);
    assert.equal(isModelFallbackEligibleError({ status: 503, message: 'Service Unavailable' }), true);
    assert.equal(isModelFallbackEligibleError({ status: 504, message: 'DEADLINE_EXCEEDED' }), true);
    assert.equal(isModelFallbackEligibleError({ status: 404, message: 'no longer available to new users' }), true);

    assert.equal(isModelFallbackEligibleError({ status: 401, message: 'API key not valid' }), false);
    assert.equal(isModelFallbackEligibleError({ status: 403, message: 'PERMISSION_DENIED' }), false);
    assert.equal(isModelFallbackEligibleError({ status: 400, message: 'Invalid argument' }), false);
  });

  await t.test('2. retranslateSingleDialogue cascades from 429 gemini-3.5-flash-lite to gemini-3.1-flash-lite', async () => {
    const attemptedModels = [];
    const mockAiClient = {
      models: {
        generateContent: async ({ model }) => {
          attemptedModels.push(model);
          if (model === 'gemini-3.5-flash-lite') {
            const err = new Error('{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}');
            err.status = 429;
            throw err;
          }
          return {
            text: JSON.stringify({
              chinese: '这五意凝天决想必适合你',
              options: [
                { style: 'classical', label: '🎭 សម្ដីកុនបុរាណ', text: 'ក្បាច់គុនទាំងប្រាំនេះពិតជាសក្តិសមនឹងអ្នកណាស់។' },
                { style: 'compact', label: '📝 ខ្លីចំអត្ថន័យ', text: 'វិជ្ជាទាំងប្រាំនេះសមនឹងអ្នក។' },
                { style: 'dramatic', label: '⚡ អារម្មណ៍តួអង្គ', text: 'វិជ្ជាប្រាំយ៉ាងនេះ ពិតជាត្រូវនឹងឯងមែន!' },
              ],
              note: '五意凝天决 = ក្បាច់គុន ឬវិជ្ជាពិសេស',
            }),
          };
        },
      },
    };

    const res = await retranslateSingleDialogue('这五意凝天决想必适合你', null, {
      aiClient: mockAiClient,
      fallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'],
      timeoutMs: 2000,
    });

    assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    assert.equal(res.modelUsed, 'gemini-3.1-flash-lite');
    assert.equal(res.options.length, 3);
    assert.ok(res.options[0].text.includes('សក្តិសម'));
  });

  await t.test('3. retranslateSingleDialogue cascades past 404 & 504 errors without failing prematurely', async () => {
    const attemptedModels = [];
    const mockAiClient = {
      models: {
        generateContent: async ({ model }) => {
          attemptedModels.push(model);
          if (model === 'gemini-3.5-flash-lite') {
            const err = new Error('This model is no longer available to new users');
            err.status = 404;
            throw err;
          }
          if (model === 'gemini-3.1-flash-lite') {
            const err = new Error('Deadline expired before operation could complete');
            err.status = 504;
            throw err;
          }
          return {
            text: JSON.stringify({
              chinese: '你好',
              options: [
                { style: 'classical', label: 'classical', text: 'សួស្តី!' },
                { style: 'compact', label: 'compact', text: 'ជម្រាបសួរ!' },
                { style: 'dramatic', label: 'dramatic', text: 'សួស្តីបង!' },
              ],
              note: '',
            }),
          };
        },
      },
    };

    const res = await retranslateSingleDialogue('你好', null, {
      aiClient: mockAiClient,
      fallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash'],
      timeoutMs: 2000,
    });

    assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash']);
    assert.equal(res.modelUsed, 'gemini-3.8-flash');
    assert.equal(res.options[0].text, 'សួស្តី!');
  });

  await t.test('4. retranslateSingleDialogue fails fast on 401 auth error without cascading', async () => {
    const attemptedModels = [];
    const mockAiClient = {
      models: {
        generateContent: async ({ model }) => {
          attemptedModels.push(model);
          const err = new Error('API key not valid (401)');
          err.status = 401;
          throw err;
        },
      },
    };

    await assert.rejects(
      () =>
        retranslateSingleDialogue('你好', null, {
          aiClient: mockAiClient,
          fallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
          timeoutMs: 2000,
        }),
      (err) => err.status === 401
    );

    assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite']);
  });

  await t.test('5. retranslateBatchDialogues cascades from 429 primary model to fallback model', async () => {
    const attemptedModels = [];
    const mockAiClient = {
      models: {
        generateContent: async ({ model }) => {
          attemptedModels.push(model);
          if (model === 'gemini-3.5-flash-lite') {
            const err = new Error('RESOURCE_EXHAUSTED 429');
            err.status = 429;
            throw err;
          }
          return {
            text: JSON.stringify([{ id: 1, khmerText: 'ក្បាច់គុននេះសមនឹងអ្នកណាស់' }]),
          };
        },
      },
    };

    const updated = await retranslateBatchDialogues(
      [{ id: 1, originalChineseText: '这五意凝天决想必适合你', startSec: 0, endSec: 2 }],
      null,
      {
        aiClient: mockAiClient,
        fallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
        timeoutMs: 2000,
      }
    );

    assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    assert.equal(updated[0].khmerText, 'ក្បាច់គុននេះសមនឹងអ្នកណាស់');
    assert.equal(updated[0].textStatus, 'retranslated');
  });

  await t.test('6. scriptRoutes formatRetranslateRouteError & Express validation/status codes', async () => {
    const quotaFormatted = scriptRoutes.formatRetranslateRouteError({
      status: 429,
      message: '{"error":{"code":429,"message":"Please retry in 14h17m0s.","status":"RESOURCE_EXHAUSTED"}}',
    });
    assert.equal(quotaFormatted.statusCode, 429);
    assert.equal(quotaFormatted.code, 'QUOTA_EXCEEDED');
    assert.ok(quotaFormatted.error.includes('429'));
    assert.ok(quotaFormatted.error.includes('14h17m0s'));
    assert.equal(quotaFormatted.error.includes('QuotaFailure'), false);

    const authFormatted = scriptRoutes.formatRetranslateRouteError({
      status: 401,
      message: 'API key not valid?key=AIzaFakeSecret123456',
    });
    assert.equal(authFormatted.statusCode, 401);
    assert.equal(authFormatted.code, 'INVALID_API_KEY');
    assert.equal(authFormatted.error.includes('AIzaFakeSecret'), false);

    const unavailableFormatted = scriptRoutes.formatRetranslateRouteError({
      status: 503,
      message: '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}',
    });
    assert.equal(unavailableFormatted.statusCode, 503);
    assert.equal(unavailableFormatted.code, 'UPSTREAM_UNAVAILABLE');
    assert.ok(unavailableFormatted.error.includes('503'));

    // Mount router cleanly and test missing chineseText 400 response
    const app = express();
    app.use(express.json());
    app.use('/api', scriptRoutes);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const resp = await fetch(`http://127.0.0.1:${port}/api/dubbing/retranslate-segment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chineseText: '   ' }),
      });
      assert.equal(resp.status, 400);
      const body = await resp.json();
      assert.equal(body.success, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await t.test('7. /api/dubbing/retranslate-all supports 1-click auto compact and updates segments', async () => {
    const mockAiClient = {
      models: {
        generateContent: async ({ contents }) => {
          assert.ok(contents[0].includes('Use skill khmer_dubbing_translation.'));
          assert.ok(contents[0].includes('maxKhmerChars'));
          return {
            text: JSON.stringify([
              { id: 1, khmerText: 'មួយប្រភេទ ៥០ពិន្ទុ' },
              { id: 2, khmerText: 'យកមកឱ្យយើងទាំង ៣' },
            ]),
          };
        },
      },
    };

    const updated = await retranslateBatchDialogues(
      [
        { id: 1, originalChineseText: '每种50分', startSec: 28, endSec: 30 },
        { id: 2, originalChineseText: '给本座三', startSec: 30, endSec: 32 },
      ],
      null,
      {
        aiClient: mockAiClient,
        style: 'compact',
        timeoutMs: 2000,
      }
    );

    assert.equal(updated.length, 2);
    assert.equal(updated[0].khmerText, 'មួយប្រភេទ ៥០ពិន្ទុ');
    assert.equal(updated[0].translationStyle, 'compact');
    assert.equal(updated[0].audioOutdated, true);
    assert.equal(updated[1].khmerText, 'យកមកឱ្យយើងទាំង ៣');
    assert.equal(updated[1].translationStyle, 'compact');
    assert.equal(updated[1].audioOutdated, true);
  });

  await t.test('8. Single-segment retranslate prioritizes Option #2 (compact / ខ្លីចំអត្ថន័យ) in prompt & auto-selects it in UI', async () => {
    let capturedContent = '';
    const mockAiClient = {
      models: {
        generateContent: async ({ contents }) => {
          capturedContent = String(contents?.[0] || '');
          return {
            text: JSON.stringify({
              chinese: '还愣着干什么',
              options: [
                { style: 'classical', label: '🎭 សម្ដីកុនបុរាណ', text: 'ហេតុអ្វីនៅស្ទាក់ស្ទើរទៀត?' },
                { style: 'compact', label: '📝 ខ្លីចំអត្ថន័យ', text: 'នៅចាំអីទៀត!' },
                { style: 'dramatic', label: '⚡ អារម្មណ៍តួអង្គ', text: 'នៅឈរភ្លឹកដល់ណាទៀត! ឆាប់ទៅ!' },
              ],
              note: '愣着 = ឈរភ្លឹក',
            }),
          };
        },
      },
    };

    const res = await retranslateSingleDialogue('还愣着干什么', null, {
      aiClient: mockAiClient,
      durationSec: 1.5,
      timeoutMs: 2000,
    });

    assert.ok(capturedContent.includes('Use skill khmer_dubbing_translation.'), 'Shared prompt must start with exact SKILL_PREFIX');
    assert.ok(capturedContent.includes('#2 ("compact")'), 'Shared prompt must define Option #2 compact style');
    assert.ok(capturedContent.includes('"slotSec":1.5') || capturedContent.includes('"durationSec":1.5'), 'Prompt content must include slotSec lip-sync budget');
    assert.ok(capturedContent.includes('"maxKhmerChars":23'), 'Prompt content must compute 15 ch/s maxKhmerChars budget');
    assert.equal(capturedContent.includes('maxKhmerWords'), false, 'Prompt must never use maxKhmerWords');
    assert.equal(res.maxKhmerChars, 23);
    assert.equal(res.maxKhmerWords, undefined);
    // Classical option (25ch) exceeded 23ch budget while compact option (12ch) passed -> best passing option promoted to options[0]
    assert.equal(res.options[0].text, 'នៅចាំអីទៀត!');
    assert.equal(res.options.some((o) => o.style === 'compact'), true);

    const fs = require('fs');
    const path = require('path');
    const clipSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/voice/ClipInspectorPanel.jsx'),
      'utf8'
    );
    const dubbingHookSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/hooks/audio-dubbing/useSegmentTextAndSplit.js'),
      'utf8'
    );
    assert.match(clipSrc, /buildDialogueContext/);
    assert.match(clipSrc, /handleApplyOption/);
    assert.match(dubbingHookSrc, /buildDialogueContext/);
    assert.match(dubbingHookSrc, /res\?\.options\?\.\[0\]\?\.text/);
  });

  await t.test('9. checkEpisodeHasCompactReady recognizes completed auto-compact even with manual/short cues & persists on disk', async () => {
    const fs = require('fs');
    const path = require('path');

    // Verify source code consistency across frontend components and helpers
    const helpersSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js'), 'utf8');
    const focusBarSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/BatchStageFocusBar.jsx'), 'utf8');
    const cardSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/BatchEpisodeCard.jsx'), 'utf8');
    const runnerCtxSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx'), 'utf8');
    const singleRunnerSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'), 'utf8');
    const routesSrc = fs.readFileSync(path.resolve(__dirname, '../routes/scriptRoutes.js'), 'utf8');

    assert.match(helpersSrc, /export function checkEpisodeHasCompactReady/);
    assert.match(focusBarSrc, /checkEpisodeHasCompactReady/);
    assert.match(cardSrc, /checkEpisodeHasCompactReady/);
    assert.match(runnerCtxSrc, /checkEpisodeHasCompactReady/);
    assert.match(singleRunnerSrc, /await refreshSeries\(\)/);
    assert.match(routesSrc, /freshTargetEp\.scriptData\.autoCompacted = true/);

    // Evaluate the actual helper, not a duplicate implementation.
    const helper = helpersSrc.slice(helpersSrc.indexOf('export function checkEpisodeHasCompactReady'), helpersSrc.indexOf('export function getEpisodeSegmentCount'));
    const { checkEpisodeHasCompactReady } = require('node:vm').runInNewContext(helper.replace('export function', 'function') + '; ({ checkEpisodeHasCompactReady });', {
      getStoredEpisodeSegments: ep => ep.segments || ep.scriptData?.segments || [],
      isSummaryEpisode: () => false,
      validateKhmerAcknowledgment: require("../utils/translationQuality").validateKhmerAcknowledgment,
    });
    const reviewed = { originalChineseText: '你好', khmer: 'សួស្តី!', compactReviewVersion: 'v11_surgical_polish', compactReviewedSource: '你好', compactReviewedText: 'សួស្តី!' };
    const ep = { scriptData: { segments: [reviewed, { userAdded: true, khmer: 'ម៉ាក់' }] } };
    assert.equal(checkEpisodeHasCompactReady(ep), true);
    assert.equal(checkEpisodeHasCompactReady({ scriptData: { autoCompacted: true } }), false);
    assert.equal(checkEpisodeHasCompactReady({ scriptData: { autoCompacted: true, segments: [reviewed, { ...reviewed, khmer: 'ប្ដូរអត្ថបទ' }] } }), false);
    assert.equal(checkEpisodeHasCompactReady({ scriptData: { segments: [reviewed, { ...reviewed, compactReviewVersion: undefined }] } }), false);
  });

  await t.test('10. Compact Khmer Dubbing enforces Option #2 prompt, 1:1 cue/sourceCueId/timestamp preservation, and rejects foreign script/mismatch', async () => {
    const inputCues = [
      {
        id: 'seg_1',
        sourceCueId: 'cue_001',
        originalChineseText: '我没事',
        khmerTranslatedText: 'ខ្ញុំមិនមានបញ្ហាអ្វីទេ',
        startSec: 1.0,
        endSec: 2.5,
      },
      {
        id: 'seg_2',
        sourceCueId: 'cue_002',
        originalChineseText: '你体内的那个家伙很危险',
        khmerTranslatedText: 'អ្នកដែលនៅក្នុងរាងកាយរបស់អ្នកនោះគឺគ្រោះថ្នាក់ណាស់',
        startSec: 2.6,
        endSec: 5.0,
      },
    ];

    let capturedPrompt = '';
    const validMockAi = {
      models: {
        generateContent: async ({ contents }) => {
          capturedPrompt = contents[0];
          return {
            text: JSON.stringify([
              { id: 'seg_1', sourceCueId: 'cue_001', khmerText: 'ខ្ញុំមិនអីទេ។' },
              { id: 'seg_2', sourceCueId: 'cue_002', khmerText: 'អាដែលនៅក្នុងខ្លួនកូននោះ គ្រោះថ្នាក់ណាស់។' },
            ]),
          };
        },
      },
    };

    const result = await retranslateBatchDialogues(inputCues, null, {
      aiClient: validMockAi,
      style: 'compact',
      timeoutMs: 2000,
    });

    assert.ok(capturedPrompt.includes('Use skill khmer_dubbing_translation.'));
    assert.ok(capturedPrompt.includes('1 cue in = 1 cue out'));
    assert.ok(capturedPrompt.includes('Previous 5 + next 5 cues'));
    assert.ok(capturedPrompt.includes('maxKhmerChars'));
    assert.equal(result.length, 2);
    assert.equal(result[0].id, 'seg_1');
    assert.equal(result[0].sourceCueId, 'cue_001');
    assert.equal(result[0].startSec, 1.0);
    assert.equal(result[0].endSec, 2.5);
    assert.equal(result[0].originalKhmerText, 'ខ្ញុំមិនមានបញ្ហាអ្វីទេ');
    assert.equal(result[0].khmerText, 'ខ្ញុំមិនអីទេ។');
    assert.equal(result[1].id, 'seg_2');
    assert.equal(result[1].sourceCueId, 'cue_002');
    assert.equal(result[1].startSec, 2.6);
    assert.equal(result[1].endSec, 5.0);
    assert.equal(result[1].originalKhmerText, 'អ្នកដែលនៅក្នុងរាងកាយរបស់អ្នកនោះគឺគ្រោះថ្នាក់ណាស់');
    assert.equal(result[1].khmerText, 'អាដែលនៅក្នុងខ្លួនកូននោះ គ្រោះថ្នាក់ណាស់។');

    // Reject mismatched cue count
    await assert.rejects(
      () => retranslateBatchDialogues(inputCues, null, {
        aiClient: {
          models: {
            generateContent: async () => ({
              text: JSON.stringify([{ id: 'seg_1', sourceCueId: 'cue_001', khmerText: 'ខ្ញុំមិនអីទេ។' }]),
            }),
          },
        },
        style: 'compact',
        timeoutMs: 2000,
      }),
      /Invalid batch dialogue output for cue id "seg_2"|EMPTY_TRANSLATION/i
    );

    // Reject Chinese, English, Thai, or Lao characters in khmerText
    for (const badText of ['ខ្ញុំមិនអីទេ 我没事', 'ខ្ញុំមិនអីទេ OK', 'ខ្ញុំមិនអីទេ สบายดี', 'ខ្ញុំមិនអីទេ ສະບາຍດີ']) {
      await assert.rejects(
        () => retranslateBatchDialogues([inputCues[0]], null, {
          aiClient: {
            models: {
              generateContent: async () => ({
                text: JSON.stringify([{ id: 'seg_1', sourceCueId: 'cue_001', khmerText: badText }]),
              }),
            },
          },
          style: 'compact',
          timeoutMs: 2000,
        }),
        /Invalid batch dialogue output for cue id "seg_1"/i
      );
    }
  });

  await t.test('11. Phase 2: formatRetranslateRouteError handles 401, 429, 503, 504, timeout, and unexpected errors without ReferenceError', () => {
    const cases = [
      { err: Object.assign(new Error('API key invalid'), { status: 401 }), expectedStatus: 401, expectedCode: 'INVALID_API_KEY' },
      { err: Object.assign(new Error('Quota exceeded'), { status: 429 }), expectedStatus: 429, expectedCode: 'QUOTA_EXCEEDED' },
      { err: Object.assign(new Error('Model overloaded'), { status: 503 }), expectedStatus: 503, expectedCode: 'UPSTREAM_UNAVAILABLE' },
      { err: Object.assign(new Error('Gateway Timeout'), { status: 504 }), expectedStatus: 504, expectedCode: 'UPSTREAM_TIMEOUT' },
      { err: Object.assign(new Error('Request timed out'), { name: 'TimeoutError', code: 'ETIMEDOUT' }), expectedStatus: 504, expectedCode: 'UPSTREAM_TIMEOUT' },
      { err: new Error('Unexpected JSON parser failure'), expectedStatus: 500, expectedCode: 'RETRANSLATE_FAILED' },
    ];
    for (const tc of cases) {
      const formatted = scriptRoutes.formatRetranslateRouteError(tc.err);
      assert.equal(formatted.statusCode, tc.expectedStatus, `Expected ${tc.expectedStatus} for ${tc.err.message}`);
      assert.equal(formatted.code, tc.expectedCode, `Expected ${tc.expectedCode} for ${tc.err.message}`);
      assert.equal(typeof formatted.error, 'string');
      assert.ok(formatted.error.length > 0);
    }
  });

  await t.test('12. Phase 2: retranslateBatchDialogues preserves batch 1 translations when batch 2 fails', async () => {
    const cues = [
      { id: 1, sourceCueId: 'cue_1', originalChineseText: '我没事', khmerTranslatedText: 'ខ្ញុំមិនមានបញ្ហាទេ', startSec: 0, endSec: 1.5 },
      { id: 2, sourceCueId: 'cue_2', originalChineseText: '结束了', khmerTranslatedText: 'វាបានបញ្ចប់ហើយ', startSec: 2, endSec: 3.5 },
    ];
    let callNum = 0;
    const mockAi = {
      models: {
        generateContent: async () => {
          callNum++;
          if (callNum === 1) {
            return { text: JSON.stringify([{ id: 1, sourceCueId: 'cue_1', khmerText: 'ខ្ញុំមិនអីទេ។' }]) };
          }
          const err = new Error('This model is currently experiencing high demand');
          err.status = 503;
          throw err;
        },
      },
    };

    let caughtErr = null;
    try {
      await retranslateBatchDialogues(cues, null, {
        aiClient: mockAi,
        batchSize: 1,
        fallbackModels: ['gemini-3.5-flash-lite'],
        style: 'compact',
        timeoutMs: 2000,
      });
    } catch (err) {
      caughtErr = err;
    }

    assert.ok(caughtErr, 'Expected batch 2 failure to throw');
    assert.equal(caughtErr.completedCount, 1);
    assert.deepEqual(caughtErr.completedIds, ['1']);
    assert.ok(Array.isArray(caughtErr.partialSegments));
    assert.equal(caughtErr.partialSegments[0].khmerText, 'ខ្ញុំមិនអីទេ។');
    assert.equal(caughtErr.partialSegments[0].originalKhmerText, 'ខ្ញុំមិនមានបញ្ហាទេ');
    assert.equal(caughtErr.partialSegments[1].khmerText, undefined);
    assert.equal(caughtErr.partialSegments[1].khmerTranslatedText, 'វាបានបញ្ចប់ហើយ');
  });

  await t.test('13. retranslateBatchDialogues rescues isolated non-Khmer script leak via targeted strict Khmer-only retry', async () => {
    const cues = [
      { id: 20, sourceCueId: 'cue_20', originalChineseText: '滨江小区可能有邪教组织', khmerTranslatedText: 'មានក្រុមបក្សពួកខុសច្បាប់', startSec: 10, endSec: 12 },
      { id: 21, sourceCueId: 'cue_21', originalChineseText: '刚刚很多居民都往地下停车场走', khmerTranslatedText: 'ប្រជាជននាំគ្នាទៅចំណតឡាន', startSec: 12, endSec: 14 },
    ];
    let calls = 0;
    const mockAi = {
      models: {
        generateContent: async () => {
          calls++;
          if (calls === 1) {
            return {
              text: JSON.stringify([
                { id: 20, sourceCueId: 'cue_20', khmerText: 'នៅ 滨江 មានក្រុមខុសច្បាប់' },
                { id: 21, sourceCueId: 'cue_21', khmerText: 'អ្នកភូមិសម្រុកទៅចំណតក្រោមដី' },
              ]),
            };
          }
          return {
            text: JSON.stringify([
              { id: 20, sourceCueId: 'cue_20', khmerText: 'នៅប៊ីនជាំងមានក្រុមអាថ៌កំបាំង' },
            ]),
          };
        },
      },
    };

    const result = await retranslateBatchDialogues(cues, null, {
      aiClient: mockAi,
      style: 'compact',
      timeoutMs: 2000,
    });
    assert.equal(calls, 2);
    assert.equal(result[0].khmerText, 'នៅប៊ីនជាំងមានក្រុមអាថ៌កំបាំង');
    assert.equal(result[1].khmerText, 'អ្នកភូមិសម្រុកទៅចំណតក្រោមដី');
  });
  await t.test('14. Compact rescue retries only a known mistranslated idiom or punctuation-only output', async () => {
    const cues = [
      { id: 31, sourceCueId: 'cue_31', originalChineseText: '服气了没', startSec: 0, endSec: 2 },
      { id: 32, sourceCueId: 'cue_32', originalChineseText: '全家都知道了', startSec: 2, endSec: 4 },
      { id: 33, sourceCueId: 'cue_33', originalChineseText: '结束了', startSec: 4, endSec: 5 },
    ];
    let calls = 0;
    const aiClient = { models: { generateContent: async () => {
      calls++;
      return { text: JSON.stringify(calls === 1 ? [
        { id: 31, sourceCueId: 'cue_31', khmerText: 'ចាំបាច់ហើយឬនៅ?' },
        { id: 32, sourceCueId: 'cue_32', khmerText: 'អ្នកផ្ទះដឹងអស់ហើយ។' },
        { id: 33, sourceCueId: 'cue_33', khmerText: '។' },
      ] : [
        { id: 31, sourceCueId: 'cue_31', khmerText: 'ព្រមចាញ់នៅ?' },
        { id: 33, sourceCueId: 'cue_33', khmerText: 'ចប់ហើយ។' },
      ]) };
    } } };
    const output = await retranslateBatchDialogues(cues, null, { aiClient, style: 'compact', timeoutMs: 2000 });
    assert.equal(calls, 2);
    assert.deepEqual(output.map(s => s.khmerText), ['ព្រមចាញ់នៅ?', 'អ្នកផ្ទះដឹងអស់ហើយ។', 'ចប់ហើយ។']);
    assert.deepEqual(output.map(s => s.sourceCueId), cues.map(s => s.sourceCueId));
  });

  await t.test('15. Compact 130-cue batch preserves exact identifiers, timings and count', async () => {
    const cues = Array.from({ length: 130 }, (_, i) => ({
      id: i + 1, sourceCueId: 'cue_' + (i + 1),
      originalChineseText: '才领证一天就来离', startSec: i * 4, endSec: i * 4 + 3,
    }));
    let calls = 0;
    const km = 'ទើបចុះសំបុត្ររៀបការបានមួយថ្ងៃ មកលែងលះហើយ?';
    const aiClient = { models: { generateContent: async () => {
      const batch = cues.slice(calls * 25, (calls + 1) * 25);
      calls++;
      return { text: JSON.stringify(batch.map(s => ({ id: s.id, sourceCueId: s.sourceCueId, khmerText: km }))) };
    } } };
    const output = await retranslateBatchDialogues(cues, null, { aiClient, style: 'compact', timeoutMs: 2000 });
    assert.equal(calls, 6);
    assert.equal(output.length, 130);
    assert.deepEqual(output.map(s => [s.id, s.sourceCueId, s.startSec, s.endSec]), cues.map(s => [s.id, s.sourceCueId, s.startSec, s.endSec]));
    assert.ok(output.every(s => s.khmerText === km && s.translationStyle === 'compact'));
  });

  await t.test('16. Natural question endings reject unwanted particles and normalize manual retranslation', () => {
    const { validateKhmerTranslationQuality } = require('../utils/translationQuality');
    const { sanitizeKhmerDialogue } = require('../services/geminiService');
    for (const bad of ['បងមិនអីទេហ្ដេស?', 'បងមិនអីទេហ្តេស?']) {
      assert.equal(validateKhmerTranslationQuality(bad, '你没事吧').code, 'UNNATURAL_QUESTION_ENDING');
      assert.equal(sanitizeKhmerDialogue(bad, '你没事吧'), 'បងមិនអីទេ?');
    }
    assert.equal(validateKhmerTranslationQuality('បងមិនអីទេមែនទេ?', '你没事吧').valid, true);
    assert.equal(sanitizeKhmerDialogue('បងមិនអីទេមែនទេ?', '你没事吧'), 'បងមិនអីទេមែនទេ?');
  });

  await t.test('17. Surgical polish reviews 106 cues in 45/45/16 batches and returns only edits', async () => {
    const cues = Array.from({ length: 106 }, (_, i) => ({
      id: i + 1, sourceCueId: 'cue_' + (i + 1),
      originalChineseText: '你没事吧', khmer: i === 7 ? 'បងមិនអីទេហ្ដេស?' : 'មិនអីទេ?',
      speakerGender: i % 2 === 0 ? 'FEMALE' : 'MALE',
      startSec: i * 3, endSec: i * 3 + 2, audioOutdated: false, audioPath: 'audio/' + i + '.mp3',
    }));
    const sizes = [];
    const models = [];
    let capturedContext = null;
    const aiClient = { models: { generateContent: async ({ model, contents }) => {
      models.push(model);
      const input = JSON.parse(contents[0].split('\n').at(-1));
      capturedContext = input.fullEpisodeDialogueContext;
      sizes.push(input.cuesToReview.length);
      return { text: JSON.stringify(input.cuesToReview.filter(s => s.mustFix)
        .map(s => ({ id: s.id, sourceCueId: s.sourceCueId, khmerText: 'មិនអីទេ?' }))) };
    } } };
    const options = { aiClient, smartReview: true, fallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.5-flash'], timeoutMs: 2000 };
    const output = await retranslateBatchDialogues(cues, null, options);
    assert.deepEqual(sizes, [45, 45, 16]);
    assert.ok(models.every(m => m === 'gemini-3.5-flash'));
    assert.equal(capturedContext.length, cues.length);
    assert.deepEqual(
      Object.keys(capturedContext[0]),
      ['id', 'speakerGender', 'slotDurationSec', 'khmerText']
    );
    assert.equal(capturedContext[0].speakerGender, 'FEMALE');
    assert.equal(capturedContext[0].slotDurationSec, 2);
    assert.deepEqual(output.map(s => [s.id, s.sourceCueId, s.startSec, s.endSec, s.audioPath]), cues.map(s => [s.id, s.sourceCueId, s.startSec, s.endSec, s.audioPath]));
    assert.equal(output.filter(s => s.compactReviewDecision === 'fixed').length, 1);
    assert.equal(output.filter(s => s.audioOutdated).length, 1);
    assert.equal(output[7].khmer, 'មិនអីទេ?');
    assert.equal(output[0].khmer, cues[0].khmer);
    await retranslateBatchDialogues(output, null, options);
    assert.deepEqual(sizes, [45, 45, 16], 'Already-reviewed unchanged cues must use zero requests');
    const edited = output.map((s, i) => i === 0 ? { ...s, khmer: 'មិនអីទេមែនទេ?' } : s);
    await retranslateBatchDialogues(edited, null, options);
    assert.deepEqual(sizes, [45, 45, 16, 1]);
  });

  await t.test('18. Surgical polish rejects omitted required fixes and invalid edit output', async () => {
    const cues = [{ id: 1, sourceCueId: 'a', originalChineseText: '你没事吧', khmer: 'មិនអីទេហ្ដេស?' }];
    for (const response of [[], [{ id: 1, sourceCueId: 'a', khmerText: '' }], [{ id: 1, sourceCueId: 'wrong', khmerText: 'មិនអីទេ?' }]]) {
      const aiClient = { models: { generateContent: async () => ({ text: JSON.stringify(response) }) } };
      await assert.rejects(() => retranslateBatchDialogues(cues, null, { aiClient, smartReview: true, fallbackModels: ['gemini-3.5-flash'], timeoutMs: 2000 }), /Smart compact/);
    }
  });

  await t.test('Surgical polish handles Khmer-only imported scripts with a sparse edit response', async () => {
    let promptPayload;
    const cues = [
      { id: 'natural', originalChineseText: 'សួស្តី បង!', khmerText: 'សួស្តី បង!', startSec: 0, endSec: 1, speakerGender: 'FEMALE' },
      { id: 'awkward', originalChineseText: 'ពួកយើងជិះតាក់ស៊ីទៅទៅ?', khmerText: 'ពួកយើងជិះតាក់ស៊ីទៅទៅ?', startSec: 1, endSec: 2, speakerGender: 'MALE' },
      { id: 'name', originalChineseText: '小美', khmerText: 'ស៊ាវម៉ី!', startSec: 2, endSec: 2.5, speakerGender: 'FEMALE' },
    ];
    const aiClient = { models: { generateContent: async ({ contents }) => {
      promptPayload = JSON.parse(contents[0].split('\n').at(-1));
      const cue = promptPayload.cuesToReview.find(s => s.id === 'awkward');
      return { text: JSON.stringify([{ id: cue.id, sourceCueId: cue.sourceCueId, khmerText: 'ពួកយើងជិះតាក់ស៊ីទៅ?' }]) };
    } } };
    const output = await retranslateBatchDialogues(cues, null, {
      aiClient, smartReview: true, fallbackModels: ['gemini-3.5-flash'], timeoutMs: 2000,
    });

    assert.equal(output.length, cues.length);
    assert.deepEqual(output.map(s => s.id), cues.map(s => s.id));
    assert.equal(output[0].khmerText, cues[0].khmerText);
    assert.equal(output[1].khmerText, 'ពួកយើងជិះតាក់ស៊ីទៅ?');
    assert.equal(output[1].audioOutdated, true);
    assert.equal(output[2].khmerText, cues[2].khmerText);
    assert.notEqual(output[2].khmerText.trim(), '');
    assert.equal(promptPayload.cuesToReview.find(s => s.id === 'awkward').sourceChinese, '');
    assert.equal(promptPayload.fullEpisodeDialogueContext.length, cues.length);
  });

  await t.test('Surgical polish preserves natural ready audio and short name cues while marking only edited text stale', async () => {
    const { applySurgicalPolishToSegment } = require('../services/episode/surgicalPolish');
    const readyMetadata = {
      audioUrl: '/audio/ready.mp3',
      audioPath: 'audio/ready.mp3',
      audioDurationSec: 1.4,
      appliedSpeed: 1.05,
      autoFitted: true,
      ttsStatus: 'ready',
      audioOutdated: false,
    };
    const original = {
      id: 1,
      originalChineseText: '你没事吧',
      khmerText: 'មិនអីទេ?',
      ...readyMetadata,
    };
    const natural = applySurgicalPolishToSegment(original, {
      ...original,
      compactReviewVersion: 'v11_surgical_polish',
      compactReviewedSource: '你没事吧',
      compactReviewedText: 'មិនអីទេ?',
    });
    assert.deepEqual(
      Object.fromEntries(Object.keys(readyMetadata).map(key => [key, natural[key]])),
      readyMetadata
    );

    const changed = applySurgicalPolishToSegment(original, {
      ...original,
      khmerText: 'បងសុខសប្បាយទេ?',
      compactReviewVersion: 'v11_surgical_polish',
      compactReviewedSource: '你没事吧',
      compactReviewedText: 'បងសុខសប្បាយទេ?',
    });
    assert.equal(changed.ttsStatus, 'outdated');
    assert.equal(changed.audioOutdated, true);
    assert.equal(changed.audioUrl, readyMetadata.audioUrl);
    assert.equal(changed.audioPath, readyMetadata.audioPath);
    assert.equal(changed.audioDurationSec, readyMetadata.audioDurationSec);
    assert.equal(changed.appliedSpeed, readyMetadata.appliedSpeed);
    assert.equal(changed.autoFitted, readyMetadata.autoFitted);

    const nameCall = { id: 2, originalChineseText: '小美', khmerText: 'ស៊ាវម៉ី!' };
    const keptName = applySurgicalPolishToSegment(nameCall, {
      ...nameCall,
      compactReviewVersion: 'v11_surgical_polish',
      compactReviewedSource: '小美',
      compactReviewedText: 'ស៊ាវម៉ី!',
    });
    const output = [natural, keptName];
    assert.equal(output.length, 2);
    assert.equal(output[1].khmerText, nameCall.khmerText);
    assert.notEqual(output[1].khmerText.trim(), '');
  });

  await t.test('V10 rejects title inflation, Latin leaks and lost source meaning', () => {
    const { validateKhmerTranslationQuality: check } = require('../utils/translationQuality');
    const cases = [
      ['阿姨对我挺好的', 'លោកជំទាវល្អចំពោះខ្ញុំណាស់។', 'អ្នកមីងល្អចំពោះខ្ញុំណាស់។'],
      ['我上辈子肯定欠她的', 'ខ្ញុំធ្លាប់ស្គាល់នាង។', 'ជាតិមុនខ្ញុំច្បាស់ជាជំពាក់នាងហើយ។'],
      ['那就好有事别拿我撒气', 'ល្អហើយ Koman ដាក់ខ្ញុំ។', 'អ៊ីចឹងល្អហើយ មានរឿងអីកុំមកជះកំហឹងដាក់ខ្ញុំ។'],
      ['雪姨在楼下等你', 'មីងស្វេកំពុងចាំនៅទីនេះ។', 'មីងស្វេកំពុងចាំអ្នកនៅជាន់ក្រោម។'],
    ];
    for (const [source, bad, good] of cases) {
      assert.equal(check(bad, source).valid, false, bad);
      assert.equal(check(good, source).valid, true, good);
    }
    assert.equal(check('មានរឿង Koman។', '有事').code, 'FOREIGN_LATIN_LEAK');
    assert.equal(check('លោកជំទាវមកដល់ហើយ។', '夫人到了').valid, true);
  });
  await t.test('V10 manual translation retries only invalid styles and preserves good compact text', async () => {
    let calls = 0;
    const source = '阿姨对我挺好的';
    const aiClient = { models: { generateContent: async ({ contents }) => {
      calls++;
      if (calls === 1) return { text: JSON.stringify({ chinese: source, options: [
        { style: 'classical', text: 'លោកជំទាវល្អចំពោះខ្ញុំ។' },
        { style: 'compact', text: 'អ្នកមីងល្អចំពោះខ្ញុំណាស់។' },
        { style: 'dramatic', text: 'អ្នកមីង Koman ល្អចំពោះខ្ញុំ។' },
      ] }) };
      assert.match(contents[0], /KINSHIP_TITLE_MISMATCH/);
      assert.match(contents[0], /FOREIGN_LATIN_LEAK/);
      return { text: JSON.stringify({ chinese: source, options: [
        { style: 'classical', text: 'អ្នកមីងល្អចំពោះខ្ញុំណាស់។' },
        { style: 'compact', text: 'កុំប្ដូរឃ្លាល្អ។' },
        { style: 'dramatic', text: 'អ្នកមីងពិតជាល្អចំពោះខ្ញុំមែន។' },
      ] }) };
    } } };
    const result = await retranslateSingleDialogue(source, null, { aiClient, fallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.5-flash'], timeoutMs: 2000 });
    assert.equal(calls, 2);
    assert.deepEqual(result.options.map(o => o.style), ['classical', 'compact', 'dramatic']);
    assert.equal(result.options[1].text, 'អ្នកមីងល្អចំពោះខ្ញុំណាស់។');
  });

});


test('acknowledgments are single responses and respect only verified speaker gender', () => {
  const { validateKhmerAcknowledgment: check, validateKhmerTranslationQuality } = require('../utils/translationQuality');
  const male = { verifiedSpeakerGender: 'male' };
  const female = { verifiedSpeakerGender: 'female' };
  for (const text of ['បាទ ចាស។', 'បាទ/ចាស', 'ចាស បាទ!', 'បាទចាស']) {
    assert.equal(check(text, '哎好').code, 'MIXED_ACKNOWLEDGMENT');
    assert.equal(validateKhmerTranslationQuality(text, '哎好').valid, false);
  }
  assert.equal(check('បាទ។', '哎好', male).valid, true);
  assert.equal(check('ចាស។', '好的', female).valid, true);
  assert.equal(check('ចាស។', '哎好', male).code, 'ACKNOWLEDGMENT_GENDER_MISMATCH');
  assert.equal(check('បាទ។', '好的', female).code, 'ACKNOWLEDGMENT_GENDER_MISMATCH');
  assert.equal(check('បាន។', '哎好', male).valid, true);
  assert.equal(check('អូ បាន។', '哎好', {}).valid, true);
  assert.equal(check('ចាស។', '好的', { voiceGender: 'male', speakerReviewNeeded: true }).valid, true);
  assert.equal(check('ពាក្យបាទ និងចាស។', '这两个词').valid, true);
});
