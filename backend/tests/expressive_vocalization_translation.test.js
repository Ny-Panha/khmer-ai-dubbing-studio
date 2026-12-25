const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const backendTq = require('../utils/translationQuality');
const { filterValidChineseAsrSegments } = require('../services/pipeline/stages/stage4_analyzeDialogueAudio');
const { reconcileTimelineEvidence } = require('../services/pipeline/stages/stage5_reconcileTimelineEvidence');
const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { isPlaceholderTranslationText } = require('../services/pipeline/stages/stage6PromptAndConsistency');
const {
  KHMER_DUBBING_BASE_SYSTEM_PROMPT,
  systemPrompt,
  retranslateSingleDialogue,
  retranslateBatchDialogues,
} = require('../services/geminiService');
const { autoShortenOverflowingSegments } = require('../services/pipeline/stages/stage9_generateSegmentTTS');
const { cleanTextForTts, isPlaceholderOrEmptyTtsText } = require('../services/ttsService');

test('translationQuality (backend + frontend ESM): expressive vocalization helpers and keep-original exemption', async () => {
  const frontendTqUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js')
  ).href;
  const frontendTq = await import(frontendTqUrl);

  assert.match(backendTq.EXPRESSIVE_KHMER_DUBBING_RULES, /cue containing ONLY sounds/);
  assert.match(frontendTq.EXPRESSIVE_KHMER_DUBBING_RULES, /cue containing ONLY sounds/);
  assert.match(backendTq.EXPRESSIVE_KHMER_DUBBING_RULES, /សើច/);
  assert.match(backendTq.EXPRESSIVE_KHMER_DUBBING_RULES, /skip TTS/);
  assert.match(backendTq.EXPRESSIVE_KHMER_DUBBING_RULES, /sourceCueId/);

  const expressiveSamples = ['哈哈哈', '呵呵', '啊啊啊', '啊呃啊', '咳咳咳', '嗯嗯嗯', '哼', '唉', 'hahaha', 'hehehe', 'hmm...', 'uh... ah!'];
  for (const sample of expressiveSamples) {
    assert.equal(backendTq.isExpressiveVocalizationSource(sample), true, `Expected expressive vocalization: ${sample}`);
    assert.equal(frontendTq.isExpressiveVocalizationSource(sample), true, `Frontend parity for: ${sample}`);
  }

  const hallucinationSamples = ['The.', 'Thank you for watching'];
  for (const sample of hallucinationSamples) {
    assert.equal(backendTq.isExpressiveVocalizationSource(sample), false, `Expected non-vocalization: ${sample}`);
    assert.equal(frontendTq.isExpressiveVocalizationSource(sample), false);
  }

  // Latin vocalizations from SenseVoice/ASR must NOT be auto-dropped as hallucinations
  assert.equal(
    backendTq.isNonChineseAsrHallucination({
      evidenceSource: 'audio_asr',
      spokenAudioText: 'hahaha',
      originalChineseText: 'hahaha',
      ocrSubtitleText: '',
    }),
    false
  );
  assert.equal(
    frontendTq.isNonChineseAsrHallucination({
      evidenceSource: 'sense_voice_local',
      spokenAudioText: 'hehehe',
      originalChineseText: 'hehehe',
      ocrSubtitleText: '',
    }),
    false
  );
  assert.equal(
    backendTq.isNonChineseAsrHallucination({
      evidenceSource: 'audio_asr',
      spokenAudioText: 'The.',
      originalChineseText: 'The.',
      ocrSubtitleText: '',
    }),
    true
  );
  for (const answer of ['Yeah.', 'Okay', 'Yes', 'No']) {
    assert.equal(backendTq.isNonChineseAsrHallucination({
      evidenceSource: 'audio_asr',
      spokenAudioText: answer,
      originalChineseText: answer,
      ocrSubtitleText: '',
    }), false, `${answer} is short dialogue, not an ASR hallucination`);
  }

  // Repeated expressive laughter across slightly varied source strings must NOT be flagged as broken junk
  const laughSegs = [
    { id: 1, chineseText: '哈哈哈', khmerText: 'ហាហាហាហា!' },
    { id: 2, chineseText: '哈哈', khmerText: 'ហាហាហាហា!' },
    { id: 3, chineseText: '哈哈哈!', khmerText: 'ហាហាហាហា!' },
    { id: 4, chineseText: 'hahaha', khmerText: 'ហាហាហាហា!' },
    { id: 5, chineseText: '哈哈！', khmerText: 'ហាហាហាហា!' },
  ];
  assert.equal(backendTq.findRepeatedJunkKhmerSet(laughSegs).has('ហាហាហាហា!'), false);
  assert.equal(frontendTq.findRepeatedJunkKhmerSet(laughSegs).has('ហាហាហាហា!'), false);

  // Original vocal cues are exempt from broken-text checks because they do not need Khmer text or TTS.
  assert.equal(backendTq.isSegmentTextBroken({ chineseText: '哈哈哈', khmerText: '', skipTts: true, keepOriginal: true }), false);
  assert.equal(frontendTq.isSegmentTextBroken({ chineseText: '啊啊啊', khmerText: '', skipTts: true, keepOriginal: true }), false);
  assert.equal(backendTq.isSegmentTextBroken({ chineseText: '咳咳咳', khmerText: '', skipTts: true, keepOriginal: true }), false);
  assert.equal(backendTq.isSegmentTextBroken({ chineseText: '他在笑', khmerText: 'គាត់កំពុងសើច។' }), false);
  assert.equal(backendTq.isSegmentTextBroken({ chineseText: '哈哈哈', khmerText: 'ហាហាហាហា!' }), false);
});

