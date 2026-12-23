'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  computeHardKhmerCharBudget,
} = require('../utils/dubbingPromptRules');
const {
  computeMaxFitKhmerChars,
  computeKhmerSlotBudget,
  getSegmentEffectiveDuration,
  cleanKhmerDialogueText,
  getCachedTranslation,
  setCachedTranslation,
  getTranslationCacheDir,
  getTranslationCacheKey,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const {
  generateModeSpecificScript,
  buildSingleLineRescueFeedback,
} = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { translateAndValidateKhmer } = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');
const { spokenKhmerIssue } = require('../services/pipeline/spokenKhmer');
const { GENERATION_MODES } = require('../services/pipeline/pipelineTypes');

test('1. Duration budget formula aligns 13 ch/s target with empirical EP6 <=1.25x Edge TTS ceiling', () => {
  // Rule 5 prompt target stays exact (13 ch/s clamped to [6, 78])
  assert.equal(computeHardKhmerCharBudget(0.44), 6);
  assert.equal(computeHardKhmerCharBudget(0.72), 9);
  assert.equal(computeHardKhmerCharBudget(0.96), 12);
  assert.equal(computeHardKhmerCharBudget(1.56), 20);
  assert.equal(computeHardKhmerCharBudget(2.05), 27);
  assert.equal(computeHardKhmerCharBudget(6.0), 78);

  // Empirical EP6 fit ceiling (natDur = 0.164 + 0.0628 * len) catches overflowing EP6 lines
  // while allowing comfortable <=1.18x lines without pointless retries.
  const overflowingEp6Cases = [
    { id: 1, dur: 2.05, chars: 55 },
    { id: 2, dur: 1.68, chars: 49 },
    { id: 6, dur: 0.72, chars: 29 },
    { id: 14, dur: 0.96, chars: 37 },
    { id: 15, dur: 0.78, chars: 30 },
    { id: 19, dur: 1.56, chars: 48 },
    { id: 37, dur: 0.80, chars: 26 },
  ];
  for (const c of overflowingEp6Cases) {
    const budget = computeKhmerSlotBudget(c.dur);
    assert.equal(budget.hardMaxKhmerChars, budget.maxKhmerChars);
    assert.ok(budget.maxFitKhmerChars >= budget.maxKhmerChars);
    assert.ok(
      c.chars > budget.maxFitKhmerChars,
      `EP6 #${c.id} (${c.chars}ch/${c.dur}s) must exceed maxFit=${budget.maxFitKhmerChars}`
    );
  }

  const fittingEp6Cases = [
    { id: 11, dur: 1.86, chars: 31 },
    { id: 17, dur: 0.80, chars: 11 },
    { id: 21, dur: 0.75, chars: 9 },
    { id: 26, dur: 1.41, chars: 18 },
    { id: 31, dur: 0.65, chars: 8 },
  ];
  for (const c of fittingEp6Cases) {
    const budget = computeKhmerSlotBudget(c.dur);
    assert.ok(
      c.chars <= budget.maxFitKhmerChars,
      `EP6 #${c.id} (${c.chars}ch/${c.dur}s) should fit within maxFit=${budget.maxFitKhmerChars}`
    );
  }

  // Own-slot duration respects next segment startSec and never borrows neighbor time
  assert.equal(
    getSegmentEffectiveDuration(
      [
        { startSec: 1.0, endSec: 3.0, duration: 2.0 },
        { startSec: 2.1, endSec: 3.5, duration: 1.4 },
      ],
      0
    ),
    1.1
  );
  assert.equal(computeMaxFitKhmerChars(0.4), 6);
  assert.equal(computeMaxFitKhmerChars(4.5), 78);

  // Live EP6 #30 (50ch with internal '!' pause in 2.80s -> real TTS 4.52s) and #33 (20ch in 1.14s -> real TTS 1.47s)
  const ep30Text = 'ចាំសិន! ពួកឯងពីរនាក់ហ្នឹង នរណាជាអ្នកលួចថង់លុយនរណា?';
  const ep30Fit = computeMaxFitKhmerChars(2.80, 1.25, ep30Text);
  assert.ok(ep30Text.length > ep30Fit, `EP6 #30 (${ep30Text.length}ch w/ internal '!') must exceed maxFit=${ep30Fit}`);
  assert.ok(ep30Fit < computeMaxFitKhmerChars(2.80), 'Internal sentence stop must shrink maxFit budget');

  const ep33Text = 'វាចេះតែមកដោះខោខ្ញុំ!';
  const ep33Fit = computeMaxFitKhmerChars(1.14, 1.25, ep33Text);
  assert.ok(ep33Text.length > ep33Fit, `EP6 #33 (${ep33Text.length}ch/1.14s) must exceed maxFit=${ep33Fit}`);
});

test('7. Retry promotes working Flash-Lite model and still runs Round 2 after one slice hits 503/timeout', async () => {
  const cues = Array.from({ length: 27 }, (_, idx) => ({
    id: idx + 1,
    segmentId: idx + 1,
    sourceCueId: `r_${idx + 1}`,
    startSec: idx * 1.2,
    endSec: idx * 1.2 + 0.8,
    duration: 0.8,
    originalChineseText: `第${idx + 1}句`,
  }));
  const retryRoundsSeen = [];
  const modelsSeenInRound2 = [];
  let inRound2 = false;
  let r1BatchCalls = 0;

  const mockAiClient = {
    models: {
      generateContent: async ({ model, contents }) => {
        const prompt = String(contents[0] || '');
        if (!prompt.includes('RECOVER MISSING OR BROKEN KHMER DIALOGUE SEGMENTS')) {
          // Batch 1 succeeds on 3.1-flash-lite; 3.5-flash-lite returns 503
          if (model === 'gemini-3.5-flash-lite') {
            throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
          }
          const match = prompt.match(/INPUT SEGMENTS TO TRANSLATE \(Batch \d+\):\n([^\n]+)\n\nReturn JSON ONLY/);
          const items = match ? JSON.parse(match[1]) : [];
          return {
            text: JSON.stringify({
              segments: items.map((item) => ({
                index: item.index,
                segmentId: item.segmentId,
                sourceCueId: item.sourceCueId,
                speaker: 'តួឯកស្រី',
                gender: 'female',
                // 26ch > maxFit(0.8)=13
                khmerText: 'ហ៊ឹស ក្រៅពីហ្នឹងមានអ្នកណា!',
              })),
            }),
          };
        }
        const bMatch = prompt.match(/Retry Batch (\d+)\/(\d+)\):\n([^\n]+)\n\nReturn JSON ONLY/);
        const bNum = bMatch ? Number(bMatch[1]) : 1;
        const bTotal = bMatch ? Number(bMatch[2]) : 1;
        const items = bMatch ? JSON.parse(bMatch[3]) : [];
        if (bNum === 1 && r1BatchCalls === 0) {
          r1BatchCalls++;
          retryRoundsSeen.push(`r1_b${bNum}/${bTotal}:${model}`);
          // Shorten first 20 to fit, leave 5 partially shortened (still > 13)
          return {
            text: JSON.stringify({
              segments: items.map((item, i) => ({
                index: item.index,
                segmentId: item.segmentId,
                sourceCueId: item.sourceCueId,
                speaker: 'តួឯកស្រី',
                gender: 'female',
                khmerText: i < 20 ? 'អ្នកណា?' : 'ក្រៅពីហ្នឹងមានអ្នកណា?',
              })),
            }),
          };
        }
        if (r1BatchCalls === 1 && bNum === 2) {
          // Tail slice hits 503/timeout on every model -> must NOT abort Round 2!
          retryRoundsSeen.push(`r1_b2_fail:${model}`);
          if (model === 'gemini-3.6-flash') inRound2 = true;
          throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
        }
        inRound2 = true;
        modelsSeenInRound2.push(model);
        retryRoundsSeen.push(`r2:${model}`);
        return {
          text: JSON.stringify({
            segments: items.map((item) => ({
              index: item.index,
              segmentId: item.segmentId,
              sourceCueId: item.sourceCueId,
              speaker: 'តួឯកស្រី',
              gender: 'female',
              khmerText: 'អ្នកណា?',
            })),
          }),
        };
      },
    },
  };

  const result = await generateModeSpecificScript({
    mode: GENERATION_MODES.MODE_A_DIALOGUE,
    generationMode: GENERATION_MODES.FAST_OCR,
    reconciledSegments: cues,
    durationSec: 35,
    aiClient: mockAiClient,
    modelName: 'gemini-3.5-flash-lite',
    useTranslationCache: false,
    retryDelayMs: 0,
  });

  assert.equal(inRound2, true, `Expected Round 2 to run after tail slice 503; saw ${retryRoundsSeen.join(', ')}`);
  assert.equal(modelsSeenInRound2[0], 'gemini-3.1-flash-lite', `Expected proven working 3.1-flash-lite first in Round 2; saw ${modelsSeenInRound2.join(', ')}`);
  assert.equal(result.translationReport.overBudgetCount, 0);
  assert.equal(result.translationReport.translatedCount, 27);
});

