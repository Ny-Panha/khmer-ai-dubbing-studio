const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const { createPipelineWorkerHandler } = require('../services/pipeline/jobWorker');
const { JOB_STATUS } = require('../services/pipeline/productionJobQueue');
const { buildOcrOnlySegments } = require('../services/pipeline/pipelineTypes');

test('normalizeDubbingOptions preserves ocr_only mode and routes through 10-step dialogue path with ocrOnly=true', async () => {
  const modPath = path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js');
  const { normalizeDubbingOptions } = await import(pathToFileURL(modPath).href);

  const ep = { id: 'ep_7', videoFile: 'ep7.mp4' };
  const norm = normalizeDubbingOptions(ep, 'translate', { pipelineMode: 'ocr_only' }, { seriesId: 's1' });
  assert.equal(norm.generationMode, 'ocr_only');
  assert.equal(norm.pipelineMode, 'ocr_only');
  assert.equal(norm.ocrOnly, true);
  assert.equal(norm.mode, 'dialogue');
});

test('buildOcrOnlySegments preserves ASR+OCR Chinese cues, named speakers, and clears Khmer for ChatGPT SRT Bridge', () => {
  const reconciled = [
    {
      startSec: 0.5,
      endSec: 2.1,
      originalChineseText: '你们两派私斗内讧',
      evidenceSource: 'audio_and_ocr',
      voiceGender: 'male',
      voiceId: 'km-KH-PisethNeural',
      speakerName: 'Lin Feng',
      speaker: 'Lin Feng',
    },
    {
      startSec: 2.4,
      endSec: 4.0,
      originalChineseText: '别过来！',
      evidenceSource: 'audio_asr',
      acousticGender: 'female',
      speakerName: 'តួអង្គ',
      speaker: 'តួអង្គ',
    },
  ];
  const out = buildOcrOnlySegments(reconciled, 'male');
  assert.equal(out.length, 2);
  assert.equal(out[0].evidenceSource, 'audio_and_ocr');
  assert.equal(out[0].speakerName, 'Lin Feng');
  assert.equal(out[0].khmerText, '');
  assert.equal(out[0].status, 'ocr_ready');
  assert.equal(out[0].source, 'ocr_only_srt');
  assert.equal(out[1].evidenceSource, 'audio_asr');
  assert.equal(out[1].voiceGender, 'female');
  assert.equal(out[1].voiceId, 'km-KH-SreymomNeural');
  assert.equal(out[1].speakerName, 'តួស្រី 1');
  assert.equal(out[1].khmerText, '');
});

test('pipelineWorker allows ocrOnly job to run with ZERO Gemini API keys', async () => {
  let receivedArgs = null;
  const fakeQueue = {
    getJobSignal: () => null,
  };
  const handler = createPipelineWorkerHandler(fakeQueue, {
    extractAllGeminiKeys: () => [],
    runDubbingPipeline: async (args) => {
      receivedArgs = args;
      return { success: true, segments: [{ id: 1, originalChineseText: '你好' }] };
    },
  });

  const existingFile = __filename; // Guaranteed existing file path for fs.existsSync check
  const result = await handler({
    jobId: 'job_ocr_only_test',
    seriesId: 'series_test',
    episodeId: 'ep_1',
    videoPath: existingFile,
    mode: 'fast_ocr',
    status: JOB_STATUS.RUNNING,
    config: {
      mode: 'fast_ocr',
      generationMode: 'ocr_only',
      ocrOnly: true,
    },
  });

  assert.equal(result.success, true);
  assert.equal(receivedArgs.ocrOnly, true);
  assert.equal(receivedArgs.apiKey, null);
});

test('pipelineWorker passes available Gemini API keys in ocrOnly mode so Stage 3 Vision can verify Chinese subtitles', async () => {
  let receivedArgs = null;
  const fakeQueue = {
    getJobSignal: () => null,
  };
  const handler = createPipelineWorkerHandler(fakeQueue, {
    extractAllGeminiKeys: () => ['key_alpha', 'key_beta'],
    runDubbingPipeline: async (args) => {
      receivedArgs = args;
      return { success: true, segments: [{ id: 1, originalChineseText: '你们两派私斗内讧' }] };
    },
  });

  const result = await handler({
    jobId: 'job_ocr_gemini_check_test',
    seriesId: 'series_test',
    episodeId: 'ep_6',
    videoPath: __filename,
    mode: 'fast_ocr',
    status: JOB_STATUS.RUNNING,
    config: {
      mode: 'fast_ocr',
      generationMode: 'ocr_only',
      ocrOnly: true,
    },
  });

  assert.equal(result.success, true);
  assert.equal(receivedArgs.ocrOnly, true);
  assert.equal(receivedArgs.apiKey, 'key_alpha,key_beta');
});

