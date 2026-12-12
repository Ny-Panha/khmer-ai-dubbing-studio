const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');

const { enrichCuesWithAcousticPitch } = require('../services/pipeline/stages/stage4_analyzeDialogueAudio');
const { syncSegmentsWithSpeakerRegistry, isGenericSpeakerName } = require('../models/speakerRegistry');
const { updateSeriesMetadata, saveSeriesMetadata } = require('../services/episodeService');
const { scanEpisodeGender } = require('../services/episodeGenderRescan');
const { uploadsDir } = require('../utils/pathUtils');

test('gender rescan prefers vocals and uses Gemini only for unresolved cues without invalidating unchanged TTS', async () => {
  const stage4 = require('../services/pipeline/stages/stage4_analyzeDialogueAudio');
  const originalEnricher = stage4.enrichCuesWithAcousticPitch;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gender-rescan-test-'));
  const sourcePath = path.join(tempDir, 'source.wav');
  const vocalsPath = path.join(tempDir, 'vocals.wav');

  const audioFixture = spawnSync(ffmpegInstaller.path, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=140:sample_rate=16000:duration=2',
    '-c:a', 'pcm_s16le', sourcePath,
  ], { encoding: 'utf8' });
  assert.equal(audioFixture.status, 0, audioFixture.stderr);
  fs.copyFileSync(sourcePath, vocalsPath);

  try {
    let analyzedPath = null;
    stage4.enrichCuesWithAcousticPitch = async (audioPath, cues) => {
      analyzedPath = audioPath;
      cues[0].acousticGender = 'unknown';
      cues[0].acousticConfidence = 0.2;
      cues[0].bgmSuspected = true;
      cues[1].acousticGender = 'female';
      cues[1].acousticConfidence = 0.95;
      cues[1].bgmSuspected = true;
      cues[2].acousticGender = 'female';
      cues[2].acousticConfidence = 0.91;
      cues[2].bgmSuspected = false;
      return cues;
    };

    let geminiRequest = null;
    const geminiClient = {
      models: {
        generateContent: async (request) => {
          geminiRequest = request;
          return {
            text: JSON.stringify({
              cues: [
                { id: 'muffled-male', gender: 'male', confidence: 0.94 },
                { id: 'bgm-overlap', gender: 'female', confidence: 0.91 },
              ],
            }),
          };
        },
      },
    };
    const result = await scanEpisodeGender(sourcePath, [
      {
        id: 'muffled-male', startSec: 0.1, endSec: 0.8, khmerText: 'ឃ្លាប្រុសក្នុងភួយ',
        voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/male.mp3',
      },
      {
        id: 'bgm-overlap', startSec: 1.0, endSec: 1.8, khmerText: 'ឃ្លាប្រុសដែលមានសំឡេងតន្ត្រី',
        voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/overlap.mp3',
      },
      {
        id: 'same-female', startSec: 1.9, endSec: 2.7, khmerText: 'ឃ្លាស្រី',
        voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/female.mp3',
      },
    ], { vocalsPath, geminiClient, model: 'test-gemini-model' });

    assert.equal(analyzedPath, vocalsPath);
    assert.equal(geminiRequest.model, 'test-gemini-model');
    assert.equal(geminiRequest.contents[0].inlineData.mimeType, 'audio/mpeg');
    assert.ok(Buffer.from(geminiRequest.contents[0].inlineData.data, 'base64').length > 0);
    assert.match(geminiRequest.contents[1].text, /muffled-male/);
    assert.match(geminiRequest.contents[1].text, /bgm-overlap/);
    assert.doesNotMatch(geminiRequest.contents[1].text, /same-female/);
    assert.equal(result.maleCueCount, 1);
    assert.equal(result.femaleCueCount, 2);
    assert.equal(result.unclassifiedCueCount, 0);
    assert.equal(result.changedVoiceCount, 1);
    assert.equal(result.segments[0].voiceId, 'km-KH-PisethNeural');
    assert.equal(result.segments[0].ttsStatus, 'outdated');
    assert.equal(result.segments[1].voiceId, 'km-KH-SreymomNeural');
    assert.equal(result.segments[1].ttsStatus, 'ready');
    assert.equal(result.segments[1].audioUrl, '/uploads/overlap.mp3');
    assert.equal(result.segments[1].genderDetectionSource, 'gemini_audio_rescan');
    assert.equal(result.segments[2].voiceId, 'km-KH-SreymomNeural');
    assert.equal(result.segments[2].ttsStatus, 'ready');
    assert.equal(result.segments[2].audioUrl, '/uploads/female.mp3');
  } finally {
    stage4.enrichCuesWithAcousticPitch = originalEnricher;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Step 1 (DSP): enrichCuesWithAcousticPitch is exported and safely handles empty or synthetic cues', async () => {
  assert.equal(typeof enrichCuesWithAcousticPitch, 'function', 'enrichCuesWithAcousticPitch must be an exported function');

  // Handle missing audio file gracefully
  const cues = [
    { startSec: 1.0, endSec: 3.0, chineseText: '你好' },
  ];
  await enrichCuesWithAcousticPitch('/non/existent/path.mp3', cues);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].startSec, 1.0);
});

