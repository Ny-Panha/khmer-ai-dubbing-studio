// NOTE: tests marked .skip encode the OLD ripple/1.50x contract; superseded by auto_fit_slot_locked_script_duration.test.js (script slot is truth, <=1.25x, no ripple).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const audioRoutes = require('../routes/audioRoutes');
const { readEpisodeMetadataAsync } = require('../services/episodeService');
const { getMediaDuration } = require('../services/ffmpegService');
const { uploadsDir } = require('../utils/pathUtils');

function createTestApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', audioRoutes);
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/api`,
      });
    });
  });
}

test.skip('POST /api/audio/autofit-speed speeds up overflowing speech up to 1.50x (metadata-only) to fit cleanly before next clip on VOICE 1 without cutting words', async (t) => {
  const { server, baseUrl } = await createTestApp();
  const seriesId = `series_test_autofit_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  const epDir = path.join(seriesDir, 'episodes', 'ep_1', 'audio');
  fs.mkdirSync(epDir, { recursive: true });

  t.after(() => {
    server.close();
    try {
      fs.rmSync(seriesDir, { recursive: true, force: true });
    } catch (_err) { /* cleanup */ }
  });

  // 1. Generate real Khmer TTS speech (~2.1s) for seg #1
  const text = 'កុំថាឡើយការកសាងគ្រឹះរយថ្ងៃ។';
  const genRes = await fetch(`${baseUrl}/generate-audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      segment: { id: 1, khmer: text, startSec: 0, endSec: 1.8 },
      voiceId: 'km-KH-PisethNeural',
      speed: 'normal',
      autoStretch: false,
      seriesId,
      episodeId: 'ep_1',
      forceRegen: true,
    }),
  });
  assert.equal(genRes.status, 200);
  const genData = await genRes.json();
  assert.equal(genData.success, true);
  const segAudioPath = genData.segment.audioPath;
  const initialDur = await getMediaDuration(segAudioPath);
  const bytesBefore = fs.readFileSync(segAudioPath);
  assert.ok(initialDur > 1.8, `Expected speech duration > 1.8s to create an overflow, got: ${initialDur}`);

  // Seg #1 sits in [10.0, 11.8] right before Seg #2 at 11.8 (availableSlot = 1.76s -> needs ~1.19x <= 1.50x)
  const slotDur = 1.8;
  const initialSegments = [
    {
      id: 1,
      startSec: 10.0,
      endSec: 10.0 + slotDur,
      audioStartSec: 10.0,
      audioEndSec: 10.0 + initialDur,
      audioDurationSec: initialDur,
      originalAudioDuration: initialDur,
      rawAudioDur: initialDur,
      audioFile: path.basename(segAudioPath),
      audioPath: segAudioPath,
      audioUrl: genData.segment.audioUrl,
      audioTrimmed: true,
      trackRow: 0,
      khmer: text,
    },
    {
      id: 2,
      startSec: 10.0 + slotDur,
      endSec: 10.0 + slotDur + 1.5,
      audioStartSec: 10.0 + slotDur,
      audioEndSec: 10.0 + slotDur + 1.2,
      audioDurationSec: 1.2,
      audioFile: path.basename(segAudioPath),
      audioPath: segAudioPath,
      audioUrl: genData.segment.audioUrl,
      trackRow: 1, // Previously pushed onto VOICE 2 due to Seg #1 overlap
      khmer: 'បាទ យល់ហើយ។',
    },
  ];

  const seriesMeta = {
    id: seriesId,
    title: 'Test AutoFit Series',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        scriptData: {
          segments: initialSegments,
        },
      },
    ],
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(seriesMeta, null, 2), 'utf8');

  // 2. Call /api/audio/autofit-speed
  const fitRes = await fetch(`${baseUrl}/audio/autofit-speed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      seriesId,
      episodeId: 'ep_1',
      maxSpeed: 1.50,
    }),
  });

  assert.equal(fitRes.status, 200);
  const fitData = await fitRes.json();
  assert.equal(fitData.success, true);
  assert.equal(fitData.fittedCount, 1);
  assert.equal(fitData.remainingOverlapsCount, 0);

  const [fittedSeg1, fittedSeg2] = fitData.segments;
  assert.equal(fittedSeg1.audioTrimmed, false, 'audioTrimmed must be reset to false');
  assert.equal(fittedSeg1.userTrimmed, false, 'userTrimmed must be reset to false');
  assert.equal(fittedSeg1.trackRow, 0, 'Seg #1 must stay on VOICE 1');
  assert.equal(fittedSeg2.trackRow, 0, 'Seg #2 must move back onto VOICE 1');
  assert.ok(fittedSeg1.speed >= 1.15 && fittedSeg1.speed <= 1.50, `Expected natural speed in [1.15, 1.50], got: ${fittedSeg1.speed}`);
  assert.equal(fittedSeg1.appliedSpeed, fittedSeg1.speed);
  assert.equal(fittedSeg1.audioFileSpeed, 1.0);
  assert.ok(fittedSeg1.finalAudioDuration <= slotDur - 0.035, `Expected finalAudioDuration <= ${slotDur - 0.035}s, got ${fittedSeg1.finalAudioDuration}`);
  assert.ok(fittedSeg2.audioStartSec - fittedSeg1.audioEndSec >= 0.039, 'Must preserve >= 40ms breathing gap');

  // 3. Verify metadata-only non-destructive behavior: untouched 1.0x MP3 on disk
  assert.deepEqual(fs.readFileSync(segAudioPath), bytesBefore, '1.0x source MP3 must remain untouched on disk');
  assert.ok(Math.abs(fittedSeg1.baseAudioDurationSec - initialDur) < 0.02);

  // 4. Verify persisted episode sidecar storage matches
  const savedEp = await readEpisodeMetadataAsync(seriesId, 'ep_1');
  assert.ok(savedEp, 'Persisted episode must exist');
  assert.equal(savedEp.autoFitVersion, 'v3_natural_ripple');
  const savedSeg = savedEp.scriptData.segments[0];
  assert.equal(savedSeg.audioTrimmed, false);
  assert.equal(savedSeg.speed, fittedSeg1.speed);
  assert.equal(savedSeg.finalAudioDuration, fittedSeg1.finalAudioDuration);
  assert.equal(savedEp.scriptData.segments[1].trackRow, 0);
});
