const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { execFileSync } = require('child_process');

const audioRoutes = require('../routes/audioRoutes');
const { readEpisodeMetadataAsync } = require('../services/episodeService');
const { uploadsDir } = require('../utils/pathUtils');
const { FFMPEG_PATH, FFPROBE_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');
const {
  autoStretchTtsAudio,
  HARD_MAX_AUTO_STRETCH_SPEED,
} = require('../services/ffmpeg/ffmpegAudioMixAndDucking');
const {
  stripUrlQuery,
  extractCleanAudioCandidate,
  appendCacheBustParam,
  computeNextClipBudgets,
  resolveAutoFitNoOverlapPlacement,
} = require('../utils/autoFitPlacement');

function createMp3WithMidSilence(outPath, { part1Sec = 0.85, midSilenceSec = 0.70, part2Sec = 0.85 } = {}) {
  execFileSync(FFMPEG_PATH, [
    '-y',
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=24000:duration=${part1Sec}`,
    '-f', 'lavfi', '-i', `anullsrc=r=24000:cl=mono:d=${midSilenceSec}`,
    '-f', 'lavfi', '-i', `sine=frequency=520:sample_rate=24000:duration=${part2Sec}`,
    '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]',
    '-map', '[a]',
    '-ar', '24000',
    '-ac', '1',
    '-c:a', 'libmp3lame',
    '-q:a', '4',
    outPath,
  ], { stdio: 'pipe' });
}

function probeAudio(filePath) {
  const raw = execFileSync(FFPROBE_PATH, [
    '-v', 'error',
    '-select_streams', 'a:0',
    '-show_entries', 'stream=sample_rate,channels:format=duration',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(raw);
  return {
    sampleRate: Number(parsed.streams?.[0]?.sample_rate || 0),
    channels: Number(parsed.streams?.[0]?.channels || 0),
    duration: Number(parsed.format?.duration || 0),
  };
}

test('1. Zero-Overlap Placement (#35 +0.6s -> #36): borrows empty left gap so #35 ends cleanly before #36 on VOICE 1', () => {
  const segments = [
    {
      id: 34,
      startSec: 47.0,
      endSec: 49.0,
      audioStartSec: 47.0,
      audioEndSec: 49.0,
      audioDurationSec: 2.0,
      audioUrl: '/uploads/seg_34.mp3',
      trackRow: 0,
    },
    {
      id: 35,
      startSec: 51.0,
      endSec: 53.0,
      audioStartSec: 51.0,
      audioEndSec: 53.6, // +0.6s overflow into #36!
      audioDurationSec: 2.6,
      audioUrl: '/uploads/seg_35.mp3',
      trackRow: 0,
    },
    {
      id: 36,
      startSec: 53.0,
      endSec: 54.5,
      audioStartSec: 53.0,
      audioEndSec: 54.5,
      audioDurationSec: 1.5,
      audioUrl: '/uploads/seg_36.mp3',
      trackRow: 1, // Previously pushed onto VOICE 2 because of #35 overlap
    },
  ];

  const res = resolveAutoFitNoOverlapPlacement(segments, {
    minGapSec: 0.05,
    maxLeftShiftSec: 0.85,
    maxRightShiftSec: 0.45,
  });

  const s34 = res.segments[0];
  const s35 = res.segments[1];
  const s36 = res.segments[2];

  assert.equal(res.remainingOverlapsCount, 0, 'Must eliminate overlap completely');
  assert.equal(res.leftShiftedCount, 1, 'Must shift #35 left into empty gap');
  assert.equal(s36.audioStartSec, 53.0, '#36 stays locked at its canonical start');
  assert.ok(s35.audioEndSec <= s36.audioStartSec - 0.04, `#35 end (${s35.audioEndSec}) must finish cleanly before #36 (${s36.audioStartSec})`);
  assert.ok(s35.audioStartSec >= s34.audioEndSec + 0.05, `#35 start (${s35.audioStartSec}) must not collide with #34 end (${s34.audioEndSec})`);
  assert.equal(s35.trackRow, 0, '#35 stays on VOICE 1');
  assert.equal(s36.trackRow, 0, '#36 snaps back up onto VOICE 1 (zero stagger)');
  assert.equal(s35.audioOverrun, false);
  assert.equal(s36.audioOverrun, false);
});

test('2. Zero-Overlap Placement: right-nudge fallback when left gap is full + preserves userShifted anchors', () => {
  const segments = [
    {
      id: 1,
      startSec: 10.0,
      endSec: 12.0,
      audioStartSec: 10.0,
      audioEndSec: 12.0,
      audioDurationSec: 2.0,
      audioUrl: '/uploads/seg_1.mp3',
    },
    {
      id: 2,
      startSec: 12.05,
      endSec: 14.0,
      audioStartSec: 12.05,
      audioEndSec: 14.3, // +0.3s into #3, no left gap available!
      audioDurationSec: 2.25,
      audioUrl: '/uploads/seg_2.mp3',
    },
    {
      id: 3,
      startSec: 14.0,
      endSec: 15.2,
      audioStartSec: 14.0,
      audioEndSec: 15.2,
      audioDurationSec: 1.2,
      audioUrl: '/uploads/seg_3.mp3',
      trackRow: 1,
    },
    {
      id: 4,
      startSec: 17.5,
      endSec: 19.0,
      audioStartSec: 17.2, // Manually shifted by user
      audioEndSec: 18.7,
      audioDurationSec: 1.5,
      audioUrl: '/uploads/seg_4.mp3',
      userShifted: true,
      trackRow: 0,
    },
  ];

  const res = resolveAutoFitNoOverlapPlacement(segments, {
    minGapSec: 0.05,
    maxLeftShiftSec: 0.85,
    maxRightShiftSec: 0.45,
  });

  assert.equal(res.remainingOverlapsCount, 0);
  assert.equal(res.rightNudgedCount, 1, 'Must nudge #3 slightly right into its free space before #4');
  assert.ok(res.segments[1].audioEndSec <= res.segments[2].audioStartSec - 0.04);
  assert.equal(res.segments[2].trackRow, 0, '#3 snaps back to VOICE 1');
  assert.equal(res.segments[3].audioStartSec, 17.2, 'userShifted anchor #4 must remain untouched');
});

test('3. URL cache-busting, query stripping, and next-clip deadline budgets work cleanly', () => {
  assert.equal(stripUrlQuery('/uploads/ep_1/seg_35.mp3?t=123456'), '/uploads/ep_1/seg_35.mp3');
  assert.equal(
    extractCleanAudioCandidate({ audioUrl: '/uploads/projects/s/episodes/ep_1/audio/seg_35.mp3?t=99999' }),
    'seg_35.mp3'
  );
  assert.equal(
    appendCacheBustParam('/uploads/seg_35.mp3?t=111', 222),
    '/uploads/seg_35.mp3?t=222'
  );
  assert.equal(
    appendCacheBustParam('/uploads/seg_35.mp3', 333),
    '/uploads/seg_35.mp3?t=333'
  );

  const budgets = computeNextClipBudgets([
    { id: 1, startSec: 10.0, endSec: 13.0, audioStartSec: 10.0, audioUrl: '/a.mp3' },
    { id: 2, startSec: 12.2, endSec: 14.0, audioStartSec: 12.2, audioUrl: '/b.mp3' },
  ], { minGapSec: 0.05 });

  assert.equal(budgets.get(0).nonOverlapMaxDur, 2.15);
  assert.equal(budgets.get(1).nonOverlapMaxDur, null);
});

test('4. autoStretchTtsAudio with compactInternalSilence shrinks mid-sentence dead pause cleanly within <=1.20x cap and 44100Hz Stereo', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autofit_mid_silence_'));
  try {
    const audioPath = path.join(tmpDir, 'seg35_like.mp3');
    createMp3WithMidSilence(audioPath, { part1Sec: 0.85, midSilenceSec: 0.70, part2Sec: 0.85 });

    const before = probeAudio(audioPath);
    assert.ok(before.duration >= 2.30, `Expected initial duration >= 2.30s, got ${before.duration}`);

    const stretchRes = await autoStretchTtsAudio({
      inputAudioPath: audioPath,
      targetDuration: 1.75,
      maxSpeed: 1.20,
      minSpeed: 1.0,
      allowSlowdown: false,
      compactInternalSilence: true,
    });

    const after = probeAudio(audioPath);
    assert.equal(after.sampleRate, 44100, 'Must output 44100Hz');
    assert.equal(after.channels, 2, 'Must output Stereo');
    assert.ok(
      stretchRes.appliedSpeed <= HARD_MAX_AUTO_STRETCH_SPEED,
      `appliedSpeed must stay <= ${HARD_MAX_AUTO_STRETCH_SPEED}x, got ${stretchRes.appliedSpeed}x`
    );
    assert.ok(
      after.duration <= 1.85 && after.duration < before.duration - 0.50,
      `Expected internal pause compaction + clean stretch to shrink 2.4s -> <=1.85s, got ${after.duration}s`
    );
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('5. E2E POST /api/audio/autofit-speed fits overflowing #35 cleanly before #36 on VOICE 1 with ?t= cache-busting', async (t) => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', audioRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const seriesId = `series_test_autofit_clean_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', 'ep_1', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  t.after(() => {
    server.close();
    try { fs.rmSync(seriesDir, { recursive: true, force: true }); } catch (_) {}
  });

  const p34 = path.join(epAudioDir, 'seg_34.mp3');
  const p35 = path.join(epAudioDir, 'seg_35.mp3');
  const p36 = path.join(epAudioDir, 'seg_36.mp3');
  createMp3WithMidSilence(p34, { part1Sec: 0.7, midSilenceSec: 0.05, part2Sec: 0.7 });
  // #35 has a 0.65s mid pause + speech (~2.85s total) in a 2.0s slot (51.0..53.0), colliding into #36 at 53.0!
  createMp3WithMidSilence(p35, { part1Sec: 1.1, midSilenceSec: 0.65, part2Sec: 1.1 });
  createMp3WithMidSilence(p36, { part1Sec: 0.6, midSilenceSec: 0.05, part2Sec: 0.6 });

  const d34 = probeAudio(p34).duration;
  const d35 = probeAudio(p35).duration;
  const d36 = probeAudio(p36).duration;

  const seriesMeta = {
    id: seriesId,
    title: 'AutoFit Clean E2E',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        audioOutdated: true,
        scriptData: {
          segments: [
            {
              id: 34,
              startSec: 47.0,
              endSec: 48.6,
              audioStartSec: 47.0,
              audioEndSec: parseFloat((47.0 + d34).toFixed(2)),
              audioDurationSec: d34,
              audioPath: p34,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_34.mp3?t=1000`,
              khmer: 'ឃ្លាទី ៣៤',
              trackRow: 0,
            },
            {
              id: 35,
              startSec: 51.0,
              endSec: 53.0,
              audioStartSec: 51.0,
              audioEndSec: parseFloat((51.0 + d35).toFixed(2)),
              audioDurationSec: d35,
              audioPath: p35,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_35.mp3?t=1000`,
              khmer: 'ឃ្លាទី ៣៥ វែងលើសជាន់គ្នា',
              audioTrimmed: true,
              trackRow: 0,
            },
            {
              id: 36,
              startSec: 53.0,
              endSec: 54.6,
              audioStartSec: 53.0,
              audioEndSec: parseFloat((53.0 + d36).toFixed(2)),
              audioDurationSec: d36,
              audioPath: p36,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_36.mp3?t=1000`,
              khmer: 'ឃ្លាទី ៣៦',
              trackRow: 1,
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesMeta, null, 2), 'utf8');

  const res = await fetch(`${baseUrl}/audio/autofit-speed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seriesId, episodeId: 'ep_1', maxSpeed: 1.20 }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.equal(data.fittedCount, 1);
  assert.equal(data.remainingOverlapsCount, 0, 'Must leave ZERO overlaps after Auto-Fit');
  assert.match(String(data.fullAudioUrl || ''), /ep_1_narration_khmer\.mp3\?t=\d+/);

  const s35 = data.segments[1];
  const s36 = data.segments[2];
  assert.ok(s35.audioEndSec <= s36.audioStartSec - 0.04, `#35 (${s35.audioEndSec}) must finish cleanly before #36 (${s36.audioStartSec})`);
  assert.equal(s35.trackRow, 0);
  assert.equal(s36.trackRow, 0, '#36 must snap back to VOICE 1');
  assert.equal(s35.audioTrimmed, false);
  assert.equal(s35.audioOverrun, false);
  assert.ok(!s35.audioUrl.endsWith('?t=1000'), `#35 audioUrl must get fresh cache-busting ?t=, got ${s35.audioUrl}`);
  assert.ok(s35.appliedSpeed <= 1.20, `Speed must stay <= 1.20x, got ${s35.appliedSpeed}`);

  // Verify persisted episode sidecar storage matches
  const ep = await readEpisodeMetadataAsync(seriesId, 'ep_1');
  assert.ok(ep, 'Persisted episode must exist in split sidecar storage');
  assert.equal(ep.audioOutdated, false);
  assert.equal(ep.fullAudioUrl, data.fullAudioUrl);
  assert.equal(ep.scriptData.segments[1].audioUrl, s35.audioUrl);
  assert.equal(ep.scriptData.segments[2].trackRow, 0);
});

test('6. E2E POST /api/audio/autofit-speed raises cap to 2.0x, clears warnings when fitted, and keeps audioOverrun ONLY if still overflowing at 2.0x', async (t) => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', audioRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const seriesId = `series_test_autofit_2x_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', 'ep_1', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  t.after(() => {
    server.close();
    try { fs.rmSync(seriesDir, { recursive: true, force: true }); } catch (_) {}
  });

  const p32 = path.join(epAudioDir, 'seg_32.mp3');
  const p33 = path.join(epAudioDir, 'seg_33.mp3');
  const p34 = path.join(epAudioDir, 'seg_34.mp3');
  // #32: ~3.2s speech in a 2.0s slot before #33 (needs ~1.64x -> fits cleanly <= 1.95s)
  createMp3WithMidSilence(p32, { part1Sec: 1.55, midSilenceSec: 0.05, part2Sec: 1.60 });
  // #33: ~4.6s speech in a 1.5s slot before #34 (even at 2.0x -> ~2.3s > 1.45s -> keeps audioOverrun = true)
  createMp3WithMidSilence(p33, { part1Sec: 2.25, midSilenceSec: 0.05, part2Sec: 2.30 });
  createMp3WithMidSilence(p34, { part1Sec: 0.50, midSilenceSec: 0.05, part2Sec: 0.50 });

  const d32 = probeAudio(p32).duration;
  const d33 = probeAudio(p33).duration;
  const d34 = probeAudio(p34).duration;

  const seriesMeta = {
    id: seriesId,
    title: 'AutoFit 2x Cap E2E',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        scriptData: {
          segments: [
            {
              id: 32,
              startSec: 50.0,
              endSec: 52.0,
              audioStartSec: 50.0,
              audioEndSec: 52.0,
              audioDurationSec: d32,
              audioPath: p32,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_32.mp3?t=1000`,
              khmer: 'ឃ្លាទី ៣២ វែង',
              audioOverrun: true,
              overrunRatio: 0.35,
              trackRow: 0,
            },
            {
              id: 33,
              startSec: 52.0,
              endSec: 53.5,
              audioStartSec: 52.0,
              audioEndSec: 53.5,
              audioDurationSec: d33,
              audioPath: p33,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_33.mp3?t=1000`,
              khmer: 'ឃ្លាទី ៣៣ វែងខ្លាំងលើស ២ដង',
              audioOverrun: true,
              trackRow: 0,
            },
            {
              id: 34,
              startSec: 53.5,
              endSec: 54.8,
              audioStartSec: 53.5,
              audioEndSec: parseFloat((53.5 + d34).toFixed(2)),
              audioDurationSec: d34,
              audioPath: p34,
              audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_34.mp3?t=1000`,
              khmer: 'ឃ្លាទី ៣៤',
              trackRow: 0,
            },
          ],
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesMeta, null, 2), 'utf8');

  const res = await fetch(`${baseUrl}/audio/autofit-speed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seriesId, episodeId: 'ep_1', targetSegmentIds: [32, 33] }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.equal(data.fittedCount, 2);

  const s32 = data.segments[0];
  const s33 = data.segments[1];
  const s34 = data.segments[2];

  // #32 had availableSlot = 1.95s, needed > 1.5x -> fitted <= 1.95s, zero overlap with #33, warning cleared!
  assert.ok(s32.appliedSpeed >= 1.50 && s32.appliedSpeed <= 2.0, `Expected #32 appliedSpeed in [1.50, 2.0], got ${s32.appliedSpeed}`);
  assert.ok(s32.audioDurationSec <= 1.96, `Expected #32 effective duration <= 1.96s, got ${s32.audioDurationSec}`);
  assert.ok(s32.audioEndSec <= s33.audioStartSec - 0.04, `#32 (${s32.audioEndSec}) must not overlap #33 (${s33.audioStartSec})`);
  assert.equal(s32.audioOverrun, false, '#32 audioOverrun must clear once fitted <= availableSlot');
  assert.equal(s32.overrunRatio, undefined, '#32 overrunRatio must be deleted');

  // #33 still overflows 1.45s even at 2.0x -> capped at 2.0x and keeps audioOverrun = true
  assert.equal(s33.appliedSpeed, 2.0, `Expected #33 capped at 2.0x, got ${s33.appliedSpeed}`);
  assert.ok(s33.audioEndSec > s34.audioStartSec, '#33 still overflows #34 even at 2.0x');
  assert.equal(s33.audioOverrun, true, '#33 must keep audioOverrun = true when still overflowing at 2.0x');
});
