const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');

const { scanEpisodeGender } = require('../services/episodeGenderRescan');
const {
  splitCuesIntoAudioChunks,
  applySpeakerConsistencyVoting,
} = require('../services/episodeGenderGemini');

test('1. splitCuesIntoAudioChunks splits long movies by cue count and time span cleanly', () => {
  const cues = Array.from({ length: 250 }, (_, i) => ({
    id: i + 1,
    startSec: i * 10,
    endSec: i * 10 + 4,
    transcript: `ឃ្លាទី ${i + 1}`,
  }));

  const chunks = splitCuesIntoAudioChunks(cues, { maxCuesPerChunk: 120, maxChunkSpanSec: 600 });
  assert.ok(chunks.length >= 4, `Expected >= 4 chunks for 2500s span, got ${chunks.length}`);
  assert.equal(chunks.reduce((sum, c) => sum + c.length, 0), 250);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 120);
    assert.ok(chunk[chunk.length - 1].endSec - chunk[0].startSec <= 610);
  }
});

test('2. applySpeakerConsistencyVoting unifies low-confidence outlier cue to dominant speaker gender', () => {
  const results = new Map([
    ['1', { speaker: 'Male_1', gender: 'male', confidence: 0.94 }],
    ['2', { speaker: 'Male_1', gender: 'male', confidence: 0.91 }],
    ['3', { speaker: 'Male_1', gender: 'female', confidence: 0.62 }], // shouting male outlier
    ['4', { speaker: 'Female_1', gender: 'female', confidence: 0.93 }],
    ['5', { speaker: 'Female_1', gender: 'unknown', confidence: 0.30 }],
  ]);

  applySpeakerConsistencyVoting(results);
  assert.equal(results.get('3').gender, 'male');
  assert.ok(results.get('3').confidence >= 0.78);
  assert.equal(results.get('5').gender, 'female');
  assert.ok(results.get('5').confidence >= 0.78);
});