test('Step 3 (Anti-Crushing): isGenericSpeakerName identifies broadcast identities (Bug Condition 1)', () => {
  // NEW BEHAVIOR (Task 3.1): isGenericSpeakerName detects BROADCAST identities (ប្រព័ន្ធ, 系统, narrator)
  // NOT placeholder names like "Speaker 1" - those are handled separately by isPlaceholderSpeakerName
  
  // Broadcast identities - should return TRUE
  assert.equal(isGenericSpeakerName('ប្រព័ន្ធ'), true, 'Should detect broadcast identity "ប្រព័ន្ធ"');
  assert.equal(isGenericSpeakerName('系统'), true, 'Should detect broadcast identity "系统"');
  assert.equal(isGenericSpeakerName('Narrator'), true, 'Should detect broadcast identity "Narrator"');
  assert.equal(isGenericSpeakerName('恭喜玩家'), true, 'Should detect broadcast identity "恭喜玩家"');
  assert.equal(isGenericSpeakerName('旁白'), true, 'Should detect broadcast identity "旁白"');
  
  // Placeholder names - should return FALSE (not broadcast identities)
  assert.equal(isGenericSpeakerName('តួអង្គ'), false, 'Placeholder "តួអង្គ" is NOT a broadcast identity');
  assert.equal(isGenericSpeakerName('Speaker 1'), false, 'Placeholder "Speaker 1" is NOT a broadcast identity');
  assert.equal(isGenericSpeakerName('Unknown'), false, 'Placeholder "Unknown" is NOT a broadcast identity');

  // Character names - should return FALSE
  assert.equal(isGenericSpeakerName('តួឯកប្រុស'), false);
  assert.equal(isGenericSpeakerName('តួឯកស្រី'), false);
  assert.equal(isGenericSpeakerName('លោកប្រធាន'), false);
  assert.equal(isGenericSpeakerName('អ្នកនាងលី'), false);
});

