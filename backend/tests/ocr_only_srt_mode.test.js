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