test('2. cleanKhmerDialogueText converts single trailing ASCII dot after Khmer to ។ without touching ellipsis or Latin', () => {
  assert.equal(cleanKhmerDialogueText('ប្រច័ណ្ឌថាខ្ញុំលួចថង់លុយគេ.'), 'ប្រច័ណ្ឌថាខ្ញុំលួចថង់លុយគេ។');
  assert.equal(cleanKhmerDialogueText('និយាយមិនត្រូវក៏វាយ.'), 'និយាយមិនត្រូវក៏វាយ។');
  assert.equal(cleanKhmerDialogueText('គេសន្លប់ពីរថ្ងៃហើយ.'), 'គេសន្លប់ពីរថ្ងៃហើយ។');
  assert.equal(cleanKhmerDialogueText('ចាំទៅលេង.'), 'ចាំទៅលេង។');
  // Preserve ellipsis, decimals, and Latin abbreviations
  assert.equal(cleanKhmerDialogueText('អត់ទេ ខ្ញុំចង់ថា...'), 'អត់ទេ ខ្ញុំចង់ថា...');
  assert.equal(cleanKhmerDialogueText('គេមកពី US.'), 'គេមកពី US.');
  assert.equal(cleanKhmerDialogueText('តម្លៃ ៣.៥.'), 'តម្លៃ ៣.៥.');
});