test('Step 3 (Anti-Crushing): syncSegmentsWithSpeakerRegistry partitions generic cues by acousticGender instead of majority crushing', () => {
  // Scenario: 7 generic dialogue lines where 5 are male pitch and 2 are female pitch.
  // In the old buggy code, all 7 generic lines were lumped into spk_1 majority vote -> all became male!
  // In the new fix, spk_female and spk_male are partitioned so female cues get Sreymom.
  const segments = [
    { id: 1, speaker: 'តួអង្គ', acousticGender: 'male', pitchHz: 120, acousticConfidence: 0.85, originalText: '你好' },
    { id: 2, speaker: 'តួអង្គ', acousticGender: 'male', pitchHz: 130, acousticConfidence: 0.85, originalText: '你是谁' },
    { id: 3, speaker: 'តួអង្គ', acousticGender: 'male', pitchHz: 125, acousticConfidence: 0.85, originalText: '别走' },
    { id: 4, speaker: 'តួអង្គ', acousticGender: 'male', pitchHz: 110, acousticConfidence: 0.85, originalText: '快点' },
    { id: 5, speaker: 'តួអង្គ', acousticGender: 'male', pitchHz: 115, acousticConfidence: 0.85, originalText: '我们去吧' },
    { id: 6, speaker: 'តួអង្គ', acousticGender: 'female', pitchHz: 230, acousticConfidence: 0.90, originalText: '不要这样' },
    { id: 7, speaker: 'តួអង្គ', acousticGender: 'female', pitchHz: 245, acousticConfidence: 0.90, originalText: '救命啊' },
  ];

  const result = syncSegmentsWithSpeakerRegistry(segments, {}, {});
  assert.ok(result.segments, 'Should return updated segments');

  const updatedFemale = result.segments.filter((s) => s.id === 6 || s.id === 7);
  for (const seg of updatedFemale) {
    assert.equal(seg.voiceGender, 'female', `Segment ${seg.id} should preserve female voiceGender`);
    assert.equal(seg.voiceId, 'km-KH-SreymomNeural', `Segment ${seg.id} should receive Sreymom voiceId`);
  }

  const updatedMale = result.segments.filter((s) => s.id <= 5);
  for (const seg of updatedMale) {
    assert.equal(seg.voiceGender, 'male', `Segment ${seg.id} should preserve male voiceGender`);
    assert.equal(seg.voiceId, 'km-KH-PisethNeural', `Segment ${seg.id} should receive Piseth voiceId`);
  }
});

