const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  TRANSLATION_CASCADE_MODELS,
  isFlashLiteModel,
} = require('../services/geminiModelCatalog');
const {
  DIALOGUE_PROMPT_VERSION,
  SKILL_PREFIX,
} = require('../services/dialoguePrompt');
const {
  KHMER_TRANSLATION_POLICY_VERSION,
  KHMER_SEMANTIC_FIDELITY_RULES,
} = require('../utils/translationQuality');
const {
  STAGE6_CASCADE_MODELS,
  buildStage6OrderedModels,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const {
  generateModeSpecificScript,
} = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { GENERATION_MODES } = require('../services/pipeline/pipelineTypes');
const {
  FFMPEG_PATH,
  FFPROBE_PATH,
  DEFAULT_AUTO_STRETCH_MAX_SPEED,
  HARD_MAX_AUTO_STRETCH_SPEED,
  DEFAULT_LEAD_IN_CUSHION_SEC,
  DEFAULT_LEAD_OUT_CUSHION_SEC,
  MIN_ACOUSTIC_CUSHION_SEC,
  TTS_AUDIO_NORMALIZE_FILTER,
  detectSpeechBounds,
  trimTtsSilence,
  autoStretchTtsAudio,
  createSynchronizedNarrationAudio,
} = require('../services/ffmpegService');

function probeAudioStream(filePath) {
  const res = spawnSync(
    FFPROBE_PATH,
    ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate,channels', '-of', 'json', filePath],
    { encoding: 'utf8' }
  );
  assert.equal(res.status, 0, `ffprobe failed on ${filePath}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout || '{}');
  const stream = (parsed.streams || [])[0];
  assert.ok(stream, `Expected an audio stream in ${filePath}`);
  return {
    sampleRate: Number(stream.sample_rate),
    channels: Number(stream.channels),
  };
}

function create24kMonoEdgeLikeMp3(outputPath, { leadSilenceSec = 0.22, toneSec = 2.4, tailSilenceSec = 0.24 } = {}) {
  const filter = [
    `anullsrc=r=24000:cl=mono:d=${leadSilenceSec}[s1]`,
    `sine=frequency=440:sample_rate=24000:duration=${toneSec},volume=0.35[t1]`,
    `anullsrc=r=24000:cl=mono:d=${tailSilenceSec}[s2]`,
    `[s1][t1][s2]concat=n=3:v=0:a=1[out]`,
  ].join(';');
  const res = spawnSync(
    FFMPEG_PATH,
    ['-y', '-filter_complex', filter, '-map', '[out]', '-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '48k', outputPath],
    { encoding: 'utf8' }
  );
  assert.equal(res.status, 0, `ffmpeg fixture generation failed: ${res.stderr}`);
  assert.ok(fs.existsSync(outputPath));
}

test('Stage 6 keeps the full Flash catalog first in standard mode and honors the Fast OCR Lite route', async () => {
  assert.ok(TRANSLATION_CASCADE_MODELS.length >= 5, 'Must have strong full Flash translation models');
  assert.ok(TRANSLATION_CASCADE_MODELS.every((m) => !isFlashLiteModel(m)), 'TRANSLATION_CASCADE_MODELS must contain zero flash-lite models');
  assert.ok(STAGE6_CASCADE_MODELS.every((m) => !isFlashLiteModel(m)), 'STAGE6_CASCADE_MODELS must contain zero flash-lite models');

  const ordered = buildStage6OrderedModels('gemini-3.5-flash-lite', [
    'gemini-flash-lite-latest',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
  ]);
  assert.ok(ordered.length > 0);
  const firstLite = ordered.findIndex(isFlashLiteModel);
  assert.ok(firstLite > 0);
  assert.ok(ordered.slice(firstLite).every(isFlashLiteModel), 'Emergency Lite models must come after all full Flash models');
  assert.ok(STAGE6_CASCADE_MODELS.includes(ordered[0]), `First model must be a strong Stage 6 model, got ${ordered[0]}`);

  const orderedDefault = buildStage6OrderedModels('gemini-3.5-flash-lite', ['gemini-flash-lite-latest']);
  assert.equal(orderedDefault[0], STAGE6_CASCADE_MODELS[0]);

  const attemptedModels = [];
  let capturedPrompt = '';
  const mockAiClient = {
    models: {
      generateContent: async ({ model, contents }) => {
        attemptedModels.push(model);
        capturedPrompt = String(contents[0] || '');
        return {
          text: JSON.stringify({
            summary: 'តេស្ត OCR Auto-Heal និងខ្លីចំអត្ថន័យ',
            detectedGenre: 'modern',
            segments: [
              { index: 1, speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'អត់ទេ ខ្ញុំចង់ថា' },
              { index: 2, speaker: 'តួឯកប្រុស', gender: 'male', khmerText: 'អ្នកឱ្យតម្លៃលុយពេកហើយ។' },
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
      { id: 1, segmentId: 1, startSec: 0.5, endSec: 2.3, duration: 1.8, originalChineseText: '哦不我是望說', speaker: 'តួអង្គ', voiceGender: 'male' },
      { id: 2, segmentId: 2, startSec: 2.5, endSec: 4.5, duration: 2.0, originalChineseText: '你太物质了', speaker: 'តួអង្គ', voiceGender: 'male' },
    ],
    durationSec: 10,
    aiClient: mockAiClient,
    modelName: 'gemini-3.5-flash-lite',
    retryDelayMs: 0,
    batchSize: 20,
  });

  assert.equal(attemptedModels.length, 1);
  assert.equal(attemptedModels[0], 'gemini-3.5-flash-lite');
  assert.equal(result.scriptSegments[0].khmerTranslatedText, 'អត់ទេ ខ្ញុំចង់ថា');
  assert.equal(result.scriptSegments[1].khmerTranslatedText, 'អ្នកឱ្យតម្លៃលុយពេកហើយ។');

  // Verify shared dialoguePrompt includes prefix, v18 version, source cues, and semantic fidelity rules
  assert.equal(KHMER_TRANSLATION_POLICY_VERSION, 'v16_no_auto_grandparent_pronouns');
  assert.equal(DIALOGUE_PROMPT_VERSION, 'v18_shared_feeling_context');
  assert.match(KHMER_SEMANTIC_FIDELITY_RULES, /OCR TYPO AUTO-CORRECTION/i);
  assert.ok(capturedPrompt.startsWith(SKILL_PREFIX));
  assert.ok(capturedPrompt.includes(DIALOGUE_PROMPT_VERSION));
  assert.match(capturedPrompt, /NEVER drop pronouns, negation, key nouns, emotion, quantity or units/);
  assert.match(capturedPrompt, /哦不我是望說/);
  assert.match(capturedPrompt, /你太物质了/);
  assert.match(capturedPrompt, /maxKhmerChars/);
});

test('TTS Distortion Fix: trimTtsSilence, autoStretchTtsAudio (<=1.20x hard cap), and Master Mix output clean 44100Hz Stereo with >=35ms acoustic cushion', async () => {
  assert.equal(DEFAULT_AUTO_STRETCH_MAX_SPEED, 1.18);
  assert.equal(HARD_MAX_AUTO_STRETCH_SPEED, 1.20);
  assert.ok(DEFAULT_LEAD_IN_CUSHION_SEC >= 0.035 && DEFAULT_LEAD_IN_CUSHION_SEC <= 0.055);
  assert.ok(DEFAULT_LEAD_OUT_CUSHION_SEC >= 0.035);
  assert.equal(MIN_ACOUSTIC_CUSHION_SEC, 0.035);
  assert.equal(TTS_AUDIO_NORMALIZE_FILTER, 'aresample=44100:async=1,aformat=sample_rates=44100:channel_layouts=stereo');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts_clarity_test_'));
  try {
    const raw24kPath = path.join(tmpDir, 'edge_24k_mono.mp3');
    create24kMonoEdgeLikeMp3(raw24kPath, { leadSilenceSec: 0.22, toneSec: 2.4, tailSilenceSec: 0.24 });

    const rawInfo = probeAudioStream(raw24kPath);
    assert.equal(rawInfo.sampleRate, 24000);
    assert.equal(rawInfo.channels, 1);

    // 1. trimTtsSilence (in-place): trims dead silence while keeping >=35ms acoustic cushion AND resamples to 44100Hz Stereo
    const trimmedPath = path.join(tmpDir, 'trimmed_44k_stereo.mp3');
    fs.copyFileSync(raw24kPath, trimmedPath);
    const trimRes = await trimTtsSilence(trimmedPath, {
      // Even if a caller passes an aggressive 10ms cushion, hard floor must enforce >=35ms
      leadInCushionSec: 0.010,
      leadOutCushionSec: 0.010,
    });
    assert.equal(trimRes.trimmed, true);
    const trimmedInfo = probeAudioStream(trimmedPath);
    assert.equal(trimmedInfo.sampleRate, 44100, 'trimTtsSilence must resample 24kHz TTS to 44100Hz');
    assert.equal(trimmedInfo.channels, 2, 'trimTtsSilence must normalize mono TTS to Stereo');

    const bounds = await detectSpeechBounds(trimmedPath, '-45dB', 0.015);
    assert.ok(
      bounds.leadingSilence >= 0.030 && bounds.leadingSilence < 0.110,
      `Expected preserved >=35ms acoustic cushion (with MP3 frame tolerance), got ${bounds.leadingSilence}s`
    );

    // 2. autoStretchTtsAudio: even when slot is 2x shorter and caller requests maxSpeed=1.50, hard cap MUST stop at <=1.20x + output 44100Hz Stereo
    const stretchedPath = path.join(tmpDir, 'stretched_capped.mp3');
    fs.copyFileSync(raw24kPath, stretchedPath);
    const stretchRes = await autoStretchTtsAudio({
      inputAudioPath: stretchedPath,
      targetDuration: 1.2,
      maxSpeed: 1.50,
    });
    assert.ok(
      stretchRes.appliedSpeed > 1.0 && stretchRes.appliedSpeed <= HARD_MAX_AUTO_STRETCH_SPEED,
      `autoStretchTtsAudio MUST stretch and hard-cap at ${HARD_MAX_AUTO_STRETCH_SPEED}x even if caller passes 1.50, got ${stretchRes.appliedSpeed}x`
    );
    assert.ok(
      stretchRes.leadInSec >= MIN_ACOUSTIC_CUSHION_SEC,
      `autoStretchTtsAudio must preserve >=${MIN_ACOUSTIC_CUSHION_SEC}s lead-in cushion, got ${stretchRes.leadInSec}s`
    );
    const stretchedInfo = probeAudioStream(stretchedPath);
    assert.equal(stretchedInfo.sampleRate, 44100, 'autoStretchTtsAudio must resample to 44100Hz');
    assert.equal(stretchedInfo.channels, 2, 'autoStretchTtsAudio must normalize to Stereo');

    // 3. createSynchronizedNarrationAudio: mixing 24kHz mono inputs produces clean 44100Hz Stereo master track
    const seg2Path = path.join(tmpDir, 'edge_24k_mono_2.mp3');
    create24kMonoEdgeLikeMp3(seg2Path, { leadSilenceSec: 0.05, toneSec: 1.2, tailSilenceSec: 0.05 });
    const masterPath = path.join(tmpDir, 'master_narration.mp3');
    await createSynchronizedNarrationAudio(
      [
        { id: 1, startSec: 0.2, endSec: 2.8, audioPath: raw24kPath, volume: 1.0 },
        { id: 2, startSec: 3.2, endSec: 4.5, audioPath: seg2Path, volume: 1.0 },
      ],
      masterPath,
      5.0
    );
    const masterInfo = probeAudioStream(masterPath);
    assert.equal(masterInfo.sampleRate, 44100, 'Master narration must output 44100Hz');
    assert.equal(masterInfo.channels, 2, 'Master narration must output Stereo');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontend audioSyncUtils & Pipeline Guardrails: >=35ms cushion floor, no double speed-up, no 1.50x auto-stretch override', async () => {
  const {
    ACOUSTIC_SAFETY_CUSHION_SEC,
    MIN_ACOUSTIC_SAFETY_CUSHION_SEC,
    findLeadingSilenceFromChannels,
    findTrailingSilenceFromChannels,
  } = await import('../../frontend/src/utils/audioSyncUtils.js');

  assert.ok(ACOUSTIC_SAFETY_CUSHION_SEC >= 0.035 && ACOUSTIC_SAFETY_CUSHION_SEC <= 0.050);
  assert.equal(MIN_ACOUSTIC_SAFETY_CUSHION_SEC, 0.035);

  const sampleRate = 24000;
  const buf = new Float32Array(sampleRate);
  for (let i = Math.round(0.200 * sampleRate); i < Math.round(0.800 * sampleRate); i++) {
    buf[i] = 0.4;
  }

  // Even when a caller tries to pass cushionSec: 0.010, the 35ms floor protects aspirated consonants
  const leadSkip = findLeadingSilenceFromChannels([buf], sampleRate, { cushionSec: 0.010 });
  assert.equal(leadSkip, 0.165, '0.200s onset - 0.035s minimum floor must equal 0.165s');

  const trailingTrim = findTrailingSilenceFromChannels([buf], sampleRate, { cushionSec: 0.010 });
  assert.ok(trailingTrim >= 0.160 && trailingTrim <= 0.170, `0.200s tail - 0.035s minimum floor should trim ~0.165s, got ${trailingTrim}s`);

  // Static audit against regressions across ttsService, stage9, audioRoutes, ffmpegService
  const ttsCode = fs.readFileSync(path.resolve(__dirname, '../services/ttsService.js'), 'utf8');
  const stage9Code = fs.readFileSync(path.resolve(__dirname, '../services/pipeline/stages/stage9_generateSegmentTTS.js'), 'utf8');
  const routesCode = fs.readFileSync(path.resolve(__dirname, '../routes/audio/audioSpeedAndAutoFitRoutes.js'), 'utf8');
  const ffmpegCode = fs.readFileSync(path.resolve(__dirname, '../services/ffmpegService.js'), 'utf8');

  assert.ok(!ttsCode.includes('Math.max(1.50'), 'ttsService.js must never force auto-stretch speed UP to 1.50x');
  assert.ok(!stage9Code.includes('maxSpeed: 1.50'), 'stage9 must not use 1.50x auto-stretch');
  assert.ok(!stage9Code.includes('maxSpeed: 1.35'), 'stage9 must not use 1.35x auto-stretch');
  assert.match(routesCode, /cappedMaxSpeed\s*=\s*Math\.min\(MAX_NATURAL_SPEED/);
  const { computeSlotLockedFit, AUTOFIT_MAX_SPEED } = require('../utils/autoFitWindow');
  const { resolveSegmentBaseAudioDuration } = require('../utils/autoFitSegmentHelpers');
  assert.equal(AUTOFIT_MAX_SPEED, 1.25);
  const baseDur = resolveSegmentBaseAudioDuration({ audioDurationSec: 2, appliedSpeed: 1.2 });
  assert.equal(baseDur, 2.4);
  const fit = computeSlotLockedFit({ slotStart: 0, slotEnd: 1, baseDur, maxSpeed: 2 });
  assert.equal(fit.speed, 1.25);
  assert.equal(fit.tooLong, true);
  assert.match(ffmpegCode, /TTS_AUDIO_NORMALIZE_FILTER/);
});
