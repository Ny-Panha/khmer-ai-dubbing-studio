const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');

const stage6File = path.resolve(__dirname, '../services/pipeline/stages/stage6_generateModeSpecificScript.js');
const stage6Source = fs.readFileSync(stage6File, 'utf8');
const dialoguePromptFile = path.resolve(__dirname, '../services/dialoguePrompt.js');
const dialoguePromptSource = fs.readFileSync(dialoguePromptFile, 'utf8');
const { buildCompactSpokenRules, SKILL_PREFIX } = require('../services/dialoguePrompt');

describe('Stage 6 Khmer Translation Quality Rules (Anti-Translationese)', () => {
  it('1. Static audit: Mode A delegates to shared dialoguePrompt with degree words, explicit pronouns, natural single-marker questions, and 1:1 cue mapping', () => {
    assert.ok(stage6Source.includes('buildDialoguePrompt'), 'Mode A must use shared dialoguePrompt.js');
    assert.ok(dialoguePromptSource.includes(SKILL_PREFIX), 'Shared dialoguePrompt must define exact SKILL_PREFIX');

    const rules = buildCompactSpokenRules(false);
    assert.ok(rules.includes('keep degree words and the real meaning'), 'Shared rules must keep degree words');
    assert.ok(rules.includes('Pronoun direction NEVER swaps'), 'Shared rules must preserve explicit subject/pronoun direction');
    assert.ok(rules.includes('NEVER drop pronouns, negation, key nouns, emotion, quantity or units'), 'Shared rules must prohibit dropping pronouns/negation/meaning');
    assert.ok(rules.includes('One question marker only'), 'Shared rules must enforce natural single-marker questions');
    assert.ok(rules.includes('Banned question endings'), 'Shared rules must ban bookish question endings');
    assert.ok(rules.includes('1 cue in = 1 cue out'), '1:1 cue mapping preserved');
    assert.ok(rules.includes('Translate ONLY the target source'), 'Source-vs-context boundary preserved');
    assert.ok(rules.includes('maxKhmerChars'), 'Char budget from slotSec preserved');
  });

  it('2. Static audit: Mode B recap prompt also enforces degree words, explicit subject, and natural Khmer questions', () => {
    const modeBIdx = stage6Source.indexOf('MODE B - CINEMATIC DRAMA RECAP');
    assert.ok(modeBIdx > 0, 'Mode B prompt must exist');
    const modeBSection = stage6Source.slice(modeBIdx, modeBIdx + 2500);
    assert.ok(modeBSection.includes('KEEP DEGREE WORDS'), 'Mode B must include degree words rule');
    assert.ok(modeBSection.includes('EXPLICIT SUBJECT'), 'Mode B must include explicit subject rule');
    assert.ok(modeBSection.includes('NATURAL KHMER QUESTIONS'), 'Mode B must include natural Khmer questions rule');
  });

  it('3. Runtime check: generateModeSpecificScript Mode A injects all 3 rules into prompt payload and preserves 1:1 segment count', async () => {
    let capturedPrompt = '';
    const mockAiClient = {
      models: {
        generateContent: async ({ contents }) => {
          capturedPrompt = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
          return {
            text: JSON.stringify({
              summary: 'សាកល្បង',
              detectedGenre: 'ancient',
              castRegistry: [],
              segments: [
                { index: 1, speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'សូម្បីតែមនុស្សមានទេពកោសល្យល្មមៗ ក៏បក្សមិនដាច់ចិត្តលះបង់ដែរ' },
                { index: 2, speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'ពួកគេមិនមែនមករកខ្ញុំទេ?' },
              ],
            }),
          };
        },
      },
    };

    const inputSegs = [
      { id: 59, segmentId: 59, startSec: 0, endSec: 2.59, duration: 2.59, originalChineseText: '竟连资质好一点的人都舍不得' },
      { id: 87, segmentId: 87, startSec: 3, endSec: 5.28, duration: 2.28, originalChineseText: '难道他们不是冲着我来的' },
    ];

    const result = await generateModeSpecificScript({
      mode: 'dialogue',
      reconciledSegments: inputSegs,
      durationSec: 6,
      aiClient: mockAiClient,
      genre: 'ancient',
    });

    assert.equal(result.scriptSegments.length, 2, '1:1 segment count must hold');
    assert.ok(capturedPrompt.startsWith(SKILL_PREFIX), 'Prompt sent to Gemini starts with shared SKILL_PREFIX');
    assert.ok(capturedPrompt.includes('keep degree words and the real meaning'), 'Prompt includes degree-word rule');
    assert.ok(capturedPrompt.includes('Pronoun direction NEVER swaps'), 'Prompt includes explicit subject/pronoun rule');
    assert.ok(capturedPrompt.includes('One question marker only'), 'Prompt includes natural single-marker question rule');
  });
});