test('Step 4 (Route): POST /api/rescan-episode-gender analyzes external SRT cues, maps voices, and persists only changed TTS', async () => {
  const express = require('express');
  const scriptRoutes = require('../routes/scriptRoutes');

  const app = express();
  app.use(express.json());
  app.use('/api', scriptRoutes);

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  const seriesId = `test_gender_rescan_${Date.now()}`;
  const projectDir = path.join(uploadsDir, 'projects', seriesId);
  const audioPath = path.join(projectDir, 'episodes', 'ep_1', 'video', 'source.wav');

  try {
    const emptyRes = await fetch(`http://127.0.0.1:${port}/api/rescan-episode-gender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(emptyRes.status, 400);

    const missingSeriesRes = await fetch(`http://127.0.0.1:${port}/api/rescan-episode-gender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesId: 'non_existent_series_xyz', episodeId: 'ep_1' }),
    });
    assert.equal(missingSeriesRes.status, 404);

    fs.mkdirSync(path.dirname(audioPath), { recursive: true });
    const audioFixture = spawnSync(ffmpegInstaller.path, [
      '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=120:sample_rate=16000:duration=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=16000:duration=1.5',
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[out]',
      '-map', '[out]', '-c:a', 'pcm_s16le', audioPath,
    ], { encoding: 'utf8' });
    assert.equal(audioFixture.status, 0, audioFixture.stderr);

    saveSeriesMetadata({
      id: seriesId,
      episodes: [{
        id: 'ep_1',
        episodeNumber: 1,
        videoPath: audioPath,
        scriptData: {
          source: 'external_srt',
          segments: [
            {
              id: 1, source: 'external_srt', startSec: 0.15, endSec: 1.3,
              khmerText: 'ឃ្លាប្រុស', speaker: 'តួអង្គ', speakerGender: 'MALE',
              gender: 'male', voiceGender: 'male', voiceId: 'km-KH-PisethNeural',
              ttsStatus: 'ready', audioPath: 'existing-male.mp3',
            },
            {
              id: 2, source: 'external_srt', startSec: 1.65, endSec: 2.8,
              khmerText: 'ឃ្លាស្រី', speaker: 'តួអង្គ', speakerGender: 'MALE',
              gender: 'male', voiceGender: 'male', voiceId: 'km-KH-PisethNeural',
              voiceAssignmentSource: 'manual', userOverridden: true,
              ttsStatus: 'ready', audioPath: 'existing-wrong-voice.mp3',
            },
            {
              id: 3, source: 'external_srt', startSec: 3.05, endSec: 3.4,
              khmerText: 'ឃ្លាមិនច្បាស់', speaker: 'តួអង្គ', speakerGender: 'FEMALE',
              gender: 'female', voiceGender: 'female', voiceId: 'km-KH-SreymomNeural',
              acousticGender: 'female', acousticConfidence: 0.95,
              ttsStatus: 'ready', audioPath: 'existing-uncertain.mp3',
            },
          ],
        },
      }],
    });

    // Default call protects manually overridden voices (userOverridden: true) from being wiped out
    const protectedRes = await fetch(`http://127.0.0.1:${port}/api/rescan-episode-gender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesId, episodeId: 'ep_1' }),
    });
    const protectedData = await protectedRes.json();
    assert.equal(protectedRes.status, 200);
    assert.equal(protectedData.preservedManualCount, 1);
    assert.equal(protectedData.changedVoiceCount, 0);
    assert.equal(protectedData.segments[1].voiceId, 'km-KH-PisethNeural');
    assert.equal(protectedData.segments[1].userOverridden, true);
    assert.equal(protectedData.segments[1].ttsStatus, 'ready');

    // Explicit overwriteManual: true allows force-rescanning manual clips
    const successRes = await fetch(`http://127.0.0.1:${port}/api/rescan-episode-gender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesId, episodeId: 'ep_1', overwriteManual: true }),
    });
    const successData = await successRes.json();
    assert.equal(successRes.status, 200);
    assert.equal(successData.success, true);
    assert.equal(successData.maleCueCount, 1);
    assert.equal(successData.femaleCueCount, 1);
    assert.equal(successData.unclassifiedCueCount, 1);
    assert.equal(successData.changedVoiceCount, 1);
    assert.equal(successData.segments[0].voiceId, 'km-KH-PisethNeural');
    assert.equal(successData.segments[1].voiceId, 'km-KH-SreymomNeural');
    assert.equal(successData.segments[1].userOverridden, false);
    assert.equal(successData.segments[1].voiceAssignmentSource, 'acoustic_rescan');
    assert.equal(successData.segments[0].ttsStatus, 'ready');
    assert.equal(successData.segments[0].audioPath, 'existing-male.mp3');
    assert.equal(successData.segments[1].ttsStatus, 'outdated');
    assert.equal(successData.segments[1].audioPath, 'existing-wrong-voice.mp3');
    assert.equal(successData.segments[2].speakerGender, 'FEMALE');
    assert.equal(successData.segments[2].ttsStatus, 'ready');
    assert.equal(successData.segments[2].audioPath, 'existing-uncertain.mp3');

    const episodeDataPath = path.join(projectDir, 'episodes', 'ep_1', 'episode-data.json');
    const sidecar = JSON.parse(fs.readFileSync(episodeDataPath, 'utf8'));
    const seriesJson = JSON.parse(fs.readFileSync(path.join(projectDir, 'series.json'), 'utf8'));
    assert.equal(sidecar.scriptData.segments[1].speakerGender, 'FEMALE');
    assert.equal(sidecar.scriptData.segments[1].voiceId, 'km-KH-SreymomNeural');
    assert.equal(seriesJson.episodes[0].audioOutdated, true);

    updateSeriesMetadata(seriesId, (series) => {
      const ep = series.episodes.find((item) => item.id === 'ep_1');
      ep.scriptData.segments = [{
        id: 1, source: 'external_srt', startSec: 4, endSec: 5,
        khmerText: 'ឃ្លាដែលគ្មានសំឡេង', voiceId: 'km-KH-PisethNeural', ttsStatus: 'ready',
      }];
      return series;
    });
    const allUnknownRes = await fetch(`http://127.0.0.1:${port}/api/rescan-episode-gender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesId, episodeId: 'ep_1' }),
    });
    assert.equal(allUnknownRes.status, 422);
    assert.equal((await allUnknownRes.json()).success, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});
