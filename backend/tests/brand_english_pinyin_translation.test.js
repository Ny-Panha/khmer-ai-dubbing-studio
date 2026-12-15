'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  isValidPinyinWord,
  toSpacedAsciiPinyin,
} = require('../utils/pinyinSpeakerUtils');
const {
  ALLOWED_ENGLISH_BRAND_TECH_TERMS,
  ALLOWED_ENGLISH_BRAND_PHRASES,
  validateKhmerTranslationQuality,
  findDisallowedLatinWords,
  isValidPureAllowedLatinCue,
  isSuspiciouslyShortKhmerTranslation,
  scanEpisodeBrokenSegments,
} = require('../utils/translationQuality');
const { translateAndValidateKhmer } = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');
const {
  generateModeSpecificScript,
  buildSingleLineRescueFeedback,
} = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { cleanKhmerSpokenText } = require('../services/pipeline/stages/stage6PromptAndConsistency');
const { cleanTextForTts } = require('../services/ttsService');
const { runRepairBrokenSegmentsJob } = require('../services/repairBrokenService');
const { saveSeriesMetadata, getSeriesMetadata } = require('../services/episodeService');
const os = require('node:os');

test('1. Hanyu Pinyin syllable validator accepts real Pinyin names and rejects English/Romanized-Khmer words', () => {
  for (const good of ['Lin', 'Feng', 'Su', 'Mei', 'Zhang', 'Jingjing', 'Chuan', 'Lín', 'Chuān', 'Zhāng', 'Jīngjīng', 'Ouyang', 'Zeng', 'Zhiwei']) {
    assert.equal(isValidPinyinWord(good), true, `Expected valid Pinyin: ${good}`);
  }
  for (const bad of ['Koman', 'Soursdey', 'Hello', 'World', 'Sorry', 'Please', 'Bong', 'Oun', 'Khnhom', 'Tver', 'Thanks']) {
    assert.equal(isValidPinyinWord(bad), false, `Expected invalid Pinyin: ${bad}`);
  }
  assert.equal(toSpacedAsciiPinyin('林峰'), 'Lin Feng');
  assert.equal(toSpacedAsciiPinyin('章菁菁'), 'Zhang Jingjing');
  assert.equal(toSpacedAsciiPinyin('Lín Chuān'), 'Lin Chuan');
});

test('2. validateKhmerTranslationQuality allows English Brand/Tech terms and Spaced Hanyu Pinyin names while rejecting general English & Romanized Khmer', () => {
  const validCases = [
    ['你加一下我的微信', 'បន្ថែម WeChat ខ្ញុំផង។'],
    ['我在抖音开直播了', 'ខ្ញុំបើក Live លើ TikTok ហើយ។'],
    ['扫码连一下WiFi吧', 'ស្កេន QR ភ្ជាប់ WiFi ផង។'],
    ['他是我们VIP大客户', 'គាត់ជាភ្ញៀវ VIP របស់ CEO យើង។'],
    ['下载这个App看YouTube和Facebook', 'ទាញ App នេះមើល YouTube Facebook និង Telegram។'],
    ['林总到了', 'លោកប្រធាន Lin មកដល់ហើយ។'],
    ['林峰哥哥别走', 'បងប្រុស Lin Feng កុំទៅអី!'],
    ['章菁菁在楼下等你', 'Zhang Jingjing កំពុងចាំអ្នកនៅជាន់ក្រោម។'],
    ['苏梅和苏曼来了', 'Su Mei និង Su Man មកដល់ហើយ។'],
    ['林川快过来', 'Lín Chuān ឆាប់មកនេះ!'],
  ];
  for (const [cn, km] of validCases) {
    const res = validateKhmerTranslationQuality(km, cn);
    assert.equal(res.valid, true, `Expected VALID for "${km}" (source "${cn}"), got ${res.code}: ${res.reason}`);
    assert.deepEqual(findDisallowedLatinWords(km, cn), []);
  }

  const invalidCases = [
    ['有事', 'មានរឿង Koman។'],
    ['你好哥哥', 'សួស្ដី soursdey បងប្រុស។'],
    ['对不起', 'ខ្ញុំ sorry ណាស់ please។'],
    ['你好世界', 'Hello world ខ្ញុំមកដល់ហើយ។'],
    ['别说话了', 'Stop talking ទៅ!'],
    ['你过来', 'You មកទីនេះ។'],
    ['她说的对', 'She និយាយត្រូវ។'],
    ['林峰你好', 'សួស្ដី Lin Feng បងប្រុស bong!'],
  ];
  for (const [cn, km] of invalidCases) {
    const res = validateKhmerTranslationQuality(km, cn);
    assert.equal(res.valid, false, `Expected INVALID for "${km}" (source "${cn}")`);
    assert.equal(res.code, 'FOREIGN_LATIN_LEAK', `Expected FOREIGN_LATIN_LEAK for "${km}", got ${res.code}`);
  }

  // Must not falsely flag concise Brand/Pinyin lines as suspiciously short
  assert.equal(isSuspiciouslyShortKhmerTranslation('你加一下林峰的微信', 'បន្ថែម WeChat Lin Feng។'), false);
});

