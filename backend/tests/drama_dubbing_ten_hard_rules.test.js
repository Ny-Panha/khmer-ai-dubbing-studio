'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SPOKEN_KHMER_PROMPT_VERSION,
  DRAMA_DUBBING_SYSTEM_PROMPT,
  SPOKEN_KHMER_OPTIONS_INSTRUCTION,
  DUBBING_IDIOM_MAP,
  DUBBING_TITLE_MAP,
  EXTENDED_DUBBING_TITLE_MAP,
  EXTENDED_DUBBING_IDIOM_MAP,
  SPOKEN_KHMER_REPLACEMENTS,
  SPOKEN_KHMER_PARTICLES,
  BOOKISH_KHMER_HARD_RULES,
  BOOKISH_KHMER_CONTEXT_RULES,
  detectBookishKhmerIssues,
  countBookishHits,
  formatBookishRepairFeedback,
  computeHardKhmerCharBudget,
  computeProportionalSplitBudgets,
  resolveSourceWinningName,
  isNonSpeechSkipCue,
  enforceSpeakerClusterGenderConsistency,
  runTargetedDubbingSelfCheck,
  applyTargetedCueRepairs,
} = require('../utils/dubbingPromptRules');
const {
  CORE_DUBBING_SYSTEM_INSTRUCTION,
  buildChunkTranslatePrompt,
} = require('../services/srtTranslator/srtSkillPromptBuilder');
const {
  enforceEpisodeCharacterConsistency,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');

test('Rule 1-10 prompt content is embedded across SRT translator, Stage 6, and Gemini service', () => {
  const requiredSnippets = [
    'BEFORE TRANSLATING: read the whole scene/chunk first.',
    '1 cue in = 1 cue out',
    '老公你去哪里',
    'ប្តី បងទៅណា',
    '我要去上课了',
    'បងទៅរៀន',
    '你也买几个',
    'បងទិញមកពីរបីផង',
    'ខ្ញុំ / អ្នក / គាត់ / នាង',
    '没事啊都是学长的心意',
    'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង',
    '13 Khmer characters per second',
    '戴绿帽子 = ត្រូវគេក្បត់',
    '普信 = ជឿជាក់ខ្លួនឯងពេក',
    '厚颜无耻 = មុខក្រាស់',
    '脑子有毛病 = ឆ្កួត',
    '吃醋 = ប្រច័ណ្ឌ',
    '绿茶 = ស្រីក្លែងធ្វើស្លូត',
    '渣男 = ប្រុសថោកទាប',
    '打脸 = ធ្វើឲ្យខ្មាសមុខ',
    '逆袭 = ងើបឡើងវិញឈ្នះគេ',
    '小川 = Xiao Chuan',
    '小姐 = អ្នកនាង',
    '少爷 = លោកប្រុស',
    '姑爷 = កូនប្រសា',
    '阿姨 = មីង',
    '127-144Hz',
    '246-361Hz',
    'Non-speech cues',
    'Fix only the broken cues, never re-translate good ones.',
  ];

  for (const snippet of requiredSnippets) {
    assert.ok(DRAMA_DUBBING_SYSTEM_PROMPT.includes(snippet), `DRAMA_DUBBING_SYSTEM_PROMPT missing: ${snippet}`);
    assert.ok(CORE_DUBBING_SYSTEM_INSTRUCTION.includes(snippet), `CORE_DUBBING_SYSTEM_INSTRUCTION missing: ${snippet}`);
  }

  const chunkPrompt = buildChunkTranslatePrompt({
    sourceLanguage: 'zh',
    items: [
      { index: 1, durationSec: 0.4, srcText: '没事啊' },
      { index: 2, durationSec: 1.5, srcText: '都是学长的心意' },
    ],
  });
  assert.ok(chunkPrompt.includes('max6ch'), '0.4s cue must carry hard max6ch budget');
  assert.ok(chunkPrompt.includes('max20ch'), '1.5s cue must carry hard max20ch budget');
  assert.ok(chunkPrompt.includes('小川 = Xiao Chuan'));

  // Verify shared dialoguePrompt + Stage 6 + Gemini service wire DRAMA_DUBBING_SYSTEM_PROMPT & computeDialogueBudget
  const dialoguePromptSrc = fs.readFileSync(
    path.resolve(__dirname, '../services/dialoguePrompt.js'),
    'utf8'
  );
  const stage6Src = fs.readFileSync(
    path.resolve(__dirname, '../services/pipeline/stages/stage6_generateModeSpecificScript.js'),
    'utf8'
  );
  const geminiSrc = fs.readFileSync(
    path.resolve(__dirname, '../services/geminiService.js'),
    'utf8'
  );
  assert.match(dialoguePromptSrc, /DRAMA_DUBBING_SYSTEM_PROMPT/);
  assert.match(dialoguePromptSrc, /computeDialogueBudget/);
  assert.match(stage6Src, /buildDialoguePrompt/);
  assert.match(stage6Src, /dialogueVerifier/);
  assert.match(geminiSrc, /DRAMA_DUBBING_SYSTEM_PROMPT/);
  assert.match(geminiSrc, /dialoguePrompt/);
  assert.match(geminiSrc, /computeDialogueBudget/);
});

test('Rule 5: Hard duration budget clamps clamp(round(dur * 13), 6, 78) and redistributes split sentences proportionally', () => {
  assert.equal(computeHardKhmerCharBudget(0.4), 6);
  assert.equal(computeHardKhmerCharBudget(0.2), 6);
  assert.equal(computeHardKhmerCharBudget(1.0), 13);
  assert.equal(computeHardKhmerCharBudget(2.0), 26);
  assert.equal(computeHardKhmerCharBudget(6.0), 78);
  assert.equal(computeHardKhmerCharBudget(10.0), 78);

  const splitBudgets = computeProportionalSplitBudgets([1.4, 0.4], 24);
  assert.equal(splitBudgets.length, 2);
  assert.ok(splitBudgets[0] > splitBudgets[1], 'Longer split cue must get larger budget');
  assert.ok(splitBudgets[0] <= 18, `1.4s cue must not exceed hard max 18, got ${splitBudgets[0]}`);
  assert.equal(splitBudgets[1], 6, '0.4s split cue must be clamped at 6 chars');
});

test('Rule 6 & 7: Exact 9 idioms, 4 titles, and source-name-wins over conflicting cast sheet', () => {
  assert.equal(Object.keys(DUBBING_IDIOM_MAP).length, 9);
  assert.equal(DUBBING_IDIOM_MAP['戴绿帽子'], 'ត្រូវគេក្បត់');
  assert.equal(DUBBING_IDIOM_MAP['绿茶'], 'ស្រីក្លែងធ្វើស្លូត');
  assert.equal(DUBBING_IDIOM_MAP['渣男'], 'ប្រុសថោកទាប');
  assert.equal(DUBBING_IDIOM_MAP['逆袭'], 'ងើបឡើងវិញឈ្នះគេ');

  assert.equal(DUBBING_TITLE_MAP['小姐'], 'អ្នកនាង');
  assert.equal(DUBBING_TITLE_MAP['少爷'], 'លោកប្រុស');
  assert.equal(DUBBING_TITLE_MAP['姑爷'], 'កូនប្រសា');
  assert.equal(DUBBING_TITLE_MAP['阿姨'], 'មីង');

  // Cast sheet has 林川 -> Lin Chuan, but source cue writes 小川 -> MUST return Xiao Chuan, never Lin Chuan
  const castSheet = [{ zhName: '林川', pinyinName: 'Lin Chuan' }];
  assert.equal(resolveSourceWinningName('小川', castSheet), 'Xiao Chuan');
  assert.equal(resolveSourceWinningName('林川', castSheet), 'Lin Chuan');
});

test('Rule 8: Boy/girl voice decided per speaker cluster (older woman 127-144Hz -> Sreymom, husband 246-361Hz bleed -> Piseth)', () => {
  const episodeSegments = [
    // Older woman / grandmother with low pitch 132Hz & 141Hz -> MUST stay female / Sreymom
    { id: 1, characterId: 'char_grandma', speaker: 'យាយ', voiceGender: 'male', pitchHz: 132 },
    { id: 2, characterId: 'char_grandma', speaker: 'យាយ', voiceGender: 'male', pitchHz: 141 },
    // Husband with neighbor pitch bleed 280Hz & 340Hz -> MUST stay male / Piseth
    { id: 3, characterId: 'char_husband', speaker: 'ប្តី', voiceGender: 'female', pitchHz: 280, neighborBleed: true },
    { id: 4, characterId: 'char_husband', speaker: 'ប្តី', voiceGender: 'male', pitchHz: 120 },
    { id: 5, characterId: 'char_husband', speaker: 'ប្តី', voiceGender: 'female', pitchHz: 340, neighborBleed: true },
    // Unnamed character speech (3 cues): 2 female + 1 noisy male -> whole speech keeps female
    { id: 6, characterId: 'char_lead_f', speaker: 'Xiao Wan', voiceGender: 'female' },
    { id: 7, characterId: 'char_lead_f', speaker: 'Xiao Wan', voiceGender: 'male', acousticAmbiguous: true },
    { id: 8, characterId: 'char_lead_f', speaker: 'Xiao Wan', voiceGender: 'female' },
  ];

  const clustered = enforceSpeakerClusterGenderConsistency(episodeSegments);
  assert.equal(clustered[0].voiceGender, 'female');
  assert.equal(clustered[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(clustered[1].voiceId, 'km-KH-SreymomNeural');

  assert.equal(clustered[2].voiceGender, 'male');
  assert.equal(clustered[2].voiceId, 'km-KH-PisethNeural');
  assert.equal(clustered[3].voiceId, 'km-KH-PisethNeural');
  assert.equal(clustered[4].voiceId, 'km-KH-PisethNeural');

  assert.equal(clustered[5].voiceId, 'km-KH-SreymomNeural');
  assert.equal(clustered[6].voiceId, 'km-KH-SreymomNeural');
  assert.equal(clustered[7].voiceId, 'km-KH-SreymomNeural');

  // Stage 6 enforceEpisodeCharacterConsistency also keeps explicit role gender even when pitchHz is noisy
  const stage6Consistent = enforceEpisodeCharacterConsistency([
    { id: 1, speaker: 'លោកយាយ', voiceGender: 'male', pitchHz: 135 },
    { id: 2, speaker: 'លោកយាយ', voiceGender: 'male', pitchHz: 142 },
  ]);
  assert.equal(stage6Consistent.segments[0].voiceGender, 'female');
  assert.equal(stage6Consistent.segments[0].voiceId, 'km-KH-SreymomNeural');
});

test('Rule 9: Non-speech cues detected for empty/skip handling while real dialogue is preserved', () => {
  assert.equal(isNonSpeechSkipCue('哈哈哈'), true);
  assert.equal(isNonSpeechSkipCue('[laugh]'), true);
  assert.equal(isNonSpeechSkipCue('[sigh]'), true);
  assert.equal(isNonSpeechSkipCue('【笑声】'), true);
  assert.equal(isNonSpeechSkipCue(''), true);
  assert.equal(isNonSpeechSkipCue('没事啊都是学长的心意'), false);
  assert.equal(isNonSpeechSkipCue('老公你去哪里'), false);
});

test('Rule 10: Targeted self-check flags ONLY broken cues and repairs them without touching good cues', () => {
  const sourceCues = [
    { index: 1, durationSec: 2.2, text: '没事啊都是学长的心意' },
    { index: 2, durationSec: 0.4, text: '快走' },
    { index: 3, durationSec: 2.0, text: '小川快过来' },
    { index: 4, durationSec: 1.0, text: '哈哈哈' },
    { index: 5, durationSec: 1.5, text: '小姐请进' },
  ];

  const goodCue0 = { index: 1, khmerText: 'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង' };
  const translatedCues = [
    goodCue0,
    { index: 2, khmerText: 'ឆាប់ដើរទៅឥឡូវនេះភ្លាមកុំនៅយូរ' }, // over 6-char budget for 0.4s
    { index: 3, khmerText: 'Lin Chuan មកនេះ' }, // substituted cast name instead of Xiao Chuan
    { index: 4, khmerText: 'ហាហាហា' }, // non-speech translated without skipTts
    { index: 5, khmerText: 'Miss សូមអញ្ជើញ' }, // leftover English title
  ];

  const report = runTargetedDubbingSelfCheck(sourceCues, translatedCues, {
    expectedNamesByIndex: {
      3: { zh: '小川', expectedPinyin: 'Xiao Chuan', forbiddenSubstitutions: ['Lin Chuan'] },
    },
  });

  assert.equal(report.passed, false);
  assert.equal(report.countMatches, true);
  assert.deepEqual(report.goodCueIndices, [0]);
  assert.deepEqual(report.brokenCueIndices, [1, 2, 3, 4]);
  assert.ok(report.issues.some((i) => i.code === 'OVER_DURATION_BUDGET' && i.cueIndex === 2));
  assert.ok(report.issues.some((i) => i.code === 'SOURCE_NAME_SUBSTITUTED' && i.cueIndex === 3));
  assert.ok(report.issues.some((i) => i.code === 'NON_SPEECH_TRANSLATED' && i.cueIndex === 4));
  assert.ok(report.issues.some((i) => i.code === 'LEFTOVER_ENGLISH_TITLE' && i.cueIndex === 5));

  // Repair ONLY broken cues 1..4; good cue 0 must remain the exact untouched reference
  const repaired = applyTargetedCueRepairs(translatedCues, {
    1: 'ទៅលឿន',
    2: 'Xiao Chuan មកនេះ',
    3: { khmerText: '', textKh: '', skipTts: true },
    4: 'អ្នកនាង សូមអញ្ជើញ',
  });
  assert.strictEqual(repaired[0], goodCue0, 'Good cue must never be re-translated or mutated');

  const recheck = runTargetedDubbingSelfCheck(sourceCues, repaired, {
    expectedNamesByIndex: {
      3: { zh: '小川', expectedPinyin: 'Xiao Chuan', forbiddenSubstitutions: ['Lin Chuan'] },
    },
  });
  assert.equal(recheck.passed, true);
  assert.deepEqual(recheck.brokenCueIndices, []);
});

test('Canonical spoken-Khmer exports meet size, version, and rule-coverage contracts', () => {
  assert.equal(SPOKEN_KHMER_PROMPT_VERSION, 'v17_spoken_khmer_dubbing_lexicon');
  assert.ok(Object.keys(EXTENDED_DUBBING_TITLE_MAP).length >= 90, `Expected >=90 titles, got ${Object.keys(EXTENDED_DUBBING_TITLE_MAP).length}`);
  assert.ok(Object.keys(EXTENDED_DUBBING_IDIOM_MAP).length >= 75, `Expected >=75 idioms, got ${Object.keys(EXTENDED_DUBBING_IDIOM_MAP).length}`);
  assert.ok(SPOKEN_KHMER_REPLACEMENTS.length >= 180, `Expected >=180 replacements, got ${SPOKEN_KHMER_REPLACEMENTS.length}`);
  assert.equal(Object.keys(SPOKEN_KHMER_PARTICLES.emotionGroups).length, 15);
  assert.ok(SPOKEN_KHMER_OPTIONS_INSTRUCTION.includes('3 genuinely DIFFERENT live spoken Khmer'));

  // Key extended entries verified
  assert.equal(EXTENDED_DUBBING_TITLE_MAP['护士'], 'អ្នកថែទាំ/ពេទ្យ');
  assert.equal(EXTENDED_DUBBING_TITLE_MAP['宿主'], 'អ្នក');
  assert.equal(EXTENDED_DUBBING_TITLE_MAP['阿姨'], 'មីង');
  assert.equal(EXTENDED_DUBBING_TITLE_MAP['姑爷'], 'កូនប្រសា');
  assert.equal(EXTENDED_DUBBING_TITLE_MAP['老大'], 'បងធំ/ចៅហ្វាយ');
  assert.equal(EXTENDED_DUBBING_IDIOM_MAP['备胎'], 'មនុស្សរង់ចាំ');
  assert.equal(EXTENDED_DUBBING_IDIOM_MAP['没办法'], 'គ្មានផ្លូវទេ');

  const hardCodes = new Set(BOOKISH_KHMER_HARD_RULES.map((r) => r.code));
  for (const code of [
    'KUE_TAE_PATTERN', 'BAN_TAE', 'Q_TRAILING_OR', 'BAD_HTES', 'STARTER_TAE_NEAK',
    'STARTER_TAE_NOT', 'OPENER_TAE', 'ELLIPSIS_PAUSE', 'MID_KHMER_PERIOD', 'FAKE_PHEAP',
    'NEG_LAOEY', 'CONN_WHY', 'CONN_HOWEVER', 'CONN_IN_CASE', 'CONN_THEREFORE_LONG',
    'CONN_NEWS_STACK', 'PREP_NOMINAL_CALQUE', 'CLEFT_THIS_IS', 'ADV_SURELY',
    'HOW_ARCHAIC', 'LIST_ETC', 'FORMAL_LEGAL_NOUN', 'FORMAL_EAT', 'APOLOGY_FORMAL_CASUAL',
  ]) {
    assert.ok(hardCodes.has(code), `Missing hard rule code: ${code}`);
  }

  const ctxCodes = new Set(BOOKISH_KHMER_CONTEXT_RULES.map((r) => r.code));
  for (const code of [
    'OPENER_KUE', 'CONN_ALTHOUGH', 'CONN_IF', 'CONN_BECAUSE', 'CONN_SO', 'CONN_RELATED',
    'PASSIVE_TRV', 'BAN_CHEA', 'KA_VERB_OVERUSE', 'PHEAP_ABSTRACT', 'SECHKDEY_NOUN',
    'NEI_ROBOS_CHAIN', 'DAEL_CHAIN', 'PIT_CHEA_FILLER', 'YANG_ADV', 'MAYBE_OVERUSE',
    'MOD_FORMAL_POLITE', 'DEMO_STIFF', 'FORMAL_WORDS_SOFT', 'HAET_AVEY_SOFT', 'THUE_KA_AUX',
  ]) {
    assert.ok(ctxCodes.has(code), `Missing context rule code: ${code}`);
  }
});

test('Zero Thai, Lao, or Hanzi leaks inside Khmer lexicon values and prompt quoted outputs', () => {
  const THAI_LAO_HANZI_RE = /[\u0E00-\u0E7F\u0E80-\u0EFF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;

  for (const [k, v] of Object.entries(EXTENDED_DUBBING_TITLE_MAP)) {
    assert.equal(THAI_LAO_HANZI_RE.test(v), false, `Leak in EXTENDED_DUBBING_TITLE_MAP[${k}] = ${v}`);
  }
  for (const [k, v] of Object.entries(EXTENDED_DUBBING_IDIOM_MAP)) {
    assert.equal(THAI_LAO_HANZI_RE.test(v), false, `Leak in EXTENDED_DUBBING_IDIOM_MAP[${k}] = ${v}`);
  }
  for (const entry of SPOKEN_KHMER_REPLACEMENTS) {
    assert.equal(THAI_LAO_HANZI_RE.test(entry.bookish), false, `Leak in replacement.bookish: ${entry.bookish}`);
    assert.equal(THAI_LAO_HANZI_RE.test(entry.spoken), false, `Leak in replacement.spoken: ${entry.spoken}`);
  }

  // Every quoted example output inside DRAMA_DUBBING_SYSTEM_PROMPT containing Khmer must contain zero Thai/Lao/Hanzi
  const quotedSegments = DRAMA_DUBBING_SYSTEM_PROMPT.match(/"([^"]+)"/g) || [];
  for (const raw of quotedSegments) {
    const inner = raw.slice(1, -1);
    if (/[\u1780-\u17FF]/u.test(inner)) {
      assert.equal(THAI_LAO_HANZI_RE.test(inner), false, `Leak in quoted Khmer prompt example: ${inner}`);
    }
  }
});

test('Tier-A bookish examples trigger needsRepair === true with targeted feedback', () => {
  const badCases = [
    ['គឺគាត់បានសង្គ្រោះអ្នកតើ', 'KUE_TAE_PATTERN'],
    ['បានតើ', 'BAN_TAE'],
    ['តើអ្នកចូលមកបានយ៉ាងម៉េច?', 'STARTER_TAE_NEAK'],
    ['តើមិនទេ?', 'STARTER_TAE_NOT'],
    ['អ្នកមិនដឹងទេឬ?', 'Q_TRAILING_OR'],
    ['អ្នកមិនខ្វល់ពីនាងពិតមែនឬ?', 'Q_TRAILING_OR'],
    ['តើអូនដឹងខ្លួនដែរឬទេ?', 'Q_TRAILING_OR'],
    ['ទៅអត់ហ្ទេស?', 'BAD_HTES'],
    ['មិនអីទេ ភាពទឹកចិត្តរបស់សិស្សច្បង', 'FAKE_PHEAP'],
    ['ហេតុអ្វីបានជា...', 'CONN_WHY'],
    ['មិនអាចខឹងចុះឡើយ', 'NEG_LAOEY'],
    ['សិស្សានុសិស្សចេះជួយគ្នាល្អណាស់', 'FORMAL_LEGAL_NOUN'],
    ['មីងទីពីរប្រាប់ថា...', 'ELLIPSIS_PAUSE'],
    ['គាត់ទៅហើយ… ខ្ញុំមិនដឹង', 'ELLIPSIS_PAUSE'],
    ['ខ្ញុំទៅហើយ។ គាត់មិនដឹងទេ', 'MID_KHMER_PERIOD'],
    ['យ៉ាងដូចម្តេច', 'HOW_ARCHAIC'],
    ['នេះគឺជារឿងពិត', 'CLEFT_THIS_IS'],
    ['គាត់កំពុងបរិភោគបាយ', 'FORMAL_EAT'],
    ['ទទួលទានអាហារពេលល្ងាច', 'FORMAL_EAT'],
    ['យ៉ាងណាក៏ដោយ ខ្ញុំមិនព្រម', 'CONN_HOWEVER'],
    ['ក្នុងករណីដែលមានបញ្ហា', 'CONN_IN_CASE'],
    ['ដូច្នេះហើយ ខ្ញុំត្រូវទៅ', 'CONN_THEREFORE_LONG'],
    ['ទន្ទឹមនឹងនេះ គាត់បានចេញទៅ', 'CONN_NEWS_STACK'],
    ['ដើម្បីធ្វើការដោះស្រាយ', 'PREP_NOMINAL_CALQUE'],
    ['អ្នកនឹងឈ្នះជាក់ជាមិនខាន', 'ADV_SURELY'],
    ['នំ ទឹក ជាដើម', 'LIST_ETC'],
    ['ដូចជាផ្លែឈើជាដើម', 'LIST_ETC'],
    ['។ល។', 'LIST_ETC'],
    ['នំ ទឹក។ល។', 'LIST_ETC'],
    ['ផ្លែឈើ ល។', 'LIST_ETC'],
    ['នំ ទឹក ។ ល ។', 'LIST_ETC'],
    ['សូមអភ័យទោសផង', 'APOLOGY_FORMAL_CASUAL'],
    ['តើឯងចង់ទៅណា?', 'OPENER_TAE'],
  ];

  for (const [text, expectedCode] of badCases) {
    const res = detectBookishKhmerIssues(text);
    assert.equal(res.needsRepair, true, `Expected needsRepair=true for "${text}"`);
    assert.ok(res.totalHard >= 1, `Expected totalHard>=1 for "${text}"`);
    assert.ok(
      res.hard.some((h) => h.code === expectedCode),
      `Expected code ${expectedCode} for "${text}", got: ${res.hard.map((h) => h.code).join(', ')}`
    );
    const fb = formatBookishRepairFeedback(res);
    assert.ok(fb.includes(expectedCode), `Feedback missing ${expectedCode}: ${fb}`);
  }

  // Self-check also flags BOOKISH_KHMER as a repair trigger
  const selfCheck = runTargetedDubbingSelfCheck(
    [
      { index: 1, durationSec: 2.0, text: '他救了你呢' },
      { index: 2, durationSec: 2.0, text: '小姐请进' },
    ],
    [
      { index: 1, khmerText: 'គឺគាត់បានសង្គ្រោះអ្នកតើ' },
      { index: 2, khmerText: 'អ្នកនាង សូមអញ្ជើញ' },
    ]
  );
  assert.equal(selfCheck.passed, false);
  assert.deepEqual(selfCheck.brokenCueIndices, [0]);
  assert.deepEqual(selfCheck.goodCueIndices, [1]);
  assert.ok(selfCheck.issues.some((i) => i.code === 'BOOKISH_KHMER' && i.cueIndex === 1));
});

test('Clean spoken lines & false-positive guards pass with totalHard === 0', () => {
  const cleanLines = [
    'គេជួយឯងណា!',
    'មិនអីទេ ជាទឹកចិត្តសិស្សច្បង',
    'នៅឈឺនៅឡើយ',
    'មិនទាន់មកនៅឡើយ',
    'បុគ្គលិកនៅការិយាល័យ',
    'អ្នកនាង សូមអញ្ជើញ',
    'គួរឱ្យស្រឡាញ់',
    'គាត់ស្មោះត្រង់',
    'ខ្ញុំទៅធ្វើការ',
    'ស្ថានភាពធ្ងន់ធ្ងរ',
    'យ៉ាងម៉េចដែរ?',
    'រឿងខ្ញុំ ខ្ញុំដោះស្រាយខ្លួនឯង!',
    'ជឿជាក់ខ្លួនឯងពេកហើយ!',
    'ចាំដណ្ដើមបានសិន ចាំដណ្ដើមវិញ',
    'ខ្ញុំក៏មិនខ្វល់ដែរ',
    'វាលោតមកខ្លួនឯងតើ!',
    'គាត់ជួយអ្នកតើ!',
    'សមត្ថភាពខ្ពស់ណាស់',
    'ទៅឬអត់?',
    'ប្តី បងទៅណា',
    'បងទៅរៀន',
    'បងទិញមកពីរបីផង',
    'មីង ខ្ញុំអត់ចូលចិត្តរបស់ក្លែងក្លាយទេ',
    'ឯងនិង Xiao Chuan ស្និទ្ធគ្នាម៉្លេះ',
    'បើអត់បានថ្លៃបណ្ណាការ 50 ម៉ឺន',
    'យកអាំងប៉ាវមក ម៉េចមិនប្រាប់ពីមុន!',
    'Jiang Wanyin ឯងឆ្កួតហើយមែនអត់?',
    'នាងញ៉ាំយប់អត់បានហ្អេ?',
    'ឯងរករឿងស្អីហ្នឹង?',
    'ស្មានថាឯងជាលុយមែន?',
    'ឲ្យខ្ញុំស្រឡាញ់បងមែន?',
    'សូម្បីគូដណ្តឹងនាង',
    'ត្រូវគេក្បត់មុខក៏អត់ខ្វល់?',
    'ខ្ញុំនៅជាបងធំ Ling Lan ដដែល។',
    'យល់។',
    'ខ្ញុំយល់។',
    'ស្រួល។',
    'ចូល។',
    'ទាល់។',
    'ផ្ដល់។',
    'មកដល់។',
  ];

  for (const line of cleanLines) {
    const res = detectBookishKhmerIssues(line);
    assert.equal(
      res.totalHard,
      0,
      `False positive hard hit on "${line}": ${res.hard.map((h) => `${h.code}(${h.match})`).join(', ')}`
    );
    assert.equal(res.needsRepair, false, `Unexpected needsRepair=true on "${line}"`);
  }

  // Verify compound ភាព allowlist guards produce 0 context hits too
  assert.equal(countBookishHits('ស្ថានភាពធ្ងន់ធ្ងរ'), 0);
  assert.equal(countBookishHits('គាត់ស្មោះត្រង់'), 0);
  assert.equal(countBookishHits('ខ្ញុំទៅធ្វើការ'), 0);
  assert.equal(countBookishHits('យ៉ាងម៉េចដែរ?'), 0);
  assert.equal(countBookishHits('នៅឈឺនៅឡើយ'), 0);
});

test('Genre exemptions (historical_palace) and recap exemptions (isRecap) work accurately', () => {
  // Palace exempts សូមអភ័យទោស, សូមមេត្តា, អនុញ្ញាតឱ្យ, OPENER_TAE
  assert.equal(detectBookishKhmerIssues('សូមអភ័យទោស', { genre: 'historical_palace' }).totalHard, 0);
  assert.equal(detectBookishKhmerIssues('សូមមេត្តា', { genre: 'historical_palace' }).totalContext, 0);
  assert.equal(detectBookishKhmerIssues('សូមអនុញ្ញាតឱ្យទូលបង្គំចូល', { genre: 'ancient' }).totalHard, 0);
  assert.equal(detectBookishKhmerIssues('តើព្រះអង្គយាងទៅណា?', { genre: 'palace' }).totalHard, 0);

  // Non-exempt calque still caught in palace
  assert.equal(detectBookishKhmerIssues('សម្រាប់ការធ្វើរឿងនេះ', { genre: 'historical_palace' }).needsRepair, true);

  // Modern scene still catches សូមអភ័យទោស and OPENER_TAE
  assert.equal(detectBookishKhmerIssues('សូមអភ័យទោស', { genre: 'modern_drama' }).needsRepair, true);
  assert.equal(detectBookishKhmerIssues('តើឯងចង់ទៅណា?', { genre: 'modern_drama' }).needsRepair, true);

  // isRecap skips dialogue-only OPENER_KUE, OPENER_TAE, CONN_SO, but STILL flags ELLIPSIS_PAUSE
  assert.equal(detectBookishKhmerIssues('គឺគាត់ជាមេដឹកនាំ', { isRecap: true }).totalContext, 0);
  assert.equal(detectBookishKhmerIssues('តើគាត់នឹងឈ្នះអត់?', { isRecap: true }).totalHard, 0);
  assert.equal(detectBookishKhmerIssues('ដូច្នេះ គាត់ក៏ចេញទៅ', { isRecap: true }).totalContext, 0);
  const recapEllipsis = detectBookishKhmerIssues('ពេលនោះឯង...', { isRecap: true });
  assert.equal(recapEllipsis.needsRepair, true);
  assert.ok(recapEllipsis.hard.some((h) => h.code === 'ELLIPSIS_PAUSE'));

  // strictContext elevates Tier-B hits into needsRepair=true
  const ctxOnly = detectBookishKhmerIssues('ប្រសិនបើឯងចង់ទៅ');
  assert.equal(ctxOnly.totalHard, 0);
  assert.ok(ctxOnly.totalContext >= 1);
  assert.equal(ctxOnly.needsRepair, false);
  assert.equal(detectBookishKhmerIssues('ប្រសិនបើឯងចង់ទៅ', { strictContext: true }).needsRepair, true);
});

test('All 26 harvested project regression lines: bad bookish lines flagged & all 26 spoken fixes pass', () => {
  const harvestedPairs = [
    { bad: 'រ៉ូបវែងដែលម៉ាក់ទិញឱ្យ តើកូនបានស្លៀកអត់?', fix: 'រ៉ូបវែងម៉ាក់ទិញឱ្យ ស្លៀកអត់កូន?', tier: 'none' },
    { bad: 'មានតែខ្ញុំទេដែលស្លៀកវែងដាច់យប់។', fix: 'មានតែខ្ញុំស្លៀកវែងម្ល៉េះ!', tier: 'none' },
    { bad: 'បើស្លៀករ៉ូបខ្លីក្រែងលោរ e លេចអីមិនល្អ។', fix: 'ស្លៀករ៉ូបខ្លី ប្រយ័ត្នលេចអស់!', tier: 'none' },
    { bad: 'ម៉ាក់កំពុងនិយាយរឿងធ្ងន់ធ្ងរជាមួយកូនណា។', fix: 'ម៉ាក់និយាយមែនទែនណាកូន!', tier: 'none' },
    { bad: 'មីងទីពីររបស់កូនប្រាប់ថា...', fix: 'មីងទីពីរប្រាប់ថា', tier: 'hard' },
    { bad: 'អាមនុស្សទុច្ចរិតអើយ!', fix: 'អាចង្រៃ!', tier: 'none' },
    { bad: 'សិស្សានុសិស្សចេះជួយគ្នាល្អណាស់។', fix: 'មិត្តរួមថ្នាក់ចេះជួយគ្នាល្អណាស់', tier: 'hard' },
    { bad: 'ស្មានថាខ្ញុំស្តាប់មិនបានទេឬ?', fix: 'ស្មានថាខ្ញុំស្តាប់អត់បានហ្អេ?', tier: 'hard' },
    { bad: 'សូម្បីតែមេ Yue Dao ក៏មិនហ៊ានស្លៀកខ្លាំងបែបនេះដែរ។', fix: 'សូម្បីមេ Yue Dao ក៏អត់ហ៊ានស្លៀកចឹងដែរ', tier: 'context' },
    { bad: 'គឺយកសមត្ថភាពជាធំ។', fix: 'សមត្ថភាពជាធំ!', tier: 'context' },
    { bad: 'តើអ្នកជាអ្នកណា?', fix: 'អ្នកជាអ្នកណា?', tier: 'hard' },
    { bad: 'ខ្ញុំមិនអាចខឹងចុះឡើយ។', fix: 'ខ្ញុំខឹងអត់កើតទេ', tier: 'hard' },
    { bad: 'មិនដែលត្រូវបានស្រីស្អាតចោមរោមច្រើនបែបនេះទេ', fix: 'អត់ដែលមានស្រីស្អាតចោមរោមច្រើនចឹងទេ', tier: 'context' },
    { bad: 'តើអូនដឹងខ្លួនដែរឬទេ?', fix: 'អូនដឹងខ្លួនអត់ហ្នឹង?', tier: 'hard' },
    { bad: 'គ្មានអ្នកណាម្នាក់អាចប៉ះបានឡើយ។', fix: 'កុំឱ្យអ្នកណាប៉ះ!', tier: 'hard' },
    { bad: 'មិនថាមានរឿងអ្វីក៏ដោយ កូនមិនត្រូវប្រើដៃធ្វើសកម្មភាពឡើយ', fix: 'ទោះម៉េចក៏កូនកុំវាយគ្នា!', tier: 'hard' },
    { bad: 'កម្រិតនៃការទិញនំផ្អែមរបស់គីរ្យូ រីង គឺតែងតែមានស្ថេរភាពជានិច្ច។', fix: 'គីរ្យូ រីង រើសនំផ្អែមនៅតែពូកែដដែល', tier: 'context' },
    { bad: 'អបរំរកវិធីឱ្យពួកគេហ៊ានធ្វើសកម្មភាពទៅ។', fix: 'ចឹងរកវិធីឱ្យពួកគេចុះដៃទៅ!', tier: 'none' },
    { bad: 'មានមុខញ៉ាំម្ហូបចិនដែរឬ?', fix: 'សមញ៉ាំម្ហូបចិនដែរហ្អេ?', tier: 'hard' },
    { bad: 'គឺឆ្អិនមិនទាន់ល្អសោះ', fix: 'អត់ទាន់ឆ្អិនល្អសោះ!', tier: 'context' },
    { bad: 'មិនមែនឯងខ្ញុំទេឬ?', fix: 'មែនអត់ថាឯងស្រឡាញ់ខ្ញុំ?', tier: 'hard' },
    { bad: 'ហេតុអ្វីបានជាពួកឯងទាំងអស់គ្នា', fix: 'ម៉េចបានពួកឯង', tier: 'hard' },
    { bad: 'ហេតុអ្វីអ្នកអាចស្នាក់នៅបន្ទប់ប្រធានាធិបតីបាន?', fix: 'ម៉េចបានឯងនៅបន្ទប់ប្រធានាធិបតីបាន?', tier: 'context' },
    { bad: 'អ្នកមិនខ្វល់ពីនាងពិតមែនឬ?', fix: 'ឯងអត់ខ្វល់ពីនាងមែនអត់?', tier: 'hard' },
    { bad: 'មិនបាច់អរគុណទេ នេះជាភាពកតញ្ញូដ៏ខ្លាំងក្លា។', fix: 'កុំអរគុណអី កូនល្អកម្រិតកំពូល!', tier: 'hard' },
    { bad: 'តើអូនអាចបោះបង់ព្រះអង្គត្រឹមតែរឿងនេះបានយ៉ាងដូចម្តេច?', fix: 'រឿងប៉ុណ្ណឹង ម៉េចអូនដាច់ចិត្តបោះបង់ទ្រង់បាន?', tier: 'hard' },
  ];

  assert.equal(harvestedPairs.length, 26);
  for (const { bad, fix, tier } of harvestedPairs) {
    const badRes = detectBookishKhmerIssues(bad);
    if (tier === 'hard') {
      assert.ok(badRes.totalHard >= 1, `Expected hard hit on harvested bad line: "${bad}"`);
    } else if (tier === 'context') {
      assert.ok(badRes.totalContext >= 1, `Expected context hit on harvested bad line: "${bad}"`);
    }
    const fixRes = detectBookishKhmerIssues(fix);
    assert.equal(
      fixRes.totalHard,
      0,
      `Expected 0 hard hits on spoken fix "${fix}", got: ${fixRes.hard.map((h) => h.code).join(', ')}`
    );
  }
});