test('Stage 4 ASR filter and Stage 5 reconciliation preserve short vocalizations and interjections 1:1', async () => {
  const stage4 = filterValidChineseAsrSegments([
    { startSec: 0.5, endSec: 1.2, text: 'The.', chineseText: 'The.' },
    { startSec: 1.5, endSec: 2.3, text: 'hahaha', spokenAudioText: 'hahaha' },
    { startSec: 2.6, endSec: 3.1, text: '哼', spokenChineseText: '哼' },
    { startSec: 3.5, endSec: 4.0, text: 'Yeah.' },
  ]);
  assert.deepEqual(
    stage4.map((s) => s.text),
    ['hahaha', '哼', 'Yeah.']
  );

  const { reconciledSegments } = await reconcileTimelineEvidence({
    visualSegments: [
      {
        startSec: 0.5,
        endSec: 1.3,
        originalChineseText: '哼',
        sourceCueId: 'cue_v_1',
        speaker: 'តួប្រុស',
        detectedGender: 'male',
      },
      {
        startSec: 1.6,
        endSec: 2.8,
        originalChineseText: '哈哈哈',
        sourceCueId: 'cue_v_2',
        speaker: 'តួស្រី',
        detectedGender: 'female',
      },
    ],
    audioSegments: [
      {
        startSec: 3.2,
        endSec: 4.1,
        spokenChineseText: '唉',
        sourceCueId: 'cue_a_1',
        speaker: 'តួប្រុស',
        detectedGender: 'male',
      },
      {
        startSec: 4.5,
        endSec: 5.8,
        spokenChineseText: '咳咳咳',
        sourceCueId: 'cue_a_2',
        speaker: 'តួស្រី',
        detectedGender: 'female',
      },
    ],
    durationSec: 7.0,
    mode: 'dialogue',
    requireDualEvidence: false,
  });

  const texts = reconciledSegments.map((s) => s.originalChineseText);
  assert.ok(texts.includes('哼'), 'Visual 1-char interjection 哼 must be preserved');
  assert.ok(texts.includes('哈哈哈'), 'Visual laughter 哈哈哈 must be preserved');
  assert.ok(texts.includes('唉'), 'Audio 1-char sigh 唉 must be preserved');
  assert.ok(texts.includes('咳咳咳'), 'Audio cough 咳咳咳 must be preserved');
});