test('3. Stage 7 passes English Brand/Tech and Spaced Pinyin character names with zero reviewNeeded or warnings', async () => {
  const input = [
    { sourceCueId: 'c1', startSec: 0, endSec: 2.5, originalChineseText: '你加一下我的微信', khmerText: 'បន្ថែម WeChat ខ្ញុំផង។', speaker: 'Lin Feng', speakerGender: 'MALE' },
    { sourceCueId: 'c2', startSec: 2.6, endSec: 5.0, originalChineseText: '林总在TikTok开直播了', khmerText: 'លោកប្រធាន Lin កំពុង Live លើ TikTok។', speaker: 'Su Mei', speakerGender: 'FEMALE' },
    { sourceCueId: 'c3', startSec: 5.1, endSec: 7.5, originalChineseText: '章菁菁在楼下等你', khmerText: 'Zhang Jingjing កំពុងចាំអ្នកនៅជាន់ក្រោម។', speaker: 'Su Mei', speakerGender: 'FEMALE' },
  ];
  const { validatedSegments, validationReport } = await translateAndValidateKhmer({ scriptSegments: input });
  assert.equal(validationReport.missingTranslationCount, 0);
  assert.equal(validationReport.reviewNeededCount, 0);
  assert.equal(validationReport.oneToOneMappingValid, true);
  for (const seg of validatedSegments) {
    assert.equal(seg.reviewNeeded, false, `Unexpected reviewNeeded on "${seg.khmerText}": ${JSON.stringify(seg.validationErrors)}`);
    assert.equal(seg.translationStatus, 'translated');
  }
});

test('4. cleanTextForTts & cleanKhmerSpokenText preserve English/Pinyin and auto-space Khmer-Latin boundaries cleanly', () => {
  assert.equal(cleanTextForTts('បន្ថែមWeChatខ្ញុំផង។'), 'បន្ថែម WeChat ខ្ញុំផង។');
  assert.equal(cleanTextForTts('លោកប្រធានLin Fengមកដល់ហើយ!'), 'លោកប្រធាន Lin Feng មកដល់ហើយ!');
  assert.equal(cleanTextForTts('បងប្រុសLín ChuānកំពុងLiveលើTikTok។'), 'បងប្រុស Lin Chuan កំពុង Live លើ TikTok។');
  assert.equal(cleanTextForTts('ស្កេនQRភ្ជាប់WiFiជាVIP។'), 'ស្កេន QR ភ្ជាប់ WiFi ជា VIP។');
  // Idempotent on already spaced text and does NOT insert space before Khmer period ។
  assert.equal(cleanTextForTts('បន្ថែម WeChat ខ្ញុំផង។'), 'បន្ថែម WeChat ខ្ញុំផង។');
  assert.equal(cleanTextForTts('បន្ថែមWeChat។'), 'បន្ថែម WeChat។');
  // Rank A phonetic normalization still works untouched
  assert.equal(cleanTextForTts('កម្រិតA'), 'កម្រិត អា');
  assert.equal(cleanTextForTts('កម្រិត S'), 'កម្រិត S');

  assert.equal(cleanKhmerSpokenText('បន្ថែមWeChatខ្ញុំផង។'), 'បន្ថែម WeChat ខ្ញុំផង។');
});

