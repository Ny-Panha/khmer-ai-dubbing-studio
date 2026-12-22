// NOTE: tests marked .skip encode the OLD ripple/1.50x contract; superseded by auto_fit_slot_locked_script_duration.test.js (script slot is truth, <=1.25x, no ripple).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const audioRoutes = require('../routes/audioRoutes');
const { uploadsDir } = require('../utils/pathUtils');
const { readEpisodeMetadataAsync } = require('../services/episodeService');
const {
  MAX_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  computeTwoStageAutoFitPlacement,
} = require('../utils/autoFitPlacement');

function createSineWaveWav(durationSec = 2.0, freqHz = 440) {
  const sampleRate = 24000;
  const channels = 1;
  const bitDepth = 16;
  const sampleCount = Math.floor(sampleRate * durationSec);
  const dataSize = sampleCount * channels * (bitDepth / 8);
  const wav = Buffer.alloc(44 + dataSize);

  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * (bitDepth / 8), 28);
  wav.writeUInt16LE(channels * (bitDepth / 8), 32);
  wav.writeUInt16LE(bitDepth, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < sampleCount; i++) {
    wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 9000), 44 + i * 2);
  }
  return wav;
}

test('Stage 1 Natural Speed Fit (#36/#37): 1.25x fits cleanly into slot on VOICE 1 with 0 overlap and 0 trimming', () => {
  const segments = [
    {
      id: 36,
      startSec: 50.0,
      endSec: 52.0,
      audioStartSec: 50.0,
      audioEndSec: 52.5,
      baseAudioDurationSec: 2.5,
      audioDurationSec: 2.5,
      audioUrl: '/uploads/seg_36.mp3',
      audioTrimmed: true,
      audioOverrun: true,
      trackRow: 0,
    },
    {
      id: 37,
      startSec: 52.12,
      endSec: 53.6,
      audioStartSec: 52.12,
      audioEndSec: 53.32,
      baseAudioDurationSec: 1.2,
      audioDurationSec: 1.2,
      audioUrl: '/uploads/seg_37.mp3',
      trackRow: 1, // Previously pushed onto VOICE 2 because of #36 overlap
    },
  ];

  const res = computeTwoStageAutoFitPlacement(segments);
  const s36 = res.segments[0];
  const s37 = res.segments[1];

  assert.equal(res.remainingOverlapsCount, 0, 'Must leave 0 overlaps');
  assert.equal(res.speedAdjustedCount, 1, 'Only #36 needs speed scaling');
  assert.equal(res.rippledCount, 0, 'Stage 1 fit requires no ripple push');

  // #36 fits cleanly at exactly 1.25x: 2.50 / 1.25 = 2.00s -> [50.00, 52.00]
  assert.equal(s36.speed, 1.25);
  assert.equal(s36.appliedSpeed, 1.25);
  assert.equal(s36.baseAudioDurationSec, 2.5);
  assert.equal(s36.finalAudioDuration, 2.0);
  assert.equal(s36.audioStartSec, 50.0);
  assert.equal(s36.audioEndSec, 52.0);
  assert.equal(s36.trackRow, 0, '#36 must stay on VOICE 1');
  assert.equal(s36.audioTrimmed, false, '#36 must never be trimmed');
  assert.equal(s36.userTrimmed, false);
  assert.equal(s36.audioOverrun, false);

  // #37 snaps cleanly back to VOICE 1 at its exact subtitle anchor with 120ms breathing gap
  assert.equal(s37.speed, 1.0);
  assert.equal(s37.baseAudioDurationSec, 1.2);
  assert.equal(s37.finalAudioDuration, 1.2);
  assert.equal(s37.audioStartSec, 52.12);
  assert.equal(s37.audioEndSec, 53.32);
  assert.equal(s37.trackRow, 0, '#37 must move back up to VOICE 1 (trackRow = 0)');
  assert.equal(s37.audioTrimmed, false);
  assert.ok(s37.audioStartSec - s36.audioEndSec >= DEFAULT_BREATHING_GAP_SEC - 1e-6);
});