test('ChatGPT Bridge converts OCR-only Chinese segments (empty Khmer) into ready-to-copy SRT', async () => {
  const modPath = path.resolve(__dirname, '../../frontend/src/utils/chatgptSrtBridge.js');
  const bridge = await import(pathToFileURL(modPath).href);

  const ocrSegments = [
    {
      id: 1,
      startSec: 1.4,
      endSec: 2.97,
      originalChineseText: '你们两派私斗内讧',
      khmerText: '',
      voiceGender: 'male',
      voiceId: 'km-KH-PisethNeural',
      source: 'ocr_only_srt',
      translationStatus: 'needs_translation',
    },
    {
      id: 2,
      startSec: 2.97,
      endSec: 5.4,
      originalChineseText: '在市区造成巨大伤亡',
      khmerText: '',
      voiceGender: 'female',
      voiceId: 'km-KH-SreymomNeural',
      source: 'ocr_only_srt',
      translationStatus: 'needs_translation',
    },
  ];

  const cues = bridge.segmentsToBridgeCues(ocrSegments);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].sourceText, '你们两派私斗内讧');
  assert.equal(cues[1].sourceText, '在市区造成巨大伤亡');

  const chunks = bridge.buildBridgeChunks(cues, 'all');
  assert.equal(chunks.length, 1);
  const prompt = bridge.buildChatGptChunkPrompt(chunks[0], { totalChunks: 1 });
  assert.match(prompt, /你们两派私斗内讧/);
  assert.match(prompt, /00:00:01,400 --> 00:00:02,970/);

  const merged = bridge.mergeBridgeTranslationsToSegments('episode', ocrSegments, cues, {
    1: 'ពួកអ្នកទាំងពីរបក្សប្រយុទ្ធគ្នាឯង',
    2: 'បណ្ដាលឱ្យមនុស្សស្លាប់និងរបួសជាច្រើន',
  });
  assert.equal(merged[0].khmerText, 'ពួកអ្នកទាំងពីរបក្សប្រយុទ្ធគ្នាឯង');
  assert.equal(merged[0].voiceId, 'km-KH-PisethNeural');
  assert.equal(merged[1].voiceId, 'km-KH-SreymomNeural');
  assert.equal(merged[1].translationStatus, 'translated');
});

test('isEpisodeOcrOnlyPending distinguishes Chinese SRT pending from Khmer translated', async () => {
  const helperPath = path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js');
  const { isEpisodeOcrOnlyPending } = await import(pathToFileURL(helperPath).href);

  const ocrPendingEp = {
    id: 'ep_6',
    generationMode: 'ocr_only',
    status: 'ocr_ready',
    scriptData: {
      ocrOnly: true,
      source: 'ocr_only_srt',
      segments: [
        { id: 1, startSec: 1, endSec: 2.5, originalChineseText: '你们两派私斗内讧', khmerText: '', khmerTranslatedText: '' },
      ],
    },
  };
  assert.equal(isEpisodeOcrOnlyPending(ocrPendingEp), true);

  const translatedEp = {
    id: 'ep_6',
    generationMode: 'fast_ocr',
    status: 'translated',
    scriptData: {
      ocrOnly: false,
      source: 'chatgpt_srt_bridge',
      segments: [
        {
          id: 1,
          startSec: 1,
          endSec: 2.5,
          originalChineseText: '你们两派私斗内讧',
          khmerText: 'ពួកអ្នកទាំងពីរបក្សប្រយុទ្ធគ្នាឯង',
          khmerTranslatedText: 'ពួកអ្នកទាំងពីរបក្សប្រយុទ្ធគ្នាឯង',
        },
      ],
    },
  };
  assert.equal(isEpisodeOcrOnlyPending(translatedEp), false);
});

