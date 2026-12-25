const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  applyTranslatedSegmentResult,
  cleanKhmerDialogueText,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { translateAndValidateKhmer } = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');
const { generateSegmentTTS } = require('../services/pipeline/stages/stage9_generateSegmentTTS');

test('dialogue sanitizer removes role prefixes and speaker tags but preserves spoken character names', () => {
  const examples = [
    ['តួប្រុស 3: Jiàn Ge មកហើយ!', 'Jiàn Ge មកហើយ!'],
    ['[តួស្រីទី 2] — ខ្ញុំដឹងហើយ!', 'ខ្ញុំដឹងហើយ!'],
    ['តួអង្គ 5៖ ឈប់សិន!', 'ឈប់សិន!'],
    ['Speaker_04: ទៅឥឡូវនេះ!', 'ទៅឥឡូវនេះ!'],
    ['តួប្រុស 3៖ តួស្រី 2: ជួយខ្ញុំផង!', 'ជួយខ្ញុំផង!'],
    ['សួស្តី Jiàn Ge!', 'សួស្តី Jiàn Ge!'],
  ];

  for (const [input, expected] of examples) {
    assert.equal(cleanKhmerDialogueText(input), expected, input);
  }
});

test('Stage 6 translation candidates keep role labels in speaker metadata, not in any dialogue alias', () => {
  const lines = [
    { source: '见过他吗', role: 'តួប្រុស 3', leaked: 'តួប្រុស 3៖ Jiàn Ge មកហើយ!' },
    { source: '我知道了', role: 'តួស្រី 2', leaked: '[តួស្រី 2]៖ ខ្ញុំដឹងហើយ!' },
    { source: '快走', role: 'តួប្រុស 4', leaked: 'Speaker_04: ទៅឥឡូវនេះ!' },
  ];

  for (const [index, line] of lines.entries()) {
    const segment = {
      id: index + 1,
      sourceCueId: `cue_${index + 1}`,
      startSec: index * 2,
      endSec: index * 2 + 1,
      originalChineseText: line.source,
      speaker: line.role,
    };

    assert.equal(
      applyTranslatedSegmentResult(segment, { speaker: line.role, voiceGender: 'male', khmerText: line.leaked }, 10, index),
      true
    );
    assert.equal(segment.speaker, line.role, 'Speaker metadata must not be stripped or moved');
    assert.equal(segment.khmerTranslatedText, cleanKhmerDialogueText(line.leaked));
    assert.equal(segment.khmerText, cleanKhmerDialogueText(line.leaked));
    assert.equal(segment.khmer, cleanKhmerDialogueText(line.leaked));
  }
});

test('Step 1 script generation strips leaked labels across multiple episodes and lines', async () => {
  const episodes = [31, 33, 44, 46, 47, 50, 52, 54, 55];
  const outputs = [
    { source: '见过他吗', speaker: 'តួប្រុស 3', leaked: 'តួប្រុស 3៖ Jiàn Ge មកហើយ!', expected: 'Jiàn Ge មកហើយ!' },
    { source: '我知道了', speaker: 'តួស្រី 2', leaked: '[តួស្រីទី 2] ខ្ញុំដឹងហើយ!', expected: 'ខ្ញុំដឹងហើយ!' },
    { source: '快走', speaker: 'តួប្រុស 4', leaked: 'Speaker_04: ទៅឥឡូវនេះ!', expected: 'ទៅឥឡូវនេះ!' },
  ];

  for (const episodeNumber of episodes) {
    let prompt = '';
    const generated = await generateModeSpecificScript({
      mode: 'dialogue',
      reconciledSegments: outputs.map((line, index) => ({
        id: index + 1,
        startSec: index * 2,
        endSec: index * 2 + 1.5,
        originalChineseText: line.source,
      })),
      durationSec: 6,
      aiClient: {
        models: {
          generateContent: async ({ contents }) => {
            prompt = String(contents[0] || '');
            return {
              text: JSON.stringify({
                episodeNumber,
                segments: outputs.map((line, index) => ({
                  index: index + 1,
                  speaker: line.speaker,
                  voiceGender: index === 1 ? 'female' : 'male',
                  khmerText: line.leaked,
                })),
              }),
            };
          },
        },
      },
    });

    assert.match(prompt, /Speaker labels outside speech only/, `EP${episodeNumber}`);
    assert.deepEqual(generated.scriptSegments.map((seg) => seg.khmerText), outputs.map((line) => line.expected), `EP${episodeNumber}`);
    assert.deepEqual(generated.scriptSegments.map((seg) => seg.speaker), outputs.map((line) => line.speaker), `EP${episodeNumber}`);
  }
});

