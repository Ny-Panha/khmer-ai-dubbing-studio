const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const {
  computeStage6HardMaxKhmerChars,
  STAGE6_SPOKEN_KHMER_DUBBING_RULES,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const { GENERATION_MODES } = require('../services/pipeline/pipelineTypes');

const stage6File = path.resolve(__dirname, '../services/pipeline/stages/stage6_generateModeSpecificScript.js');
const stage6Source = fs.readFileSync(stage6File, 'utf8');

describe('Stage 6 Khmer Translation Quality Rules (Anti-Translationese)', () => {
  it('1. Static audit: Mode A prompt includes RULE 1 (degree words), RULE 2 (explicit subject), and RULE 3 (natural single-marker questions) without removing existing rules', () => {
    // New rules present
    assert.ok(stage6Source.includes('RULE 1 — រក្សាពាក្យកម្រិត និងបរិមាណ'), 'Mode A must define RULE 1 for degree words');
    assert.ok(stage6Source.includes('一点/有点') && stage6Source.includes('បន្តិច / ល្មមៗ'), 'RULE 1 must map 一点/有点 to បន្តិច/ល្មមៗ');
    assert.ok(stage6Source.includes('很/非常') && stage6Source.includes('更 (កាន់តែ)'), 'RULE 1 must cover 很/非常 and 更');
    assert.ok(stage6Source.includes('RULE 2 — បញ្ជាក់ប្រធានឱ្យច្បាស់'), 'Mode A must define RULE 2 for explicit subject');
    assert.ok(stage6Source.includes('舍不得'), 'RULE 2 must include 舍不得 subject disambiguation');
    assert.ok(stage6Source.includes('RULE 3 — សំណួរភាសាខ្មែរធម្មជាតិ'), 'Mode A must define RULE 3 for natural Khmer questions');
    assert.ok(stage6Source.includes('难道...吗') && stage6Source.includes('ទេឬ?') && stage6Source.includes('មែនទេ?'), 'RULE 3 must enforce single Khmer question marker');
    assert.ok(stage6Source.includes('ឬមួយ...') && stage6Source.includes('ឬក៏អ្វី?'), 'RULE 3 must explicitly forbid stacking ឬមួយ with ឬក៏អ្វី?');

    // Existing rules preserved intact
    assert.ok(stage6Source.includes('MANDATORY PRE-TRANSLATION CAST REGISTRY'), 'Existing Rule 1 preserved');
    assert.ok(stage6Source.includes('COMPACT & PUNCHY SUBTITLE STYLE'), 'Existing Rule 2 preserved');
    assert.ok(stage6Source.includes('<= 5.5 syllables/sec'), 'Existing lip-sync rule preserved');
    assert.ok(stage6Source.includes('THE SOLE TRANSLATION TARGET'), 'Existing source-vs-context rule preserved');
    assert.ok(stage6Source.includes('STRICT CLAUSE BOUNDARY & ANTI-DUPLICATION'), 'Existing Rule 8 preserved');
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
                { index: 2, speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'ពួកគេមិនមែនមករកខ្ញុំទេឬ?' },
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
    assert.ok(capturedPrompt.includes('RULE 1 — រក្សាពាក្យកម្រិត និងបរិមាណ'), 'Prompt sent to Gemini includes RULE 1');
    assert.ok(capturedPrompt.includes('RULE 2 — បញ្ជាក់ប្រធានឱ្យច្បាស់'), 'Prompt sent to Gemini includes RULE 2');
    assert.ok(capturedPrompt.includes('RULE 3 — សំណួរភាសាខ្មែរធម្មជាតិ'), 'Prompt sent to Gemini includes RULE 3');
  });

  it('4. Spoken-Khmer dubbing rules (commit ebaef78 parity): duration HARD MAX, pronoun direction, no invented បង/អូន/ឯង, 16 titles, 14 idioms, split-sentence, numbers, tone, Khmer-only', () => {
    assert.equal(computeStage6HardMaxKhmerChars(0.4), 6, '0.4s cue hard max must be 6 chars');
    assert.equal(computeStage6HardMaxKhmerChars(1.4), 18, '1.4s cue hard max must be 18 chars');
    assert.equal(computeStage6HardMaxKhmerChars(2.0), 26, '2.0s cue hard max must be 26 chars');
    assert.equal(computeStage6HardMaxKhmerChars(8.0), 78, 'long cue hard max must cap at 78 chars');

    const rules = STAGE6_SPOKEN_KHMER_DUBBING_RULES;
    assert.ok(rules.includes('HARD MAX') && rules.includes('0.4s max 6 chars'), 'Duration HARD MAX rule present');
    assert.ok(rules.includes('我 = អ្នកនិយាយ') && rules.includes('你 = អ្នកស្តាប់'), 'Pronoun direction rule present');
    assert.ok(rules.includes('ឲ្យខ្ញុំស្រឡាញ់បងមែន?'), 'Pronoun direction good example present');
    assert.ok(rules.includes('NO INVENTED បង/អូន/ឯង') && rules.includes('ខ្ញុំ/អ្នក/គាត់/នាង'), 'No invented បង/អូន/ឯង rule present');
    assert.ok(rules.includes('ចៅ/លោកតា/លោកយាយ'), 'Preserves no auto-grandparent rule');

    const expected16Titles = [
      '小姐=អ្នកនាង', '少爷=លោកប្រុស', '姑爷=កូនប្រសា', '老太太=យាយចាស់',
      '老公=ប្តី', '姐=បងស្រី', '妈=ម៉ាក់', '爸=ប៉ា',
      '哥=បងប្រុស', '弟=ប្អូនប្រុស', '妹=ប្អូនស្រី', '奶奶=យាយ',
      '爷爷=តា', '老师=គ្រូ', '总裁=លោកប្រធាន', '夫人=លោកស្រី',
    ];
    for (const pair of expected16Titles) {
      assert.ok(rules.includes(pair), `16 Localized Titles must include ${pair}`);
    }
    assert.ok(rules.includes('小姐少爷姑爷 => អ្នកនាង លោកប្រុស កូនប្រសា'), 'Short greeting list example present');

    const expected14Idioms = [
      '戴绿帽子=ត្រូវគេក្បត់', '普信=ជឿជាក់ខ្លួនឯងពេក', '厚颜无耻=មុខក្រាស់', '脑子有毛病=ឆ្កួត',
      '吃醋=ប្រចណ្ឌ', '心疼=អាណិតឈឺចិត្តជំនួស', '撒娇=ធ្វើឫកគួរឲ្យស្រឡាញ់', '傲娇=រឹងមាត់ទន់ចិត្ត',
      '绿茶=ស្រីពុតត្បុត', '渣男=ប្រុសក្បត់ចិត្ត', '白莲花=ស្រីធ្វើខ្លួនស្អាតស្អំ', '打脸=ធ្វើឲ្យខ្មាស់មុខ',
      '逆袭=ត្រឡប់ឈ្នះវិញ', '宠妻=តាមចិត្តប្រពន្ធខ្លាំង',
    ];
    for (const idiom of expected14Idioms) {
      assert.ok(rules.includes(idiom), `14-item Idiom Glossary must include ${idiom}`);
    }

    assert.ok(rules.includes('SPLIT SENTENCES ACROSS CUES') && rules.includes('សូម្បីគូដណ្តឹងនាង + គេក្បត់មុខក៏មិនខ្វល់?'), 'Split-sentence rule & example present');
    assert.ok(rules.includes('1万=1 ម៉ឺន') && rules.includes('1亿=100 លាន'), 'Natural spoken numbers/money rule present');
    assert.ok(rules.includes('viewer-friendly tone') && rules.includes('Khmer-only'), 'Viewer-friendly tone & Khmer-only output rule present');
  });

  it('5. Runtime check: both fast_ocr and standard Mode A inject spoken-Khmer dubbing rules and HARD MAX maxKhmerChars without regressing fast_ocr payload trimming', async () => {
    for (const genMode of [GENERATION_MODES.FAST_OCR, GENERATION_MODES.STANDARD]) {
      const capturedPrompts = [];
      const mockAiClient = {
        models: {
          generateContent: async ({ contents }) => {
            const promptText = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
            capturedPrompts.push(promptText);
            return {
              text: JSON.stringify({
                summary: 'សាកល្បង',
                detectedGenre: 'modern',
                castRegistry: [],
                segments: [
                  { index: 1, sourceCueId: 'cue_1', speaker: 'តួស្រី', gender: 'female', khmerText: 'សូម្បីគូដណ្តឹងនាង' },
                  { index: 2, sourceCueId: 'cue_2', speaker: 'តួស្រី', gender: 'female', khmerText: 'ទៅលឿន' },
                ],
              }),
            };
          },
        },
      };

      const inputSegs = [
        { id: 1, segmentId: 1, sourceCueId: 'cue_1', startSec: 0.0, endSec: 1.4, duration: 1.4, originalChineseText: '你的未婚夫都不在乎' },
        { id: 2, segmentId: 2, sourceCueId: 'cue_2', startSec: 1.4, endSec: 1.8, duration: 0.4, originalChineseText: '快走' },
      ];

      const result = await generateModeSpecificScript({
        mode: 'dialogue',
        generationMode: genMode,
        reconciledSegments: inputSegs,
        durationSec: 2.0,
        aiClient: mockAiClient,
        genre: 'modern',
      });

      assert.equal(capturedPrompts.length, 1, `${genMode}: completes in single batch request without extra rescue`);
      const capturedPrompt = capturedPrompts[0];
      assert.equal(result.scriptSegments.length, 2, `${genMode}: 1:1 cue count preserved`);
      assert.ok(capturedPrompt.includes('SPOKEN-KHMER DUBBING RULES'), `${genMode}: includes spoken-Khmer dubbing rules`);
      assert.ok(capturedPrompt.includes('ឲ្យខ្ញុំស្រឡាញ់បងមែន?'), `${genMode}: includes pronoun direction example`);
      assert.ok(capturedPrompt.includes('戴绿帽子=ត្រូវគេក្បត់'), `${genMode}: includes idiom glossary`);
      assert.ok(capturedPrompt.includes('"maxKhmerChars":18'), `${genMode}: 1.4s cue gets HARD MAX 18 chars`);
      assert.ok(capturedPrompt.includes('"maxKhmerChars":6'), `${genMode}: 0.4s cue gets HARD MAX 6 chars`);
      if (genMode === GENERATION_MODES.FAST_OCR) {
        assert.ok(!capturedPrompt.includes('"startTime":"00:00:00'), 'fast_ocr payload trimming preserved (no startTime/endTime)');
      }
    }
  });
});