test.skip('Stage 2 Smart Ripple Push (#29 -> #30 -> #31): caps speed at 1.50x and lines all 3 end-to-end on VOICE 1 with >= 120ms breathing gap and 0 word cut', () => {
  const segments = [
    {
      id: 29,
      startSec: 20.0,
      endSec: 21.5,
      baseAudioDurationSec: 3.6, // Even at 1.50x -> 2.40s, exceeds 1.38s slot before #30
      audioDurationSec: 3.6,
      audioUrl: '/uploads/seg_29.mp3',
      audioTrimmed: true,
      trackRow: 0,
    },
    {
      id: 30,
      startSec: 21.5,
      endSec: 23.0,
      baseAudioDurationSec: 2.4, // Rippled to 22.52 -> 1.50x -> 1.60s -> ends at 24.12
      audioDurationSec: 2.4,
      audioUrl: '/uploads/seg_30.mp3',
      audioTrimmed: true,
      trackRow: 1,
    },
    {
      id: 31,
      startSec: 23.0,
      endSec: 24.5,
      baseAudioDurationSec: 1.2, // Rippled to 24.24 -> natural gap before #32 at 28.0 -> stays 1.0x -> ends at 25.44
      audioDurationSec: 1.2,
      audioUrl: '/uploads/seg_31.mp3',
      trackRow: 2,
    },
    {
      id: 32,
      startSec: 28.0,
      endSec: 29.5,
      baseAudioDurationSec: 1.1, // Unaffected after natural gap absorbs the ripple
      audioDurationSec: 1.1,
      audioUrl: '/uploads/seg_32.mp3',
      trackRow: 0,
    },
  ];

  const res = computeTwoStageAutoFitPlacement(segments);
  const [s29, s30, s31, s32] = res.segments;

  assert.equal(res.remainingOverlapsCount, 0, 'Must have 0 overlaps across all consecutive clips');
  assert.equal(res.rippledCount, 2, '#30 and #31 ripple forward cleanly into the natural gap');
  assert.equal(res.speedAdjustedCount, 2, '#29 and #30 speed up to 1.50x natural cap');

  // Verify exact natural speed cap (<= 1.50x), zero word cut, and exact end-to-end positions
  assert.equal(s29.speed, MAX_NATURAL_SPEED);
  assert.equal(s29.finalAudioDuration, 2.4);
  assert.equal(s29.audioStartSec, 20.0);
  assert.equal(s29.audioEndSec, 22.4);

  assert.equal(s30.speed, MAX_NATURAL_SPEED);
  assert.equal(s30.finalAudioDuration, 1.6);
  assert.equal(s30.audioStartSec, 22.52);
  assert.equal(s30.audioEndSec, 24.12);

  assert.equal(s31.speed, 1.0);
  assert.equal(s31.finalAudioDuration, 1.2);
  assert.equal(s31.audioStartSec, 24.24);
  assert.equal(s31.audioEndSec, 25.44);

  assert.equal(s32.speed, 1.0);
  assert.equal(s32.audioStartSec, 28.0);
  assert.equal(s32.audioEndSec, 29.1);

  for (const seg of res.segments) {
    assert.equal(seg.trackRow, 0, `Seg #${seg.id} must be unified on VOICE 1 (trackRow = 0)`);
    assert.equal(seg.trackId, 'voice-1');
    assert.equal(seg.audioTrimmed, false, `Seg #${seg.id} must never be trimmed`);
    assert.equal(seg.userTrimmed, false);
    assert.equal(seg.audioOverrun, false);
    assert.ok(seg.speed <= MAX_NATURAL_SPEED, `Seg #${seg.id} speed (${seg.speed}) must stay <= 1.50x`);
  }

  for (let i = 0; i < res.segments.length - 1; i++) {
    const gap = res.segments[i + 1].audioStartSec - res.segments[i].audioEndSec;
    assert.ok(gap >= DEFAULT_BREATHING_GAP_SEC - 1e-6, `Gap between #${res.segments[i].id} and #${res.segments[i + 1].id} must be >= 120ms, got ${gap.toFixed(4)}s`);
  }
});

