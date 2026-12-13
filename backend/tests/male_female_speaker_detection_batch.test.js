const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');

const { enrichCuesWithAcousticPitch } = require('../services/pipeline/stages/stage4_analyzeDialogueAudio');
const { syncSegmentsWithSpeakerRegistry, isGenericSpeakerName } = require('../models/speakerRegistry');
const { scanEpisodeGender } = require('../services/episodeGenderRescan');

test('Step 1 (Acoustic): scanEpisodeGender uses acoustic pitch only, flags weak cues as unverifiedSpeaker, and preserves unchanged TTS', async () => {
  const stage4 = require('../services/pipeline/stages/stage4_analyzeDialogueAudio');
  const originalEnricher = stage4.enrichCuesWithAcousticPitch;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acoustic-pitch-test-'));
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
      cues[1].acousticGender = 'male';
      cues[1].acousticConfidence = 0.88;
      cues[1].bgmSuspected = false;
      cues[2].acousticGender = 'female';
      cues[2].acousticConfidence = 0.91;
      cues[2].bgmSuspected = false;
      return cues;
    };

    const result = await scanEpisodeGender(sourcePath, [
      {
        id: 'ambiguous-cue', startSec: 0.1, endSec: 0.8, khmerText: 'ឃ្លាមិនច្បាស់',
        voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/ambiguous.mp3',
      },
      {
        id: 'clear-male', startSec: 1.0, endSec: 1.8, khmerText: 'ឃ្លាប្រុស',
        voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/male.mp3',
      },
      {
        id: 'same-female', startSec: 1.9, endSec: 2.7, khmerText: 'ឃ្លាស្រី',
        voiceId: 'km-KH-SreymomNeural', ttsStatus: 'ready', audioUrl: '/uploads/female.mp3',
      },
    ], { vocalsPath });

    assert.equal(analyzedPath, vocalsPath);
    assert.equal(result.maleCueCount, 1);
    assert.equal(result.femaleCueCount, 1);
    assert.equal(result.unclassifiedCueCount, 1);
    assert.equal(result.changedVoiceCount, 1);
    assert.equal(result.segments[0].unverifiedSpeaker, true);
    assert.equal(result.segments[0].audioGender, 'unknown');
    assert.equal(result.segments[1].voiceId, 'km-KH-PisethNeural');
    assert.equal(result.segments[1].ttsStatus, 'outdated');
    assert.equal(result.segments[1].unverifiedSpeaker, false);
    assert.equal(result.segments[2].voiceId, 'km-KH-SreymomNeural');
    assert.equal(result.segments[2].ttsStatus, 'ready');
    assert.equal(result.segments[2].audioUrl, '/uploads/female.mp3');
  } finally {
    stage4.enrichCuesWithAcousticPitch = originalEnricher;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Step 2 (DSP): enrichCuesWithAcousticPitch is exported and safely handles empty or synthetic cues', async () => {
  assert.equal(typeof enrichCuesWithAcousticPitch, 'function', 'enrichCuesWithAcousticPitch must be an exported function');

  const cues = [
    { startSec: 1.0, endSec: 3.0, chineseText: '你好' },
  ];
  await enrichCuesWithAcousticPitch('/non/existent/path.mp3', cues);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].startSec, 1.0);
});

test('Step 3 (Anti-Crushing): isGenericSpeakerName identifies broadcast identities', () => {
  assert.equal(isGenericSpeakerName('ប្រព័ន្ធ'), true);
  assert.equal(isGenericSpeakerName('系统'), true);
  assert.equal(isGenericSpeakerName('Narrator'), true);
  assert.equal(isGenericSpeakerName('恭喜玩家'), true);
  assert.equal(isGenericSpeakerName('旁白'), true);

  assert.equal(isGenericSpeakerName('តួអង្គ'), false);
  assert.equal(isGenericSpeakerName('Speaker 1'), false);
  assert.equal(isGenericSpeakerName('Unknown'), false);
  assert.equal(isGenericSpeakerName('តួឯកប្រុស'), false);
  assert.equal(isGenericSpeakerName('តួឯកស្រី'), false);
});

test('Step 3 (Anti-Crushing): syncSegmentsWithSpeakerRegistry partitions generic cues by acousticGender instead of majority crushing', () => {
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

test('Step 4 (Route Removed): POST /api/rescan-episode-gender is removed and returns 404', async () => {
  const express = require('express');
  const scriptRoutes = require('../routes/scriptRoutes');

  const app = express();
  app.use(express.json());
  app.use('/api', scriptRoutes);

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/rescan-episode-gender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesId: 'any', episodeId: 'ep_1' }),
    });
    assert.equal(res.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