test('3. Stage 6 auto-shortens over-budget lines via bounded retry while leaving short valid lines & manual text untouched', async () => {
  const retryPrompts = [];
  const capturedPayloads = [];
  let mainPrompt = '';
  const mockAiClient = {
    models: {
      generateContent: async ({ contents }) => {
        const prompt = String(contents[0] || '');
        if (prompt.includes('RECOVER MISSING OR BROKEN KHMER DIALOGUE SEGMENTS')) {
          retryPrompts.push(prompt);
          const match = prompt.match(/Retry Batch \d+\/\d+\):\n([^\n]+)\n\nReturn JSON ONLY/);
          const items = match ? JSON.parse(match[1]) : [];
          capturedPayloads.push(items);
          return {
            text: JSON.stringify({
              segments: items.map((item) => {
                if (item.sourceCueId === 'c1') {
                  return { index: item.index, segmentId: item.segmentId, sourceCueId: 'c1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'ប្រហែលអាខូចឆក់ថង់លុយថ្ងៃមុន។' };
                }
                if (item.sourceCueId === 'c2') {
                  return { index: item.index, segmentId: item.segmentId, sourceCueId: 'c2', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'មានអ្នកណា?' };
                }
                if (item.sourceCueId === 'c5') {
                  return { index: item.index, segmentId: item.segmentId, sourceCueId: 'c5', speaker: 'តួប្រុស', gender: 'male', khmerText: 'ដល់ទីនេះហ្អេ?' };
                }
                return { index: item.index, segmentId: item.segmentId, sourceCueId: item.sourceCueId, khmerText: 'បានហើយ។' };
              }),
            }),
          };
        }
        mainPrompt = prompt;
        return {
          text: JSON.stringify({
            summary: 'test',
            detectedGenre: 'ancient',
            segments: [
              // c1: 55ch in 2.05s (maxFit=38) -> must shorten
              { index: 1, segmentId: 1, sourceCueId: 'c1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'ប្រហែលជាអាមនុស្សខូចដែលដណ្តើមថង់លុយខ្ញុំថ្ងៃមុនហ្នឹងហើយ.' },
              // c2: 29ch in 0.72s (maxFit=11) -> must shorten
              { index: 2, segmentId: 2, sourceCueId: 'c2', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'ហ៊ឹស ក្រៅពីហ្នឹងមានអ្នកណាទៀត!' },
              // c3: short valid line (8ch in 1.2s) -> untouched, NOT in retry payload
              { index: 3, segmentId: 3, sourceCueId: 'c3', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'កុំភ័យ!' },
              // c4: manual text override (48ch in 0.9s) -> strictly untouched
              // c5: manual speaker/voice lock ONLY (not manual text!) -> text shortened, speaker/voice kept
              { index: 5, segmentId: 5, sourceCueId: 'c5', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'ហ៊ានមករកដល់ទីនេះដោយខ្លួនឯងហ្អេ៎!' },
            ],
          }),
        };
      },
    },
  };

  const result = await generateModeSpecificScript({
    mode: GENERATION_MODES.MODE_A_DIALOGUE,
    generationMode: GENERATION_MODES.FAST_OCR,
    reconciledSegments: [
      { id: 1, segmentId: 1, sourceCueId: 'c1', startSec: 0.14, endSec: 2.19, duration: 2.05, originalChineseText: '估计就是那天那个抢我荷包的登徒子' },
      { id: 2, segmentId: 2, sourceCueId: 'c2', startSec: 2.25, endSec: 2.97, duration: 0.72, originalChineseText: '哼还能有谁' },
      { id: 3, segmentId: 3, sourceCueId: 'c3', startSec: 3.10, endSec: 4.30, duration: 1.20, originalChineseText: '别怕' },
      {
        id: 4,
        segmentId: 4,
        sourceCueId: 'c4',
        startSec: 4.40,
        endSec: 5.30,
        duration: 0.90,
        originalChineseText: '这句是我手动改的',
        khmerTranslatedText: 'នេះជាអត្ថបទខ្មែរវែងដែលអ្នកប្រើបានកែដោយដៃផ្ទាល់ខ្លួន។',
        khmerText: 'នេះជាអត្ថបទខ្មែរវែងដែលអ្នកប្រើបានកែដោយដៃផ្ទាល់ខ្លួន។',
        manualTextOverridden: true,
        translationSource: 'manual',
      },
      {
        id: 5,
        segmentId: 5,
        sourceCueId: 'c5',
        startSec: 5.50,
        endSec: 6.72,
        duration: 1.22,
        originalChineseText: '主动送上门来了',
        speaker: 'តួប្រុស',
        voiceGender: 'male',
        voiceId: 'km-KH-PisethNeural',
        manualCharacterOverridden: true,
      },
    ],
    durationSec: 8,
    aiClient: mockAiClient,
    modelName: 'gemini-3.5-flash-lite',
    useTranslationCache: false,
    retryDelayMs: 0,
  });

  // Prompt no longer labels maxKhmerChars as SOFT TARGETS
  assert.doesNotMatch(mainPrompt, /\(SOFT TARGETS\)/);
  assert.match(mainPrompt, /HARD DURATION BUDGET/);

  // Exactly 1 retry round ran for c1, c2, c5 only (NOT c3 short, NOT c4 manual text)
  assert.equal(retryPrompts.length, 1);
  assert.deepEqual(capturedPayloads[0].map((i) => i.sourceCueId), ['c1', 'c2', 'c5']);
  assert.equal(capturedPayloads[0][0].shortenForDuration, true);
  assert.equal(capturedPayloads[0][0].currentCharCount, 55);
  assert.match(capturedPayloads[0][0].previousAttemptRejectedBecause, /OVER_DURATION_BUDGET/);

  const byId = Object.fromEntries(result.scriptSegments.map((s) => [s.sourceCueId, s]));
  // c1 shortened + trailing dot fixed to ។
  assert.equal(byId.c1.khmerText, 'ប្រហែលអាខូចឆក់ថង់លុយថ្ងៃមុន។');
  assert.equal(byId.c1.reviewNeeded, false);
  // c2 shortened to fit 0.72s (maxFit=11)
  assert.equal(byId.c2.khmerText, 'មានអ្នកណា?');
  assert.equal(byId.c2.reviewNeeded, false);
  // c3 untouched
  assert.equal(byId.c3.khmerText, 'កុំភ័យ!');
  assert.equal(byId.c3.reviewNeeded, false);
  // c4 manual edit untouched & unflagged
  assert.equal(byId.c4.khmerText, 'នេះជាអត្ថបទខ្មែរវែងដែលអ្នកប្រើបានកែដោយដៃផ្ទាល់ខ្លួន។');
  assert.equal(byId.c4.translationWarning, null);
  // c5 text shortened while locked male voice/speaker stayed untouched
  assert.equal(byId.c5.khmerText, 'ដល់ទីនេះហ្អេ?');
  assert.equal(byId.c5.speaker, 'តួប្រុស');
  assert.equal(byId.c5.voiceId, 'km-KH-PisethNeural');
  assert.equal(result.translationReport.overBudgetCount, 0);
  assert.equal(result.translationReport.translatedCount, 5);
});

test('4. Bounded retries keep shortest valid candidate, reject SPOKEN_KHMER/longer regressions, and honestly flag still-too-long lines', async () => {
  let retryCalls = 0;
  let singleRescueCalls = 0;
  const mockAiClient = {
    models: {
      generateContent: async ({ contents }) => {
        const prompt = String(contents[0] || '');
        if (prompt.includes('RECOVER SINGLE MISSING KHMER LINE')) {
          singleRescueCalls++;
          return { text: JSON.stringify({ khmerText: 'ខ្លី។' }) };
        }
        if (prompt.includes('RECOVER MISSING OR BROKEN KHMER DIALOGUE SEGMENTS')) {
          retryCalls++;
          if (retryCalls === 1) {
            // Round 1: c1 improves 39 -> 25 (still > maxFit=20 for 1.14s, valid លួចថង់លុយ),
            // c2 returns a worse LONGER string (47ch) -> must keep original 33ch
            return {
              text: JSON.stringify({
                segments: [
                  { index: 1, segmentId: 1, sourceCueId: 'c1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'គេចោទថាខ្ញុំលួចថង់លុយគេ។' },
                  { index: 2, segmentId: 2, sourceCueId: 'c2', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'ហ៊ឹស មករកដល់កន្លែងដោយខ្លួនឯងទៀតហើយណាអាមនុស្សខូច!' },
                ],
              }),
            };
          }
          // Round 2: c1 tries SPOKEN_KHMER-broken text (ប្រតាក) -> rejected; keeps 25ch shortest valid!
          // c2 improves 33 -> 24 (still > maxFit=20 for 1.14s) -> keeps 24ch!
          return {
            text: JSON.stringify({
              segments: [
                { index: 1, segmentId: 1, sourceCueId: 'c1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'ប្រតាកថាខ្ញុំលួចថង់លុយ!' },
                { index: 2, segmentId: 2, sourceCueId: 'c2', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'មករកដល់ទីនេះដោយខ្លួនឯង!' },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            summary: 'test',
            detectedGenre: 'ancient',
            segments: [
              // c1: 39ch in 1.14s (maxFit=20), valid meaning (លួចថង់លុយ)
              { index: 1, segmentId: 1, sourceCueId: 'c1', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'គេចេះតែចោទថាខ្ញុំបានលួចថង់លុយរបស់គេណា។' },
              // c2: 33ch in 1.14s (maxFit=20), valid meaning
              { index: 2, segmentId: 2, sourceCueId: 'c2', speaker: 'តួឯកស្រី', gender: 'female', khmerText: 'ហ៊ានមករកដល់ទីនេះដោយខ្លួនឯងហ្អេ៎!' },
            ],
          }),
        };
      },
    },
  };

  const result = await generateModeSpecificScript({
    mode: GENERATION_MODES.MODE_A_DIALOGUE,
    generationMode: GENERATION_MODES.FAST_OCR,
    reconciledSegments: [
      { id: 1, segmentId: 1, sourceCueId: 'c1', startSec: 0, endSec: 1.14, duration: 1.14, originalChineseText: '非说我偷了他的荷包' },
      { id: 2, segmentId: 2, sourceCueId: 'c2', startSec: 1.2, endSec: 2.34, duration: 1.14, originalChineseText: '主动送上门来了' },
    ],
    durationSec: 3,
    aiClient: mockAiClient,
    modelName: 'gemini-3.5-flash-lite',
    useTranslationCache: false,
    retryDelayMs: 0,
  });

  // Capped at 2 bounded batch retry rounds, zero 1-by-1 single-line rescue spam
  assert.equal(retryCalls, 2);
  assert.equal(singleRescueCalls, 0);

  const [c1, c2] = result.scriptSegments;
  // c1 kept Round 1 shorter valid line (25ch), NOT Round 2 SPOKEN_KHMER regression
  assert.equal(c1.khmerText, 'គេចោទថាខ្ញុំលួចថង់លុយគេ។');
  assert.equal(c1.reviewNeeded, true, 'Consistency pass must NOT erase honest OVER_DURATION_BUDGET reviewNeeded');
  assert.equal(c1.translationWarning, 'OVER_DURATION_BUDGET');
  assert.equal(c1.translationStatus, 'translated');
  assert.ok(c1.validationWarnings.some((w) => w.includes('OVER_DURATION_BUDGET')));

  // c2 rejected longer Round 1 and kept shorter valid Round 2 (24ch), still honestly flagged (>20)
  assert.equal(c2.khmerText, 'មករកដល់ទីនេះដោយខ្លួនឯង!');
  assert.equal(c2.reviewNeeded, true);
  assert.equal(c2.translationWarning, 'OVER_DURATION_BUDGET');
  assert.equal(c2.translationStatus, 'translated');

  assert.equal(result.translationReport.overBudgetCount, 2);
  assert.deepEqual(result.translationReport.overBudgetCueIds, ['c1', 'c2']);
});

test('5. Stage 7 flags OVER_DURATION_BUDGET honestly, skips manual edits & timing-less cues, and preserves spokenKhmer guards', async () => {
  const stage7Out = await translateAndValidateKhmer({
    fastOcr: true,
    scriptSegments: [
      { id: 1, sourceCueId: 's1', startSec: 0, endSec: 0.72, duration: 0.72, originalChineseText: '哼还能有谁', khmerTranslatedText: 'ហ៊ឹស ក្រៅពីហ្នឹងមានអ្នកណាទៀត!' },
      { id: 2, sourceCueId: 's2', startSec: 1, endSec: 1.72, duration: 0.72, originalChineseText: '哼还能有谁', khmerTranslatedText: 'ហ៊ឹស ក្រៅពីហ្នឹងមានអ្នកណាទៀត!', manualTextOverridden: true },
      { id: 3, sourceCueId: 's3', originalChineseText: '你好', khmerTranslatedText: 'សួស្តីអ្នកទាំងអស់គ្នាថ្ងៃនេះសុខសប្បាយទេ.' },
      { id: 4, sourceCueId: 's4', startSec: 2, endSec: 3.5, duration: 1.5, originalChineseText: '今晚我们吃火锅', khmerTranslatedText: 'យប់នេះញ៉ាំហ្វឺ!' },
    ],
  });

  const [s1, s2, s3, s4] = stage7Out.validatedSegments;
  assert.equal(s1.reviewNeeded, true);
  assert.equal(s1.translationWarning, 'OVER_DURATION_BUDGET');
  assert.equal(s1.translationStatus, 'translated');

  // Manual text edit untouched
  assert.equal(s2.reviewNeeded, false);
  assert.equal(s2.translationWarning, undefined);

  // Timing-less cue does not get a fake OVER_DURATION_BUDGET, and trailing ASCII '.' became '។'
  assert.equal(s3.translationWarning, undefined);
  assert.ok(s3.khmerText.endsWith('។'));

  // Existing spokenKhmer guard (#22 火锅 != ហ្វឺ) remains active
  assert.equal(s4.translationStatus, 'review_needed');
  assert.equal(stage7Out.validationReport.overBudgetCount, 1);
  assert.deepEqual(stage7Out.validationReport.overBudgetCueIds, ['s1']);

  // Check #2/#7/#22/#27/#30/#33 guards remain intact
  assert.equal(spokenKhmerIssue('指不定现在憋着坏怎么骂我呢', 'កំពុងលួចដាំកំហក')?.code, 'SPOKEN_KHMER');
  assert.equal(spokenKhmerIssue('非说我偷了他的荷包', 'ប្រតាកថាខ្ញុំលួចថង់លុយ')?.code, 'SPOKEN_KHMER');
  assert.equal(spokenKhmerIssue('今晚我们吃火锅', 'ញ៉ាំហ្វឺ')?.code, 'SPOKEN_KHMER');
  assert.equal(spokenKhmerIssue('主动送上门来了', 'រកកន្លែងស្លាប់')?.code, 'SPOKEN_KHMER');
  assert.equal(spokenKhmerIssue('谁偷了谁的荷包', 'ពួកនាក់')?.code, 'SPOKEN_KHMER');
  assert.equal(spokenKhmerIssue('专门扒我裤子', 'បម្រុងដោះខោ')?.code, 'SPOKEN_KHMER');
  // Block meta sound labels like "សំឡេងឧទាន" on real spoken dialogue (#6 哼还能有谁),
  // while leaving standalone interjections ("哼") untouched.
  assert.equal(spokenKhmerIssue('哼还能有谁', 'សំឡេងឧទាន')?.code, 'SPOKEN_KHMER');
  assert.equal(spokenKhmerIssue('哼还能有谁', 'មានអ្នកណាទៀត!'), null);
  assert.equal(spokenKhmerIssue('哼', 'សំឡេងឧទាន'), null);

  const fb = buildSingleLineRescueFeedback(
    { code: 'OVER_DURATION_BUDGET', currentLength: 55, maxKhmerChars: 27, maxFitKhmerChars: 38, internalPauseStops: 1, durationSec: 2.05 },
    'អ្នកណា? មានកូន?'
  );
  assert.match(fb, /OVER_DURATION_BUDGET/);
  assert.match(fb, /27/);
  assert.match(fb, /38/);
  assert.match(fb, /អ្នកណាមានកូន\?/);
});

test('6. Translation cache rejects oversized cached text when maxFitKhmerChars is provided', () => {
  const cn = '测试缓存超长句_slot_length_budget_test';
  const cacheOpts = { seriesId: 'test_slot_budget_cache', mode: 'fast_ocr', durationSec: 0.72 };
  const key = getTranslationCacheKey(cn, cacheOpts);
  const cacheFile = path.join(getTranslationCacheDir(), `tr_${key}.json`);
  try {
    setCachedTranslation(cn, {
      ...cacheOpts,
      khmerText: 'ហ៊ឹស ក្រៅពីហ្នឹងមានអ្នកណាទៀត!', // 29ch > maxFit(0.72)=11
      speaker: 'តួស្រី',
      voiceGender: 'female',
    });
    const miss = getCachedTranslation(cn, { ...cacheOpts, maxKhmerChars: 9, maxFitKhmerChars: 11 });
    assert.equal(miss, null, 'Cache must reject 29ch text for 0.72s slot with maxFitKhmerChars=11');
  } finally {
    if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile);
  }
});