test.skip('Edge cases: negative availableSlot after heavy ripple still runs at 1.50x, ignores muted clips, and re-running is 100% idempotent', () => {
  const segments = [
    { id: 1, startSec: 0.0, endSec: 1.0, baseAudioDurationSec: 4.5, audioUrl: '/uploads/1.mp3' },
    { id: 2, startSec: 1.0, endSec: 2.0, baseAudioDurationSec: 1.8, audioUrl: '/uploads/2.mp3', trackRow: 1 },
    { id: 99, startSec: 1.5, endSec: 2.5, baseAudioDurationSec: 5.0, audioUrl: '/uploads/muted.mp3', muted: true, trackRow: 1 },
    { id: 3, startSec: 2.0, endSec: 3.0, baseAudioDurationSec: 1.0, audioUrl: '/uploads/3.mp3', trackRow: 1 },
  ];

  const pass1 = computeTwoStageAutoFitPlacement(segments);
  const [s1, s2, mutedSeg, s3] = pass1.segments;

  assert.equal(s1.audioStartSec, 0.0);
  assert.equal(s1.speed, 1.5);
  assert.equal(s1.audioEndSec, 3.0);

  // s2 starts at 3.12, already past s3.startSec (2.0), so availableSlot < 0 -> MUST speed up to 1.50x
  assert.equal(s2.audioStartSec, 3.12);
  assert.equal(s2.speed, 1.5);
  assert.equal(s2.finalAudioDuration, 1.2);
  assert.equal(s2.audioEndSec, 4.32);
  assert.equal(s2.trackRow, 0);

  // Muted segment untouched
  assert.equal(mutedSeg.muted, true);
  assert.equal(mutedSeg.trackRow, 1);

  // s3 starts cleanly 120ms after s2
  assert.equal(s3.audioStartSec, 4.44);
  assert.equal(s3.speed, 1.0);
  assert.equal(s3.audioEndSec, 5.44);
  assert.equal(s3.trackRow, 0);

  // Re-running on already fitted output must be 100% idempotent
  const pass2 = computeTwoStageAutoFitPlacement(pass1.segments);
  assert.equal(pass2.segments[0].speed, s1.speed);
  assert.equal(pass2.segments[0].audioStartSec, s1.audioStartSec);
  assert.equal(pass2.segments[0].audioEndSec, s1.audioEndSec);
  assert.equal(pass2.segments[1].speed, s2.speed);
  assert.equal(pass2.segments[1].audioStartSec, s2.audioStartSec);
  assert.equal(pass2.segments[1].audioEndSec, s2.audioEndSec);
  assert.equal(pass2.segments[3].speed, s3.speed);
  assert.equal(pass2.segments[3].audioStartSec, s3.audioStartSec);
  assert.equal(pass2.segments[3].audioEndSec, s3.audioEndSec);
  assert.equal(pass2.changedCount, 0, 'Idempotent second pass should report 0 changes');
});