test('Stage 7 removes leaked prefixes across stored dialogue aliases and flags label-only output for review', async () => {
  const { validatedSegments, validationReport } = await translateAndValidateKhmer({
    scriptSegments: [
      { id: 1, originalChineseText: '你好', speaker: 'តួប្រុស 3', khmerTranslatedText: 'តួប្រុស 3៖ សួស្តីបង!' },
      { id: 2, originalChineseText: '我知道了', speaker: 'តួស្រី 2', khmerText: '[តួស្រីទី 2] ខ្ញុំដឹងហើយ!' },
      { id: 3, originalChineseText: '快走', speaker: 'តួប្រុស 4', khmer: 'Speaker_04: ទៅឥឡូវនេះ!' },
      { id: 4, originalChineseText: '你是谁', khmerTranslatedText: 'តួប្រុស 3' },
    ],
  });

  assert.deepEqual(validatedSegments.slice(0, 3).map((seg) => seg.khmerText), [
    'សួស្តីបង!',
    'ខ្ញុំដឹងហើយ!',
    'ទៅឥឡូវនេះ!',
  ]);
  assert.deepEqual(validatedSegments.slice(0, 3).map((seg) => seg.translationStatus), [
    'translated',
    'translated',
    'translated',
  ]);
  assert.equal(validatedSegments[0].speaker, 'តួប្រុស 3');
  assert.equal(validatedSegments[3].khmerText, '');
  assert.equal(validatedSegments[3].translationStatus, 'review_needed');
  assert.equal(validationReport.missingTranslationCount, 1);
});

test('Stage 9 passes sanitized spoken text to TTS even for legacy stored segments', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speaker-label-tts-'));
  const audioDir = path.join(tmpDir, 'audio');
  const cacheDir = path.join(tmpDir, 'cache');
  const outputPath = path.join(audioDir, 'seg_1.mp3');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let spokenToTts = '';
  const result = await generateSegmentTTS({
    segments: [{
      id: 1,
      speaker: 'តួប្រុស 3',
      khmerTranslatedText: 'តួប្រុស 3៖ Jiàn Ge មកហើយ!',
      voiceId: 'km-KH-PisethNeural',
      duration: 2,
      startSec: 0,
      endSec: 2,
    }],
    audioDir,
    baseUploadsDir: tmpDir,
    cacheDirOverride: cacheDir,
    forceRegen: true,
    autoShortenOverflow: false,
    durationValidatorFn: async () => 1.5,
    generateSingleFn: async (segment) => {
      spokenToTts = segment.khmerText;
      fs.writeFileSync(outputPath, Buffer.alloc(1200, 0xaa));
      return {
        ...segment,
        audioFile: path.basename(outputPath),
        audioPath: outputPath,
        audioUrl: '/uploads/audio/seg_1.mp3',
        audioDurationSec: 1.5,
        finalAudioDuration: 1.5,
      };
    },
  });

  assert.equal(spokenToTts, 'Jiàn Ge មកហើយ!');
  assert.equal(result.segmentsWithAudio[0].khmerText, 'Jiàn Ge មកហើយ!');
  assert.equal(result.segmentsWithAudio[0].speaker, 'តួប្រុស 3');
});

test('inline numbered role tags are stripped mid-sentence across EP 32-55 while natural Khmer nouns stay intact', () => {
  const cases = [
    ['ខ្ញុំ តួប្រុស 6 នេះក៏ស្ថិតក្នុងដំណាក់កាលស្នូលមាសដែរ!', 'ខ្ញុំ នេះក៏ស្ថិតក្នុងដំណាក់កាលស្នូលមាសដែរ!'],
    ['អរគុណព្រះគុណ តួប្រុស 6...', 'អរគុណព្រះគុណ...'],
    ['ហើយ តួស្រី 1 មិនត្រូវនៅបន្ទប់តែមួយជាមួយគាត់ពីរនាក់ឡើយ។', 'ហើយ មិនត្រូវនៅបន្ទប់តែមួយជាមួយគាត់ពីរនាក់ឡើយ។'],
    ['ខ្ញុំមិនមែនជាមនុស្សប្រុសសង្ហា...', 'ខ្ញុំមិនមែនជាមនុស្សប្រុសសង្ហា...'],
    ['ចុះបើ Chen Jian ធ្លាប់បន់ស្រន់ជាមួយ Jin Ailang វិញ?', 'ចុះបើ Chen Jian ធ្លាប់បន់ស្រន់ជាមួយ Jin Ailang វិញ?'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(cleanKhmerDialogueText(input), expected, input);
  }
});
