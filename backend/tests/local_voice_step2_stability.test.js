'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const express = require('express');

const audioRoutes = require('../routes/audioRoutes');
const { uploadsDir } = require('../utils/pathUtils');
const { FFMPEG_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');
const { renderSlotAudio, decodedFileDuration } = require('../services/ffmpeg/autoFitSlotAudio');
const { writeAudioProvenance } = require('../services/ttsService');
const { acquireEpisodeVoiceLock, isEpisodeVoiceActive } = require('../services/episode/episodeLocking');
const { readEpisodeMetadataAsync, saveSeriesMetadataAsync } = require('../services/episode/episodeStorageAsync');

function makeToneMp3(outPath, durationSec = 0.6, freq = 440) {
  execFileSync(
    FFMPEG_PATH,
    [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=44100:duration=${durationSec}`,
      '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '64k',
      outPath,
    ],
    { windowsHide: true }
  );
}

test('Step 2 is strictly Local TTS only with zero Cloud Voice connection in backend or frontend', () => {
  const repoRoot = path.resolve(__dirname, '..', '..');
  assert.equal(fs.existsSync(path.join(repoRoot, 'backend/services/cloudVoiceClient.js')), false);

  const filesToCheck = [
    'backend/routes/audio/generateEpisodeVoice.js',
    'backend/routes/audio/ttsBatchSegmentsHandler.js',
    'backend/routes/audio/ttsGenerateRoutes.js',
    'backend/routes/systemRoutes.js',
    'frontend/src/components/dashboard/BatchStageFocusBar.jsx',
    'frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx',
    'frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx',
    'frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js',
    'frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js',
    'frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx',
    'frontend/src/features/dubbing-runner/singleEpisodeRunners.js',
    'frontend/src/services/api/audioApi.js',
  ];

  for (const rel of filesToCheck) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /cloudVoiceClient|generateBatchSegmentsViaCloud|dragondub-voice-backend|cloud-voice-not-configured-warning|btn-voice-provider-cloud|CLOUD_VOICE_/,
      `${rel} must not contain Cloud Voice connection code`
    );
  }

  // Constant-size [isOpen] health effect dependency array + no 1s modal-wide quota ticker
  const batchState = fs.readFileSync(path.join(repoRoot, 'frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js'), 'utf8');
  assert.ok(batchState.includes('}, [isOpen]);'));
  const queueSync = fs.readFileSync(path.join(repoRoot, 'frontend/src/components/dashboard/gemini-route/useBatchQueueSync.js'), 'utf8');
  assert.doesNotMatch(queueSync, /setQuotaNowMs/);
});

test('Active episode voice lock blocks concurrent GET disk hydration from mutating episode-data.json mid-synthesis', async () => {
  const tmpProjects = fs.mkdtempSync(path.join(os.tmpdir(), 'voice_lock_race_'));
  try {
    const seriesId = 'lock_test_series';
    const epId = 'ep_1';
    const audioDir = path.join(tmpProjects, seriesId, 'episodes', epId, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    await saveSeriesMetadataAsync({
      id: seriesId,
      title: 'Lock Test',
      episodes: [{
        id: epId,
        episodeNumber: 1,
        title: 'EP1',
        scriptData: {
          updatedAt: 1234567890,
          segments: [{ id: 1, startSec: 0.1, endSec: 1.5, khmerText: 'សួស្តី', voiceId: 'km-KH-PisethNeural', audioPath: null, ttsStatus: 'pending' }],
        },
      }],
    }, { projectsDir: tmpProjects });

    const epJsonPath = path.join(tmpProjects, seriesId, 'episodes', epId, 'episode-data.json');
    const beforeRaw = fs.readFileSync(epJsonPath, 'utf8');

    const release = acquireEpisodeVoiceLock(seriesId, epId);
    assert.equal(isEpisodeVoiceActive(seriesId, epId), true);
    makeToneMp3(path.join(audioDir, 'ep_ep_1_seg_1_km-KH-PisethNeural_voice_12345678.mp3'), 0.35, 360);

    const readDuringVoice = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpProjects });
    assert.equal(readDuringVoice.scriptData.segments[0].audioPath, null);
    assert.equal(fs.readFileSync(epJsonPath, 'utf8'), beforeRaw);

    release();
    assert.equal(isEpisodeVoiceActive(seriesId, epId), false);
  } finally {
    fs.rmSync(tmpProjects, { recursive: true, force: true });
  }
});

test('In-memory renderSlotAudio measurement matches disk master frame count exactly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot_mem_vs_disk_'));
  try {
    const p1 = path.join(tmpDir, 'cue1.mp3');
    const p2 = path.join(tmpDir, 'cue2.mp3');
    makeToneMp3(p1, 0.5, 330);
    makeToneMp3(p2, 0.7, 520);

    const dur1 = await decodedFileDuration(p1);
    assert.ok(dur1 > 0.45 && dur1 < 0.65);

    const segs = [
      { id: 1, startSec: 0.0, endSec: 1.0, audioStartSec: 0.0, audioPath: p1, speed: 1, audioFileSpeed: 1, ttsStatus: 'ready' },
      { id: 2, startSec: 1.2, endSec: 2.2, audioStartSec: 1.2, audioPath: p2, speed: 1.1, audioFileSpeed: 1, ttsStatus: 'ready' },
    ];
    const memRes = await renderSlotAudio(segs, null);
    const outMaster = path.join(tmpDir, 'master.mp3');
    const diskRes = await renderSlotAudio(segs, outMaster);

    assert.equal(memRes.blocked, false);
    assert.equal(diskRes.blocked, false);
    assert.equal(memRes.rows.length, diskRes.rows.length);
    for (let i = 0; i < memRes.rows.length; i++) {
      assert.equal(memRes.rows[i].frames, diskRes.rows[i].frames);
      assert.deepEqual(memRes.rows[i].reasons, diskRes.rows[i].reasons);
    }
    assert.ok(fs.existsSync(outMaster));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Unchanged past_slot reviewed episode fast-returns on repeat Step 2 without re-running FFmpeg', async (t) => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', audioRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const seriesId = `series_fast_review_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', 'ep_6', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });
  t.after(() => {
    server.close();
    fs.rmSync(seriesDir, { recursive: true, force: true });
  });

  const p18 = path.join(epAudioDir, 'ep_ep_6_seg_18_km-KH-PisethNeural_voice_long18.mp3');
  makeToneMp3(p18, 1.2, 440);
  const meta18 = writeAudioProvenance(p18, { text: 'ណាគេ? មានកូន?', voiceId: 'km-KH-PisethNeural', appliedSpeed: 1 });

  const segments = [
    {
      id: 18, startSec: 19.55, endSec: 20.39,
      khmer: 'ណាគេ? មានកូន?', khmerText: 'ណាគេ? មានកូន?',
      voiceId: 'km-KH-PisethNeural', gender: 'male',
      audioPath: p18, audioFile: path.basename(p18),
      audioUrl: `/uploads/projects/${seriesId}/episodes/ep_6/audio/${path.basename(p18)}`,
      textHash: meta18.textHash, ttsStatus: 'ready',
    },
  ];
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({ id: seriesId, episodes: [{ id: 'ep_6', episodeNumber: 6 }] }));
  fs.writeFileSync(path.join(seriesDir, 'episodes', 'ep_6', 'episode-data.json'), JSON.stringify({ id: 'ep_6', scriptData: { segments, updatedAt: 100 } }));

  // First call performs full check and records checkedAtRevision
  const firstRes = await fetch(`http://127.0.0.1:${port}/api/generate-audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seriesId, episodeId: 'ep_6', segments, fitScriptSlots: true, disableAiAutoShorten: true }),
  });
  const firstData = await firstRes.json();
  assert.equal(firstData.reviewNeeded, true);
  assert.deepEqual(firstData.reviewCues, [{ id: 18, reasons: ['past_slot'] }]);
  assert.equal(firstData.alreadyReviewed, undefined);

  // Second call on identical unchanged revision fast-returns immediately without FFmpeg
  const t0 = Date.now();
  const secondRes = await fetch(`http://127.0.0.1:${port}/api/generate-audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seriesId, episodeId: 'ep_6', segments: firstData.segments, fitScriptSlots: true, disableAiAutoShorten: true }),
  });
  const elapsedMs = Date.now() - t0;
  const secondData = await secondRes.json();
  assert.equal(secondData.reviewNeeded, true);
  assert.equal(secondData.alreadyReviewed, true);
  assert.deepEqual(secondData.reviewCues, [{ id: 18, reasons: ['past_slot'] }]);
  assert.ok(elapsedMs < 300, `Expected fast-return < 300ms, got ${elapsedMs}ms`);
});