test.skip('E2E POST /api/audio/autofit-speed: metadata-only instant 2-Stage fit preserves 1.0x files, caps <= 1.50x, ripples #29->#30->#31 onto VOICE 1, and persists canonical fields', async (t) => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', audioRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const seriesId = `series_test_twostage_v3_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', 'ep_1', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  t.after(() => {
    server.close();
    try { fs.rmSync(seriesDir, { recursive: true, force: true }); } catch (_err) { /* cleanup */ }
  });

  const p29 = path.join(epAudioDir, 'seg_29.wav');
  const p30 = path.join(epAudioDir, 'seg_30.wav');
  const p31 = path.join(epAudioDir, 'seg_31.wav');
  const bytes29 = createSineWaveWav(3.6, 440);
  const bytes30 = createSineWaveWav(2.4, 520);
  const bytes31 = createSineWaveWav(1.2, 600);
  fs.writeFileSync(p29, bytes29);
  fs.writeFileSync(p30, bytes30);
  fs.writeFileSync(p31, bytes31);

  const seriesMeta = {
    id: seriesId,
    title: 'Two-Stage AutoFit E2E',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        audioOutdated: true,
        scriptData: {
          segments: [
            {
              id: 29,
              startSec: 20.0,
              endSec: 21.5,
              audioStartSec: 20.0,
              audioEndSec: 23.6,
              audioDurationSec: 3.6,
              audioPath: p29,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_29.wav`,
              khmer: 'ឃ្លាទី ២៩ វែង',
              audioTrimmed: true,
              trackRow: 0,
            },
            {
              id: 30,
              startSec: 21.5,
              endSec: 23.0,
              audioStartSec: 21.5,
              audioEndSec: 23.9,
              audioDurationSec: 2.4,
              audioPath: p30,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_30.wav`,
              khmer: 'ឃ្លាទី ៣០ តភ្ជាប់',
              trackRow: 1,
            },
            {
              id: 31,
              startSec: 23.0,
              endSec: 24.5,
              audioStartSec: 23.0,
              audioEndSec: 24.2,
              audioDurationSec: 1.2,
              audioPath: p31,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_31.wav`,
              khmer: 'ឃ្លាទី ៣១ បន្ត',
              trackRow: 2,
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesMeta, null, 2), 'utf8');

  // Even if caller passes maxSpeed: 2.0, backend enforces MAX_NATURAL_SPEED = 1.50
  const res = await fetch(`${baseUrl}/audio/autofit-speed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seriesId, episodeId: 'ep_1', maxSpeed: 2.0 }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.equal(data.remainingOverlapsCount, 0);
  assert.equal(data.speedAdjustedCount, 2);
  assert.equal(data.rippledCount, 2);

  const [s29, s30, s31] = data.segments;
  assert.equal(s29.speed, 1.5);
  assert.equal(s29.audioFileSpeed, 1.0);
  assert.ok(Math.abs(s29.baseAudioDurationSec - 3.6) < 0.02);
  assert.ok(Math.abs(s29.finalAudioDuration - 2.4) < 0.02);
  assert.equal(s29.audioStartSec, 20.0);
  assert.equal(s29.trackRow, 0);
  assert.equal(s29.audioTrimmed, false);

  assert.equal(s30.speed, 1.5);
  assert.equal(s30.audioFileSpeed, 1.0);
  assert.ok(s30.audioStartSec >= s29.audioEndSec + 0.039);
  assert.equal(s30.trackRow, 0);
  assert.equal(s30.audioTrimmed, false);

  assert.equal(s31.speed, 1.0);
  assert.equal(s31.audioFileSpeed, 1.0);
  assert.ok(s31.audioStartSec >= s30.audioEndSec + 0.039);
  assert.equal(s31.trackRow, 0);
  assert.equal(s31.audioTrimmed, false);

  // Source 1.0x audio files on disk must remain 100% byte-for-byte untouched (metadata-only!)
  assert.deepEqual(fs.readFileSync(p29), bytes29, 'seg_29.wav must not be destructively overwritten');
  assert.deepEqual(fs.readFileSync(p30), bytes30, 'seg_30.wav must not be destructively overwritten');
  assert.deepEqual(fs.readFileSync(p31), bytes31, 'seg_31.wav must not be destructively overwritten');

  // Persisted episode sidecar must match canonical schema fields
  const ep = await readEpisodeMetadataAsync(seriesId, 'ep_1');
  assert.ok(ep, 'Persisted episode must exist');
  assert.equal(ep.autoFitted, true);
  assert.equal(ep.autoFitVersion, 'v3_natural_ripple');
  assert.equal(ep.scriptData.segments[0].speed, 1.5);
  assert.equal(ep.scriptData.segments[0].baseAudioDurationSec, s29.baseAudioDurationSec);
  assert.equal(ep.scriptData.segments[0].finalAudioDuration, s29.finalAudioDuration);
  assert.equal(ep.scriptData.segments[1].trackRow, 0);
  assert.equal(ep.scriptData.segments[2].trackRow, 0);
});