test('getEpisodeTranslateBucket separates unextracted todo, Chinese SRT ocr_ready, broken Khmer todo, and Khmer done', async () => {
  const helperPath = path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js');
  const { getEpisodeTranslateBucket } = await import(pathToFileURL(helperPath).href);

  const unextractedEp = { id: 'ep_24', status: 'uploaded' };
  const ocrReadyEp = {
    id: 'ep_6',
    generationMode: 'ocr_only',
    status: 'ocr_ready',
    scriptData: {
      ocrOnly: true,
      source: 'ocr_only_srt',
      segments: [
        { id: 1, startSec: 1, endSec: 2.5, originalChineseText: '你们两派私斗内讧', khmerText: '', khmerTranslatedText: '' },
      ],
    },
  };
  const brokenKhmerEp = {
    id: 'ep_4',
    generationMode: 'fast_ocr',
    status: 'translated',
    scriptData: {
      ocrOnly: false,
      segments: [
        { id: 1, startSec: 1, endSec: 2.5, originalChineseText: '你好', khmerText: '', khmerTranslatedText: '' },
      ],
    },
  };
  const doneKhmerEp = {
    id: 'ep_1',
    generationMode: 'fast_ocr',
    status: 'translated',
    scriptData: {
      ocrOnly: false,
      segments: [
        { id: 1, startSec: 1, endSec: 2.5, originalChineseText: '你好', khmerText: 'សួស្តី', khmerTranslatedText: 'សួស្តី' },
      ],
    },
  };

  assert.equal(getEpisodeTranslateBucket(unextractedEp), 'todo');
  assert.equal(getEpisodeTranslateBucket(ocrReadyEp), 'ocr_ready');
  assert.equal(getEpisodeTranslateBucket(brokenKhmerEp), 'todo');
  assert.equal(getEpisodeTranslateBucket(doneKhmerEp), 'done');
});

test('10-Step OCR+ASR pipeline drops promo banners (精美动画10分钟后续为有声小说) and watermarks cleanly', () => {
  const { corroborateOcrCuesWithAsr } = require('../services/pipeline/stages/stage5_reconcileTimelineEvidence');
  const { classifyTextEvent, TEXT_CATEGORIES } = require('../utils/textEventClassifier');

  assert.equal(
    classifyTextEvent({ text: '精美动画10分钟后续为有声小说', position: 'title_card', textRegion: 'center_bottom' }),
    TEXT_CATEGORIES.WATERMARK
  );
  assert.equal(
    classifyTextEvent({ text: '你先走，我断后！', position: 'bottom_subtitle', textRegion: 'center_bottom' }),
    TEXT_CATEGORIES.DIALOGUE
  );

  const stage5Out = corroborateOcrCuesWithAsr([
    { id: 1, startSec: 1.0, endSec: 2.5, originalChineseText: '你先走，我断后！' },
    { id: 2, startSec: 83.35, endSec: 85.0, originalChineseText: '精美动画10分钟后续为有声小说', position: 'title_card' },
    { id: 3, startSec: 86.0, endSec: 88.0, originalChineseText: '记得点赞关注下集更精彩' },
  ], []);

  assert.equal(stage5Out.cues.length, 1);
  assert.equal(stage5Out.cues[0].originalChineseText, '你先走，我断后！');

  const finalOcrOnly = buildOcrOnlySegments([
    { startSec: 1.0, endSec: 2.5, originalChineseText: '你先走，我断后！' },
    { startSec: 83.35, endSec: 85.0, originalChineseText: '精美动画10分钟后续为有声小说', position: 'title_card' },
  ], 'male');
  assert.equal(finalOcrOnly.length, 1);
  assert.equal(finalOcrOnly[0].id, 1);
  assert.equal(finalOcrOnly[0].originalChineseText, '你先走，我断后！');
});