test('5. Stage 6 injects locked Spaced Pinyin Series Glossary (from seriesSpeakerMap & characters) and accepts Brand/Pinyin responses', async () => {
  let capturedPrompt = '';
  const mockAiClient = {
    models: {
      generateContent: async ({ contents }) => {
        capturedPrompt = String(contents[0] || '');
        return {
          text: JSON.stringify({
            summary: 'test',
            detectedGenre: 'modern',
            segments: [
              { index: 1, segmentId: 1, sourceCueId: 'b1', speaker: 'Lin Feng', gender: 'male', khmerText: 'បន្ថែម WeChat ខ្ញុំផង។' },
              { index: 2, segmentId: 2, sourceCueId: 'b2', speaker: 'Su Mei', gender: 'female', khmerText: 'លោកប្រធាន Lin មកដល់ហើយ។' },
            ],
          }),
        };
      },
    },
  };

  const result = await generateModeSpecificScript({
    mode: 'dialogue',
    reconciledSegments: [
      { id: 1, sourceCueId: 'b1', startSec: 0, endSec: 2.5, originalChineseText: '你加一下我的微信', speaker: 'Lín Fēng', voiceGender: 'male' },
      { id: 2, sourceCueId: 'b2', startSec: 2.6, endSec: 5.0, originalChineseText: '林总到了', speaker: 'Sū Méi', voiceGender: 'female' },
    ],
    seriesGlossary: {
      seriesSpeakerMap: {
        spk_lin_feng: { speakerId: 'spk_lin_feng', name: 'Lín Fēng', aliases: ['林峰', 'Lín Fēng'], gender: 'male', voiceId: 'km-KH-PisethNeural' },
      },
      characters: [
        { id: 'spk_su_mei', name: 'Sū Méi', aliases: ['苏梅'], gender: 'female', voiceId: 'km-KH-SreymomNeural' },
      ],
    },
    durationSec: 10,
    aiClient: mockAiClient,
    useTranslationCache: false,
    retryDelayMs: 0,
  });

  assert.match(capturedPrompt, /SERIES CHARACTER GLOSSARY \(LOCKED PINYIN/);
  assert.match(capturedPrompt, /林峰 -> "Lin Feng"/);
  assert.match(capturedPrompt, /苏梅 -> "Su Mei"/);
  assert.match(capturedPrompt, /WeChat/);
  assert.equal(result.scriptSegments[0].khmerText, 'បន្ថែម WeChat ខ្ញុំផង។');
  assert.equal(result.scriptSegments[1].khmerText, 'លោកប្រធាន Lin មកដល់ហើយ។');
  assert.equal(result.translationReport.untranslatedCount, 0);

  // Verify dub_pipeline.py prompt also carries the updated Brand-English + Spaced Pinyin rule
  const pySrc = fs.readFileSync(path.resolve(__dirname, '../../dub_pipeline.py'), 'utf8');
  assert.match(pySrc, /WeChat/);
  assert.match(pySrc, /Spaced Hanyu Pinyin/);
  assert.match(pySrc, /_KHMER_TO_LATIN/);
});

test('6. Pure Pinyin character-name callouts and pure Brand/Tech short cues pass without NO_KHMER_LETTERS_FOR_DIALOGUE', async () => {
  const validPureLatinCases = [
    ['沈念', 'Shen Nian'],
    ['林峰！', 'Lin Feng!'],
    ['章菁菁？', 'Zhang Jingjing?'],
    ['欧阳靖宇', 'Ouyang Jingyu'],
    ['灿灿', 'Can Can'],
    ['灿灿！', 'Can Can!'],
    ['曼曼', 'Man Man'],
    ['彬彬', 'Bin Bin'],
    ['灿灿啊', 'Can Can អើយ!'],
    ['沈念，沈念！', 'Shen Nian, Shen Nian!'],
    ['微信', 'WeChat'],
    ['无线网', 'WiFi'],
    ['二维码', 'QR'],
    ['抖音直播', 'TikTok Live'],
  ];
  for (const [cn, km] of validPureLatinCases) {
    const res = validateKhmerTranslationQuality(km, cn);
    assert.equal(res.valid, true, `Expected VALID pure-Latin cue "${km}" for "${cn}", got ${res.code}: ${res.reason}`);
    assert.deepEqual(findDisallowedLatinWords(km, cn), []);
    assert.equal(isValidPureAllowedLatinCue(km, cn), true);
  }
  assert.deepEqual(findDisallowedLatinWords('Can Can!', ''), [], 'Identical Pinyin names are allowed without source text');

  // Must still reject romanized sentences, disallowed English/Romanized Khmer, and long lines without Khmer
  const rejectedCases = [
    ['你好吗', 'Ni Hao Ma', 'NO_KHMER_LETTERS_FOR_DIALOGUE'],
    ['我是林峰', 'Wo Shi Lin Feng', 'NO_KHMER_LETTERS_FOR_DIALOGUE'],
    ['快去叫医生来救人', 'Lin Feng', 'NO_KHMER_LETTERS_FOR_DIALOGUE'],
    ['你好', 'Hello', 'NO_KHMER_LETTERS_FOR_DIALOGUE'],
    ['哥哥', 'Bong', 'NO_KHMER_LETTERS_FOR_DIALOGUE'],
    ['你来了', 'You Can មកទីនេះ។', 'FOREIGN_LATIN_LEAK'],
    ['她跑了', 'She Ran មកហើយ។', 'FOREIGN_LATIN_LEAK'],
    ['没有男人', 'No Man មកទីនេះ។', 'FOREIGN_LATIN_LEAK'],
  ];
  for (const [cn, km, expectedCode] of rejectedCases) {
    const res = validateKhmerTranslationQuality(km, cn);
    assert.equal(res.valid, false, `Expected INVALID for "${km}" (source "${cn}")`);
    assert.equal(res.code, expectedCode, `Expected ${expectedCode} for "${km}", got ${res.code}`);
  }

  // Verify Stage 7 accepts EP2-style pure name callout ("沈念" -> "Shen Nian") with zero reviewNeeded
  const { validatedSegments, validationReport } = await translateAndValidateKhmer({
    scriptSegments: [
      { sourceCueId: 'cue_0_28100_117', startSec: 28.1, endSec: 29.0, originalChineseText: '沈念', khmerText: 'Shen Nian', speaker: 'Chen Ju', speakerGender: 'MALE' },
      { sourceCueId: 'cue_0_29500_118', startSec: 29.5, endSec: 31.0, originalChineseText: '微信', khmerText: 'WeChat', speaker: 'Shen Nian', speakerGender: 'FEMALE' },
    ],
  });
  assert.equal(validationReport.missingTranslationCount, 0);
  assert.equal(validationReport.reviewNeededCount, 0);
  assert.equal(validationReport.oneToOneMappingValid, true);
  assert.equal(validatedSegments[0].reviewNeeded, false);
  assert.equal(validatedSegments[0].translationStatus, 'translated');
  assert.equal(validatedSegments[1].reviewNeeded, false);
  assert.equal(validatedSegments[1].translationStatus, 'translated');
});

test('7. Frontend ESM translationQuality.js matches Backend CommonJS 100% (Brand/Tech, Pinyin, pure Latin cues, Greek leak)', async () => {
  const frontendTqUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js')
  ).href;
  const fe = await import(frontendTqUrl);
  const reduplicatedNicknameCases = [
    ['灿灿', 'Can Can'],
    ['灿灿！', 'Can Can!'],
    ['曼曼', 'Man Man'],
    ['彬彬', 'Bin Bin'],
  ];
  for (const [cn, km] of reduplicatedNicknameCases) {
    const backendResult = validateKhmerTranslationQuality(km, cn);
    const frontendResult = fe.validateKhmerTranslationQuality(km, cn);
    assert.equal(backendResult.valid, true, `Backend rejected reduplicated nickname "${km}"`);
    assert.equal(frontendResult.valid, true, `Frontend rejected reduplicated nickname "${km}"`);
    assert.notEqual(backendResult.code, 'NO_KHMER_LETTERS_FOR_DIALOGUE');
    assert.notEqual(backendResult.code, 'FOREIGN_LATIN_LEAK');
    assert.equal(isValidPureAllowedLatinCue(km, cn), true);
    assert.equal(fe.isValidPureAllowedLatinCue(km, cn), true);
  }

  // Exact Brand/Tech whitelist parity
  assert.deepEqual(
    Array.from(fe.ALLOWED_ENGLISH_BRAND_TECH_TERMS).sort(),
    Array.from(ALLOWED_ENGLISH_BRAND_TECH_TERMS).sort(),
    'ALLOWED_ENGLISH_BRAND_TECH_TERMS must match 100% between backend and frontend'
  );

  // Exact isValidPinyinWord parity
  const pinyinSamples = [
    'Lin', 'Feng', 'Shen', 'Nian', 'Xiyang', 'Dajiang', 'Zhenfeng', 'Zhang', 'Jingjing',
    'Ouyang', 'Lín', 'Chuān', 'Koman', 'Soursdey', 'Hello', 'World', 'Bong', 'Sorry',
  ];
  for (const w of pinyinSamples) {
    assert.equal(fe.isValidPinyinWord(w), isValidPinyinWord(w), `isValidPinyinWord mismatch on "${w}"`);
  }

  // Exact validateKhmerTranslationQuality + findDisallowedLatinWords + isValidPureAllowedLatinCue parity
  const cases = [
    ['陈局怎么停了', 'ម៉េចបានលោកប្រធាន Chen ឈប់?'],
    ['锡阳分局大厦有地下吗', 'តើអគារសាខា Xiyang មានជាន់ក្រោមដីទេ?'],
    ['我在这我是赵烈', 'ខ្ញុំនៅទីនេះ! ខ្ញុំគឺ Zhao Lie!'],
    ['疯了照片没AI痕迹', 'ឆ្កួតហើយ រូបថតគ្មានស្នាម AI ទេ'],
    ['真以为我陈振峰怕了你们大江分局吗', 'ស្មានថាយើង Chen Zhenfeng ខ្លាចសាខា Dajiang ពួកឯងមែនទេ?'],
    ['沈念', 'Shen Nian!'],
    ['沈念', 'Shen Nian...'],
    ['灿灿', 'Can Can'],
    ['灿灿！', 'Can Can!'],
    ['曼曼', 'Man Man'],
    ['彬彬', 'Bin Bin'],
    ['灿灿啊', 'Can Can អើយ!'],
    ['微信', 'WeChat'],
    ['无线网', 'WiFi'],
    ['你加一下我的微信', 'បន្ថែម WeChat ខ្ញុំផង។'],
    ['你好吗', 'Ni Hao Ma'],
    ['你好世界', 'Hello world ខ្ញុំមកដល់ហើយ។'],
    ['有事', 'មានរឿង Koman។'],
    ['你来了', 'You Can មកទីនេះ។'],
    ['她跑了', 'She Ran មកហើយ។'],
    ['没有男人', 'No Man មកទីនេះ។'],
    ['林峰你好', 'សួស្ដី Lin Feng បងប្រុស bong!'],
    ['总不会错的', 'σίγουρα មិនខុសទេ!'],
  ];

  for (const [cn, km] of cases) {
    const bVal = validateKhmerTranslationQuality(km, cn);
    const fVal = fe.validateKhmerTranslationQuality(km, cn);
    assert.equal(fVal.valid, bVal.valid, `valid mismatch on "${km}" (src "${cn}")`);
    assert.equal(fVal.code, bVal.code, `code mismatch on "${km}" (src "${cn}")`);
    assert.deepEqual(fe.findDisallowedLatinWords(km, cn), findDisallowedLatinWords(km, cn), `findDisallowedLatinWords mismatch on "${km}"`);
    assert.equal(fe.isValidPureAllowedLatinCue(km, cn), isValidPureAllowedLatinCue(km, cn), `isValidPureAllowedLatinCue mismatch on "${km}"`);
    assert.equal(fe.isSuspiciouslyShortKhmerTranslation(cn, km), isSuspiciouslyShortKhmerTranslation(cn, km), `isSuspiciouslyShortKhmerTranslation mismatch on "${km}"`);
  }

  // Exact scanEpisodeBrokenSegments parity on EP2/EP3-style episode
  const mockEp = {
    id: 'ep_parity',
    scriptData: {
      segments: cases.map(([cn, km], i) => ({
        id: i + 1,
        chineseText: cn,
        khmerText: km,
        audioUrl: `/uploads/ep_parity/seg_${i + 1}.mp3`,
        ttsStatus: 'ready',
      })),
    },
  };
  const beScan = scanEpisodeBrokenSegments(mockEp);
  const feScan = fe.scanEpisodeBrokenSegments(mockEp);
  assert.deepEqual(feScan.textBrokenSegmentIds, beScan.textBrokenSegmentIds);
  assert.deepEqual(feScan.voiceBrokenSegmentIds, beScan.voiceBrokenSegmentIds);
  assert.equal(feScan.totalBrokenCount, beScan.totalBrokenCount);
});