test('Stage 6 keeps vocal-only cues original without calling translation AI', async () => {
  assert.equal(isPlaceholderTranslationText('សើច', '哈哈哈'), true);
  assert.equal(isPlaceholderTranslationText('ក្អក', '咳咳咳'), true);
  assert.equal(isPlaceholderTranslationText('ហាហាហាហា!', '哈哈哈'), false);
  assert.equal(isPlaceholderTranslationText('ហ៊ឹស!', '哼'), false);

  let aiCalls = 0;
  const mockAiClient = {
    models: {
      generateContent: async () => {
        aiCalls += 1;
        throw new Error('Vocal-only cues must not be sent to translation AI');
      },
    },
  };

  const result = await generateModeSpecificScript({
    mode: 'dialogue',
    durationSec: 6.0,
    aiClient: mockAiClient,
    seriesId: 'test_expressive_cache_bypass',
    reconciledSegments: [
      { id: 1, index: 1, segmentId: 1, sourceCueId: 'cue_1', startSec: 0.5, endSec: 1.2, originalChineseText: '哼', speaker: 'តួឯកប្រុស', gender: 'male', voice: 'km-KH-PisethNeural' },
      { id: 2, index: 2, segmentId: 2, sourceCueId: 'cue_2', startSec: 1.4, endSec: 2.6, originalChineseText: '哈哈哈', speaker: 'តួឯកស្រី', gender: 'female', voice: 'km-KH-SreymomNeural' },
      { id: 3, index: 3, sourceCueId: 'cue_3', startSec: 3.0, endSec: 4.5, originalChineseText: '咳咳咳', speaker: 'តួឯកប្រុស', gender: 'male', voice: 'km-KH-PisethNeural' },
    ],
  });

  assert.equal(aiCalls, 0);
  const segs = result.scriptSegments;
  assert.equal(segs.length, 3);
  for (const seg of segs) {
    assert.equal(seg.khmerText, '');
    assert.equal(seg.skipTts, true);
    assert.equal(seg.keepOriginal, true);
  }
});

test('Stage 6 translates short answer words instead of treating them as vocalizations', async () => {
  let aiCalls = 0;
  const result = await generateModeSpecificScript({
    mode: 'dialogue',
    durationSec: 2,
    aiClient: {
      models: {
        generateContent: async () => {
          aiCalls += 1;
          return {
            text: JSON.stringify({
              segments: [{ index: 1, khmerText: 'មែនហើយ។' }],
            }),
          };
        },
      },
    },
    seriesId: 'test_short_answer_translation',
    reconciledSegments: [{
      id: 1,
      index: 1,
      sourceCueId: 'cue_yeah',
      startSec: 0.2,
      endSec: 1.1,
      originalChineseText: 'Yeah.',
      skipTts: true,
      keepOriginal: true,
      ttsStatus: 'skipped_non_speech',
      translationStatus: 'skipped_non_speech',
    }],
  });

  assert.ok(aiCalls > 0, 'Short real dialogue must be sent to translation AI');
  assert.equal(result.scriptSegments.length, 1);
  assert.equal(result.scriptSegments[0].skipTts, false);
  assert.equal(result.scriptSegments[0].keepOriginal, false);
  assert.equal(result.scriptSegments[0].khmerText, 'មែនហើយ។');
});