test('3. scanEpisodeGender with preferGeminiAudio classifies SRT cues audio-first, fills generic speaker, preserves Khmer text & named speakers', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gender-gemini-first-'));
  const wavPath = path.join(tempDir, 'vocals.wav');
  const fixture = spawnSync(ffmpegInstaller.path, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=205:sample_rate=16000:duration=3',
    '-c:a', 'pcm_s16le', wavPath,
  ], { encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);

  try {
    const requests = [];
    const geminiClient = {
      models: {
        generateContent: async (req) => {
          requests.push(req);
          return {
            text: JSON.stringify({
              cues: [
                // Young shouting male at 205Hz (raw F0 would wrongly classify as female!)
                { id: '1', speaker: 'Male_1', gender: 'male', confidence: 0.95 },
                { id: '2', speaker: 'Female_1', gender: 'female', confidence: 0.93 },
                { id: '3', speaker: 'Male_1', gender: 'unknown', confidence: 0.40 },
              ],
            }),
          };
        },
      },
    };

    const segments = [
      { id: 1, startSec: 0.1, endSec: 0.9, khmerText: 'ឯងហ៊ានមករករឿងអញផង!', speaker: 'តួអង្គ', voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/1.mp3' },
      { id: 2, startSec: 1.0, endSec: 1.9, khmerText: 'បងកុំខឹងអី!', speaker: 'លី លីន', voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/2.mp3' },
      { id: 3, startSec: 2.0, endSec: 2.8, khmerText: 'ចាំមើលអញ!', speaker: '', voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/3.mp3' },
    ];

    const res = await scanEpisodeGender(wavPath, segments, {
      vocalsPath: wavPath,
      geminiClient,
      model: 'gemini-2.5-flash',
      preferGeminiAudio: true,
    });

    assert.equal(requests.length, 1);
    assert.equal(res.modeUsed, 'gemini_audio_first');
    assert.equal(res.maleCueCount, 2);
    assert.equal(res.femaleCueCount, 1);
    assert.equal(res.unclassifiedCueCount, 0);
    assert.equal(res.changedVoiceCount, 2);

    // Cue 1: generic speaker updated to Male_1, voice corrected to Piseth, Khmer text untouched
    assert.equal(res.segments[0].speaker, 'Male_1');
    assert.equal(res.segments[0].voiceId, 'km-KH-PisethNeural');
    assert.equal(res.segments[0].khmerText, 'ឯងហ៊ានមករករឿងអញផង!');
    assert.equal(res.segments[0].ttsStatus, 'outdated');

    // Cue 2: custom named speaker preserved, unchanged TTS stays ready
    assert.equal(res.segments[1].speaker, 'លី លីន');
    assert.equal(res.segments[1].voiceId, 'km-KH-SreymomNeural');
    assert.equal(res.segments[1].ttsStatus, 'ready');

    // Cue 3: unknown cue unified to Male_1 -> male via speaker consistency voting
    assert.equal(res.segments[2].speaker, 'Male_1');
    assert.equal(res.segments[2].voiceId, 'km-KH-PisethNeural');
    assert.equal(res.segments[2].khmerText, 'ចាំមើលអញ!');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('4. scanEpisodeGender with preferGeminiAudio falls back cleanly to acoustic pitch on Gemini failure', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gender-gemini-fallback-'));
  const wavPath = path.join(tempDir, 'vocals.wav');
  const fixture = spawnSync(ffmpegInstaller.path, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=110:sample_rate=16000:duration=2',
    '-c:a', 'pcm_s16le', wavPath,
  ], { encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);

  try {
    const failingGemini = {
      models: {
        generateContent: async () => {
          throw new Error('503 Gemini temporarily unavailable');
        },
      },
    };
    const segments = [
      { id: 1, startSec: 0.1, endSec: 1.5, khmerText: 'តោះទៅ!', speaker: '', voiceId: 'km-KH-SreymomNeural' },
    ];
    const res = await scanEpisodeGender(wavPath, segments, {
      vocalsPath: wavPath,
      geminiClient: failingGemini,
      model: 'gemini-2.5-flash',
      preferGeminiAudio: true,
    });
    assert.equal(res.maleCueCount, 1);
    assert.equal(res.segments[0].voiceId, 'km-KH-PisethNeural');
    assert.match(res.geminiFallbackError, /503 Gemini/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('5. hydrateRescannedSegmentsFromVoiceBank attaches cached opposite-gender MP3 in 0ms without leaving clip outdated', async () => {
  const { saveCachedPhrase } = require('../services/ttsPhraseCache');
  const { hydrateRescannedSegmentsFromVoiceBank } = require('../services/episodeGenderVoiceBankHydrator');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gender-voicebank-hydrate-'));
  const bankDir = path.join(tempDir, 'bank');
  const uploadsRoot = path.join(tempDir, 'uploads');
  const audioDir = path.join(uploadsRoot, 'projects', 'demo', 'episodes', 'ep_1', 'audio');
  const dummyMp3 = path.join(tempDir, 'source_sreymom.mp3');
  fs.writeFileSync(dummyMp3, Buffer.alloc(2048, 0x41));

  try {
    await saveCachedPhrase({
      sourcePath: dummyMp3,
      text: 'សួស្តីបងប្រុស',
      voiceId: 'km-KH-SreymomNeural',
      rate: '+0%',
      pitch: '+0Hz',
      baseDurationSec: 1.42,
      bankDir,
    });

    const segments = [
      {
        id: 1,
        startSec: 1.0,
        endSec: 2.5,
        khmerText: 'សួស្តីបងប្រុស',
        voiceId: 'km-KH-SreymomNeural',
        ttsStatus: 'outdated',
        audioOutdated: true,
        audioUrl: null,
      },
      {
        id: 2,
        startSec: 3.0,
        endSec: 4.5,
        khmerText: 'ឃ្លាថ្មីអត់ទាន់មានក្នុងធនាគារ',
        voiceId: 'km-KH-SreymomNeural',
        ttsStatus: 'outdated',
        audioOutdated: true,
        audioUrl: null,
      },
    ];

    const result = await hydrateRescannedSegmentsFromVoiceBank(segments, {
      audioDir,
      uploadsRoot,
      episodeId: 'ep_1',
      bankDir,
    });

    assert.equal(result.hydratedFromVoiceBankCount, 1);
    assert.equal(result.remainingOutdatedCount, 1);
    assert.equal(result.segments[0].ttsStatus, 'ready');
    assert.equal(result.segments[0].audioOutdated, false);
    assert.equal(result.segments[0].audioGenerated, true);
    assert.equal(result.segments[0].actualVoiceId, 'km-KH-SreymomNeural');
    assert.equal(result.segments[0].audioDurationSec, 1.42);
    assert.ok(result.segments[0].audioUrl.startsWith('/uploads/projects/demo/episodes/ep_1/audio/'));
    assert.ok(fs.existsSync(result.segments[0].audioPath));
    // Uncached segment stays outdated so Stage 2 generates only what's missing
    assert.equal(result.segments[1].ttsStatus, 'outdated');
    assert.equal(result.segments[1].audioOutdated, true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('6. scanEpisodeGender preserves manual user voice edits by default and skips Gemini when all cues are manual', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gender-preserve-manual-'));
  const wavPath = path.join(tempDir, 'vocals.wav');
  const fixture = spawnSync(ffmpegInstaller.path, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=210:sample_rate=16000:duration=2',
    '-c:a', 'pcm_s16le', wavPath,
  ], { encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);

  try {
    let geminiCalls = 0;
    const geminiClient = {
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          return { text: JSON.stringify({ cues: [{ id: '1', speaker: 'Female_1', gender: 'female', confidence: 0.99 }] }) };
        },
      },
    };
    const segments = [
      {
        id: 1,
        startSec: 0.1,
        endSec: 1.5,
        khmerText: 'ឃ្លាអ្នកប្រើដូរដៃ',
        voiceId: 'km-KH-PisethNeural',
        voiceOverride: 'km-KH-PisethNeural',
        voiceAssignmentSource: 'manual',
        userOverridden: true,
        ttsStatus: 'ready',
        audioUrl: '/uploads/manual.mp3',
      },
    ];
    const res = await scanEpisodeGender(wavPath, segments, {
      vocalsPath: wavPath,
      geminiClient,
      model: 'gemini-2.5-flash',
      preferGeminiAudio: true,
    });
    assert.equal(geminiCalls, 0, 'Must not call Gemini when all cues are manually overridden');
    assert.equal(res.preservedManualCount, 1);
    assert.equal(res.changedVoiceCount, 0);
    assert.equal(res.segments[0].voiceId, 'km-KH-PisethNeural');
    assert.equal(res.segments[0].userOverridden, true);
    assert.equal(res.segments[0].audioUrl, '/uploads/manual.mp3');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