test('8. Global luxury car brands & multi-word brand phrases (Rolls-Royce, Land Rover, Range Rover) pass 100% parity while standalone generic/foreign words remain rejected', async () => {
  const frontendTqUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js')
  ).href;
  const fe = await import(frontendTqUrl);

  assert.deepEqual(
    Array.from(fe.ALLOWED_ENGLISH_BRAND_PHRASES).sort(),
    Array.from(ALLOWED_ENGLISH_BRAND_PHRASES).sort(),
    'ALLOWED_ENGLISH_BRAND_PHRASES must match 100% between backend and frontend'
  );

  const allowedBrandCases = [
    ['比劳斯莱斯的后排还得劲', 'ស្រួលជាងកៅអីក្រោយ Rolls-Royce ទៀត'],
    ['比劳斯莱斯的后排还得劲', 'ស្រួលជាងកៅអីក្រោយ Rolls Royce ទៀត'],
    ['兄弟開路虎的感覺嗎？', 'អារម្មណ៍ដែលបងប្អូនបើកឡាន Land Rover នោះ?'],
    ['我都沒開上攬勝', 'ខ្ញុំមិនទាន់បានបើក Range Rover ផង'],
    ['路虎攬勝', 'Range Rover'],
    ['迈巴赫来了', 'ឡាន Maybach មកដល់ហើយ'],
    ['宾利和兰博基尼', 'ឡាន Bentley និង Lamborghini'],
  ];
  for (const [cn, km] of allowedBrandCases) {
    const beRes = validateKhmerTranslationQuality(km, cn);
    const feRes = fe.validateKhmerTranslationQuality(km, cn);
    assert.equal(beRes.valid, true, `Backend rejected valid brand "${km}" (${beRes.code}: ${beRes.reason})`);
    assert.equal(feRes.valid, true, `Frontend rejected valid brand "${km}" (${feRes.code}: ${feRes.reason})`);
    assert.deepEqual(findDisallowedLatinWords(km, cn), []);
    assert.deepEqual(fe.findDisallowedLatinWords(km, cn), []);
  }

  // Standalone tokens from brand phrases ("Land", "Rover"), general English verbs ("add"),
  // and foreign/cartoon names or fake-Pinyin splits ("Usagi", "U sa gi", "Tom", "Jerry", "Spike", "Spark") must stay rejected
  const rejectedCases = [
    ['土地很大', 'Land នេះធំណាស់', 'FOREIGN_LATIN_LEAK'],
    ['兄弟开路虎', 'បងប្អូនបើកឡាន Rover', 'FOREIGN_LATIN_LEAK'],
    ['对 之前一直没加', 'មែន មុននេះអត់ទាន់ add ទេ', 'FOREIGN_LATIN_LEAK'],
    ['我想要乌萨奇', 'ខ្ញុំចង់បាន Usagi', 'FOREIGN_LATIN_LEAK'],
    ['我想要乌萨奇', 'ខ្ញុំចង់បាន U sa gi', 'FOREIGN_LATIN_LEAK'],
    ['乌萨奇', 'Usagi?', 'NO_KHMER_LETTERS_FOR_DIALOGUE'],
    ['汤姆', 'Tom?', 'NO_KHMER_LETTERS_FOR_DIALOGUE'],
    ['那是不是还有杰瑞', 'អញ្ចឹងមាន Jerry ដែរមែនទេ?', 'FOREIGN_LATIN_LEAK'],
    ['斯帕克应该在一楼', 'Spike គួរនៅជាន់ទី 1', 'FOREIGN_LATIN_LEAK'],
    ['斯帕克应该在一楼', 'Spark គួរនៅជាន់ទី 1', 'FOREIGN_LATIN_LEAK'],
  ];
  for (const [cn, km, expectedCode] of rejectedCases) {
    const beRes = validateKhmerTranslationQuality(km, cn);
    const feRes = fe.validateKhmerTranslationQuality(km, cn);
    assert.equal(beRes.valid, false, `Backend should reject "${km}"`);
    assert.equal(beRes.code, expectedCode, `Backend code mismatch on "${km}": got ${beRes.code}`);
    assert.equal(feRes.valid, false, `Frontend should reject "${km}"`);
    assert.equal(feRes.code, expectedCode, `Frontend code mismatch on "${km}": got ${feRes.code}`);
  }
});