test('geminiService single, batch normal & compact dubbing prompts include expressive rules and keep 1:1 cue mapping & voices', async () => {
  assert.match(KHMER_DUBBING_BASE_SYSTEM_PROMPT, /EXPRESSIVE SOUNDS/);
  assert.match(systemPrompt, /EXPRESSIVE SOUNDS/);

  const seenConfigs = [];
  const mockAiClient = {
    models: {
      generateContent: async ({ contents, config }) => {
        const prompt = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
        const sysInst = config?.systemInstruction || '';
        seenConfigs.push({ prompt, systemInstruction: sysInst });
        if ((prompt + '\n' + sysInst).includes('Return exactly 3 requested styles') || (prompt + '\n' + sysInst).includes('"options":[')) {
          return {
            text: JSON.stringify({
              chinese: '我等你',
              options: [
                { style: 'classical', label: '🎭 សម្ដីកុនបុរាណ', text: 'ខ្ញុំនឹងចាំបង។' },
                { style: 'compact', label: '📝 ខ្លីចំអត្ថន័យ', text: 'ខ្ញុំចាំបង។' },
                { style: 'dramatic', label: '⚡ អារម្មណ៍តួអង្គ', text: 'ខ្ញុំនៅចាំបងជានិច្ច!' },
              ],
              note: 'ចាំបង',
            }),
          };
        }
        return {
          text: JSON.stringify([
            { id: 10, sourceCueId: 'cue_10', khmerText: 'ខ្ញុំចាំបង។' },
            { id: 11, sourceCueId: 'cue_11', khmerText: 'ខ្ញុំដឹងហើយ។' },
          ]),
        };
      },
    },
  };

  const soundOnlyRes = await retranslateSingleDialogue('啊呃啊', null, { aiClient: mockAiClient });
  assert.equal(soundOnlyRes.options[1].text, '');
  assert.equal(soundOnlyRes.keepOriginal, true);

  const singleRes = await retranslateSingleDialogue('我等你', null, { aiClient: mockAiClient });
  assert.equal(singleRes.options[1].text, 'ខ្ញុំចាំបង។');
  assert.match(seenConfigs[0].prompt, /STUTTER & EMOTION RULES:/);
  assert.match(seenConfigs[0].prompt, /Pure interjections alone/);

  const soundOnlyBatch = await retranslateBatchDialogues([
    { id: 8, originalChineseText: '呵呵', khmerText: 'ហេហេ' },
    { id: 9, originalChineseText: '唉', khmerText: 'ហ៊ឺ' },
  ], null, { aiClient: mockAiClient, style: 'compact' });
  assert.ok(soundOnlyBatch.every((seg) => seg.khmerText === '' && seg.keepOriginal === true));
  assert.equal(seenConfigs.length, 1, 'Sound-only cues must not reach AI in batch translation');

  const inputSegs = [
    { id: 10, sourceCueId: 'cue_10', startSec: 0.5, endSec: 1.5, chineseText: '我等你', khmerText: 'ចាំខ្ញុំផង', speaker: 'តួស្រី', voice: 'km-KH-SreymomNeural' },
    { id: 11, sourceCueId: 'cue_11', startSec: 2.0, endSec: 2.8, chineseText: '我知道了', khmerText: 'ខ្ញុំដឹងហើយ', speaker: 'តួប្រុស', voice: 'km-KH-PisethNeural' },
  ];

  const compactOut = await retranslateBatchDialogues(inputSegs, null, {
    aiClient: mockAiClient,
    style: 'compact',
  });
  assert.equal(compactOut.length, 2);
  assert.equal(compactOut[0].sourceCueId, 'cue_10');
  assert.equal(compactOut[0].khmer, 'ខ្ញុំចាំបង។');
  assert.equal(compactOut[0].voice, 'km-KH-SreymomNeural');
  assert.equal(compactOut[1].sourceCueId, 'cue_11');
  assert.equal(compactOut[1].khmer, 'ខ្ញុំដឹងហើយ។');
  assert.equal(compactOut[1].voice, 'km-KH-PisethNeural');
  assert.match(seenConfigs[1].prompt, /STUTTER & EMOTION RULES:/);
  assert.match(seenConfigs[1].prompt, /Pure interjections alone/);

  await retranslateBatchDialogues(inputSegs, null, {
    aiClient: mockAiClient,
    style: 'natural',
  });
  assert.match(seenConfigs[2].prompt, /STUTTER & EMOTION RULES:/);
});

test('Stage 9 does not shorten vocal-only cues and still repairs overflowing dialogue', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_expressive_s9_'));
  let seenPrompt = '';
  const mockAi = {
    models: {
      generateContent: async ({ contents }) => {
        seenPrompt = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
        return {
          text: JSON.stringify({
            segments: [
              { index: 2, segmentId: 102, khmerText: 'អា៎! អា៎! អា៎!' },
            ],
          }),
        };
      },
    },
  };

  try {
    const out = await autoShortenOverflowingSegments({
      audioDir: tmpDir,
      aiClient: mockAi,
      segments: [
        // < 10 chars short vocalization must never be sent/shortened
        { id: 101, startSec: 0, endSec: 0.4, chineseText: '哼', khmer: 'ហ៊ឹស!', audioDurationSec: 0.6 },
        // Mixed dialogue remains eligible for normal overflow repair.
        { id: 102, startSec: 1, endSec: 1.8, slotDuration: 0.8, chineseText: '啊，你等我', khmer: 'អា៎! អា៎! អា៎! អា៎!', audioDurationSec: 2.3 },
      ],
      generateSingleFn: async (draftSeg, dir) => {
        const outFile = path.join(dir, `seg_${draftSeg.id}.mp3`);
        fs.writeFileSync(outFile, Buffer.from('FAKE_MP3'));
        return {
          audioPath: outFile,
          finalAudioDuration: 0.75,
          audioDurationSec: 0.75,
        };
      },
    });
    assert.match(seenPrompt, /EXPRESSIVE SOUNDS PROTECTION/);
    assert.match(seenPrompt, /pure laughter imitations/);
    assert.equal(out.segments[0].khmer, 'ហ៊ឹស!');
    assert.equal(out.segments[1].khmer, 'អា៎! អា៎! អា៎!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.equal(isPlaceholderOrEmptyTtsText('សូមចាំខ្ញុំផង។'), false);
  assert.ok(cleanTextForTts('សូមចាំខ្ញុំផង។').trim().length > 0);
});