test('Python OCR worker cleanly filters tiny upper props, time/end cards, and noise-only frames without dropping clean dialogue', () => {
  const { execFileSync } = require('child_process');
  const { resolvePythonBinary } = require('../services/audioSeparationService');
  const pyBin = resolvePythonBinary();
  const workerDir = path.resolve(__dirname, '../workers');
  const pyCheck = [
    'import sys, numpy as np',
    `sys.path.insert(0, ${JSON.stringify(workerDir)})`,
    'import local_chinese_ocr_worker as w',
    'roi = np.zeros((260, 1000, 3), dtype=np.uint8)',
    // 1. Tiny upper-sliver prop at y=5..22 (y_max=0.085, box_h=0.065) -> dropped
    'tiny_prop = [([[420, 5], [560, 5], [560, 22], [420, 22]], "安全出口", 0.94)]',
    'assert w.filter_dialogue_ocr_results(tiny_prop, 1000, 260) == []',
    // 2. Time-card / End-card / Promo -> dropped and read_ocr_result gives confident 0.76 empty
    'promo = [([[300, 140], [700, 140], [700, 195], [300, 195]], "精美动画10分钟后续为有声小说", 0.97)]',
    'r_promo = w.read_ocr_result(roi, promo)',
    'assert r_promo["hasText"] is False and r_promo["confidence"] == 0.76',
    'end_card = [([[400, 140], [600, 140], [600, 195], [400, 195]], "大结局", 0.96)]',
    'assert w.read_ocr_result(roi, end_card)["confidence"] == 0.76',
    // 3. Blurry <0.40 Hanzi keeps 0.50 so Vision fallback can verify
    'blurry = [([[400, 140], [600, 140], [600, 195], [400, 195]], "快跑吧", 0.32)]',
    'assert w.read_ocr_result(roi, blurry)["confidence"] == 0.50',
    // 4. Clean lower-band side dialogue (4+ Hanzi, y_center=0.60, box_h=0.18, x=0.22..0.44) -> preserved, 1-char overhang -> dropped
    'side_ok = [([[210, 130], [440, 130], [440, 180], [210, 180]], "快跟我走", 0.93)]',
    'assert [x["text"] for x in w.filter_dialogue_ocr_results(side_ok, 1000, 260)] == ["快跟我走"]',
    'side_left = [([[205, 130], [295, 130], [295, 180], [205, 180]], "你先别动", 0.92)]',
    'assert [x["text"] for x in w.filter_dialogue_ocr_results(side_left, 1000, 260)] == ["你先别动"]',
    'left_1char = [([[150, 20], [210, 20], [210, 80], [150, 80]], "兽", 0.98)]',
    'assert w.filter_dialogue_ocr_results(left_1char, 1000, 260) == []',
    'print("OCR_CLEAN_OK")',
  ].join('\n');
  const out = execFileSync(pyBin, ['-c', pyCheck], { encoding: 'utf8' });
  assert.ok(out.includes('OCR_CLEAN_OK'));
});

test('10-Step Full (standard) is default mode in adapter & Batch Studio UI and overrides prior ocr_only cleanly', async () => {
  const fs = require('fs');
  const modPath = path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js');
  const { normalizeDubbingOptions } = await import(pathToFileURL(modPath).href);

  // 1. Fresh episode with empty options defaults to 10-Step Full ('standard'), NOT ocr_only/fast_ocr
  const freshEp = { id: 'ep_1', videoFile: 'ep1.mp4' };
  const normDefault = normalizeDubbingOptions(freshEp, 'translate', {}, { seriesId: 's1' });
  assert.equal(normDefault.generationMode, 'standard');
  assert.equal(normDefault.pipelineMode, 'standard');
  assert.equal(normDefault.ocrOnly, false);
  assert.equal(normDefault.mode, 'dialogue');

  // 2. Selecting 10-Step Full ('standard') overrides a previously ocr_only episode
  const priorOcrEp = { id: 'ep_2', videoFile: 'ep2.mp4', generationMode: 'ocr_only', scriptData: { generationMode: 'ocr_only', ocrOnly: true } };
  const normOverride = normalizeDubbingOptions(priorOcrEp, 'translate', { pipelineMode: 'standard' }, { seriesId: 's1' });
  assert.equal(normOverride.generationMode, 'standard');
  assert.equal(normOverride.ocrOnly, false);
  assert.equal(normOverride.mode, 'dialogue');

  // 3. UI checks: Batch Studio defaults to 'standard' and renders 1-click 10-Step Full switcher
  const modalSrc =
    fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/GeminiRouteModal.jsx'), 'utf8') +
    '\n' +
    fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js'), 'utf8');
  const setupSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/BatchScriptSetupPanel.jsx'), 'utf8');
  assert.equal(modalSrc.includes("useState('ocr_only')"), false, 'Batch Studio must not hardcode ocr_only as default');
  assert.match(modalSrc, /dragondub_pipeline_mode/);
  assert.match(setupSrc, /data-testid="quick-pipeline-standard"/);
  assert.match(setupSrc, /10-Step Full/);

  // 4. review_needed in Run 1-by-1 translates returns STEP_STATUS.REVIEW_NEEDED instead of crashing batch queue
  const runnerSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'), 'utf8');
  const ctxSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx'), 'utf8');
  assert.match(runnerSrc, /if \(curStatus === 'review_needed'\)[\s\S]*STEP_STATUS\.REVIEW_NEEDED/);
  assert.match(ctxSrc, /canContinueOnReviewNeeded[\s\S]*stepResult\?\.reviewNeeded/);
});