test('9. Repair pre-seeds forbiddenLatinWords on Pass 1 and escalates to strict pure-Khmer rescue on repeated Latin/no-Khmer leaks (add, Usagi, Tom, Jerry, Spike)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub-strict-khmer-repair-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const seriesId = 'series_latin_leak_escalation';
  const episodeId = 'ep_32';

  try {
    saveSeriesMetadata(
      {
        id: seriesId,
        title: 'Strict Pure Khmer Repair Test',
        episodes: [
          {
            id: episodeId,
            episodeNumber: 32,
            title: 'EP32',
            scriptData: {
              hasScript: true,
              segments: [
                {
                  id: 1,
                  startSec: 0,
                  endSec: 2,
                  chineseText: '对 之前一直没加',
                  khmerText: 'មែន មុននេះអត់ទាន់ add ទេ',
                  ttsStatus: 'pending',
                },
                {
                  id: 2,
                  startSec: 2,
                  endSec: 4,
                  chineseText: '我想要乌萨奇',
                  khmerText: 'ខ្ញុំចង់បាន Usagi',
                  ttsStatus: 'pending',
                },
                {
                  id: 3,
                  startSec: 4,
                  endSec: 5.5,
                  chineseText: '乌萨奇',
                  khmerText: 'Usagi?',
                  ttsStatus: 'pending',
                },
                {
                  id: 4,
                  startSec: 5.5,
                  endSec: 7.5,
                  chineseText: '斯帕克应该在一楼',
                  khmerText: 'Spike គួរនៅជាន់ទី 1',
                  ttsStatus: 'pending',
                },
              ],
            },
          },
        ],
      },
      { projectsDir }
    );

    const calls = [];
    const mockAiClient = {
      models: {
        generateContent: async ({ contents, config }) => {
          const promptText = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
          const sysText = String(config?.systemInstruction || '');
          calls.push({ promptText, sysText });

          // Pass 1 (Batch): fixes #1 immediately using pre-seeded forbiddenLatinWords, still fails #2/#3/#4
          if (calls.length === 1) {
            return {
              text: JSON.stringify([
                { id: 1, khmerText: 'មែនហើយ មុននេះអត់ទាន់បានបន្ថែមគ្នាទេ។' },
                { id: 2, khmerText: 'ខ្ញុំចង់បាន U sa gi' },
                { id: 3, khmerText: 'Usagi?' },
                { id: 4, khmerText: 'Spark គួរនៅជាន់ទី 1' },
              ]),
            };
          }
          // Pass 2 (Retry Batch): still leaks on #2/#3/#4 to force single-line rescue
          if (calls.length === 2) {
            return {
              text: JSON.stringify([
                { id: 2, khmerText: 'ខ្ញុំចង់បាន U sa gi' },
                { id: 3, khmerText: 'Usagi?' },
                { id: 4, khmerText: 'Spark គួរនៅជាន់ទី 1' },
              ]),
            };
          }
          // Single-line rescue: fail attempt 0 to trigger attempt 1 STRICT PURE KHMER mode!
          if (promptText.includes('STRICT PURE KHMER REPAIR')) {
            if (promptText.includes('sourceChineseToTranslate: "我想要乌萨奇"')) {
              return { text: JSON.stringify({ id: 2, khmerText: 'ខ្ញុំចង់បានអ៊ូសាហ្គី។' }) };
            }
            if (promptText.includes('sourceChineseToTranslate: "乌萨奇"')) {
              return { text: JSON.stringify({ id: 3, khmerText: 'អ៊ូសាហ្គី?' }) };
            }
            return { text: JSON.stringify({ id: 4, khmerText: 'ស្ប៉ៃក៍គួរនៅជាន់ទីមួយ។' }) };
          }
          // Single-line attempt 0 intentionally leaks again to verify strict pure-Khmer escalation
          if (promptText.includes('sourceChineseToTranslate: "我想要乌萨奇"')) {
            return { text: JSON.stringify({ id: 2, khmerText: 'ខ្ញុំចង់បាន Usagi' }) };
          }
          if (promptText.includes('sourceChineseToTranslate: "乌萨奇"')) {
            return { text: JSON.stringify({ id: 3, khmerText: 'Usagi?' }) };
          }
          return { text: JSON.stringify({ id: 4, khmerText: 'Spike គួរនៅជាន់ទី 1' }) };
        },
      },
    };

    const result = await runRepairBrokenSegmentsJob(
      {
        jobId: 'job_strict_khmer_test',
        seriesId,
        episodeId,
        config: { repairText: true, repairVoice: false, skipTts: true },
      },
      {
        projectsDir,
        baseUploadsDir: tmpRoot,
        aiClient: mockAiClient,
        fallbackModels: ['gemini-3.5-flash-lite'],
      }
    );

    assert.equal(result.status, 'completed');
    assert.equal(result.textFixed, 4);
    assert.equal(result.remainingCount, 0);

    // Pass 1 must ALREADY include pre-seeded forbiddenLatinWords & previousRejectedText
    assert.match(calls[0].promptText, /forbiddenLatinWords/);
    assert.match(calls[0].promptText, /"add"/);
    assert.match(calls[0].promptText, /"Usagi"/);
    assert.match(calls[0].promptText, /CRITICAL REPAIR OVERRIDE/);

    // Final single-line rescue must switch to STRICT PURE KHMER prompt + clean system instruction (no conflicting Pinyin rule!)
    const strictCalls = calls.filter((c) => c.promptText.includes('STRICT PURE KHMER REPAIR'));
    assert.equal(strictCalls.length, 3, 'Expected strict pure-Khmer escalation on all 3 stubborn lines (#2, #3, #4)');
    for (const sc of strictCalls) {
      assert.match(sc.sysText, /ZERO English\/Latin\/Pinyin\/Romaji letters/);
      assert.doesNotMatch(sc.sysText, /Spaced Hanyu Pinyin/);
    }

    const refreshed = getSeriesMetadata(seriesId, { projectsDir, forceDisk: true });
    const segs = refreshed.episodes[0].scriptData.segments;
    assert.equal(segs[0].khmerText, 'មែនហើយ មុននេះអត់ទាន់បានបន្ថែមគ្នាទេ។');
    assert.equal(segs[1].khmerText, 'ខ្ញុំចង់បានអ៊ូសាហ្គី។');
    assert.equal(segs[2].khmerText, 'អ៊ូសាហ្គី?');
    assert.equal(segs[3].khmerText, 'ស្ប៉ៃក៍គួរនៅជាន់ទីមួយ។');

    // Stage 6 feedback for NO_KHMER_LETTERS_FOR_DIALOGUE on non-Pinyin foreign name must instruct PURE KHMER SCRIPT
    const qUsagiCue = validateKhmerTranslationQuality('Usagi?', '乌萨奇');
    assert.equal(qUsagiCue.code, 'NO_KHMER_LETTERS_FOR_DIALOGUE');
    const stage6Fb = buildSingleLineRescueFeedback(qUsagiCue, 'Usagi?', '乌萨奇');
    assert.match(stage6Fb, /PURE KHMER SCRIPT/);
    assert.match(stage6Fb, /Usagi/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
