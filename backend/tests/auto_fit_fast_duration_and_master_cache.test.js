'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ensureProjectDirs,
  } = require('../utils/pathUtils');
const { computeMasterAudioSignature } = require('../services/ttsService');
const { probeSingleAutoFitItem } = require('../routes/audio/audioAutoFitHandler');
const {
  resyncAutoFitMasterNarration,
  scheduleBackgroundAutoFitMasterNarration,
} = require('../routes/audio/audioAutoFitPersistence');
const { awaitPendingBatchMasterSync } = require('../routes/audio/ttsBatchPersistence');

function makeMpeg1Layer3Frames(count) {
  const frames = [];
  const bitrateKbps = 128;
  const sampleRate = 44100;
  const frameLength = Math.floor(144000 * bitrateKbps / sampleRate);
  for (let i = 0; i < count; i++) {
    const frame = Buffer.alloc(frameLength);
    Buffer.from([0xff, 0xfb, 0x90, 0x64]).copy(frame);
    frames.push(frame);
  }
  return Buffer.concat(frames);
}

test('Auto-Fit probes MP3 frames without ffprobe and falls back for other or invalid formats', async () => {
  const seriesId = `autofit_fast_probe_${Date.now()}`;
  const { seriesDir, audioDir } = ensureProjectDirs(seriesId, 'ep_1', seriesId);
  const mp3Path = path.join(audioDir, 'voice.mp3');
  const rawMp3Path = path.join(audioDir, 'voice_raw.mp3');
  const wavPath = path.join(audioDir, 'voice.wav');
  const invalidMp3Path = path.join(audioDir, 'invalid.mp3');
  try {
    fs.writeFileSync(mp3Path, makeMpeg1Layer3Frames(10));
    fs.writeFileSync(rawMp3Path, makeMpeg1Layer3Frames(12));
    fs.writeFileSync(wavPath, Buffer.alloc(512));
    fs.writeFileSync(invalidMp3Path, Buffer.alloc(512, 0x41));

    let ffprobeCalls = 0;
    const probeDuration = async () => {
      ffprobeCalls += 1;
      return 1.25;
    };
    const allowedPath = () => true;
    const mp3Timing = await probeSingleAutoFitItem({
      seg: {},
      resolvedAudio: mp3Path,
      slotDur: 1,
    }, allowedPath, probeDuration);
    assert.ok(Math.abs(mp3Timing.fileDur - (10 * 1152 / 44100)) < 0.001);
    assert.equal(ffprobeCalls, 0, 'Valid MP3 should use the pure-JS parser');

    const restoredTiming = await probeSingleAutoFitItem({
      seg: { audioFileSpeed: 1.5, rawAudioPath: rawMp3Path },
      resolvedAudio: mp3Path,
      slotDur: 1,
    }, allowedPath, probeDuration);
    assert.equal(restoredTiming.restoredRawAudio, false);
    assert.deepEqual(fs.readFileSync(mp3Path), makeMpeg1Layer3Frames(10));
    assert.equal(restoredTiming.fileSpeed, 1.5);
    assert.ok(Math.abs(restoredTiming.fileDur - (10 * 1152 / 44100)) < 0.001);
    assert.equal(ffprobeCalls, 0, 'Baked-speed probe should also use the pure-JS parser');

    await probeSingleAutoFitItem({
      seg: {},
      resolvedAudio: wavPath,
      slotDur: 1,
    }, allowedPath, probeDuration);
    assert.equal(ffprobeCalls, 1, 'Non-MP3 audio should use the normal duration probe');

    await probeSingleAutoFitItem({
      seg: {},
      resolvedAudio: invalidMp3Path,
      slotDur: 1,
    }, allowedPath, probeDuration);
    assert.equal(ffprobeCalls, 2, 'Invalid MP3 should fall back to the normal duration probe');
  } finally {
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('Auto-Fit master narration is reused when its signature matches', async () => {
  const seriesId = `autofit_master_cache_${Date.now()}`;
  const episodeId = 'ep_1';
  const { seriesDir, audioDir } = ensureProjectDirs(seriesId, episodeId, seriesId);
  const clipPath = path.join(audioDir, 'voice.mp3');
  const segment = {
    id: 'segment_1',
    chineseText: '你好',
    khmerTranslatedText: 'សួស្តី',
    audioPath: clipPath,
    audioStartSec: 1,
    startSec: 1,
    endSec: 2,
    audioEndSec: 2,
    audioDurationSec: 1,
    finalAudioDuration: 1,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
  };
  fs.writeFileSync(clipPath, Buffer.alloc(512, 0x55));
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
    id: seriesId,
    title: 'Auto-Fit signature cache test',
    episodes: [{ id: episodeId, scriptData: { segments: [segment] } }],
  }));
  let stitchCalls = 0;
  const fakeStitch = async (_segments, targetPath) => {
    stitchCalls += 1;
    fs.writeFileSync(targetPath, Buffer.alloc(512, 0x33));
  };

  try {
    const firstAudioUrl = await resyncAutoFitMasterNarration(seriesId, episodeId, [segment], 'fit-1', `${seriesId}:${episodeId}`, fakeStitch);
    const masterPath = path.join(audioDir, `${episodeId}_narration_khmer.mp3`);
    assert.ok(firstAudioUrl, 'Expected Auto-Fit master narration URL');
    assert.ok(masterPath && fs.existsSync(masterPath));
    assert.equal(fs.statSync(masterPath).size, 512);

    const sameSignature = computeMasterAudioSignature([{
      ...segment,
      audioPath: clipPath,
    }]);
    assert.ok(sameSignature, 'Expected a stable master audio signature');
    assert.equal(fs.readFileSync(`${masterPath}.sig`, 'utf8'), sameSignature);

    await resyncAutoFitMasterNarration(seriesId, episodeId, [segment], 'fit-2', `${seriesId}:${episodeId}`, fakeStitch);
    assert.equal(stitchCalls, 1, 'Matching master signature should skip the FFmpeg stitch');
  } finally {
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('Background Auto-Fit master narration returns immediately, coalesces rapid retries, and awaits cleanly via awaitPendingBatchMasterSync', async () => {
  const seriesId = `autofit_bg_coalesce_${Date.now()}`;
  const episodeId = 'ep_1';
  const { seriesDir, audioDir } = ensureProjectDirs(seriesId, episodeId, seriesId);
  const clipPath = path.join(audioDir, 'voice.mp3');
  const segment = {
    id: 'segment_1',
    chineseText: '你好',
    khmerTranslatedText: 'សួស្តី',
    audioPath: clipPath,
    audioStartSec: 1,
    startSec: 1,
    endSec: 2,
    audioEndSec: 2,
    audioDurationSec: 1,
    finalAudioDuration: 1,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
  };
  fs.writeFileSync(clipPath, makeMpeg1Layer3Frames(10));
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
    id: seriesId,
    title: 'Auto-Fit background coalesce test',
    episodes: [{ id: episodeId, scriptData: { segments: [segment] } }],
  }));

  let activeStitchCount = 0;
  let maxConcurrentStitches = 0;
  let stitchCalls = 0;
  const slowFakeStitch = async (_segments, targetPath) => {
    stitchCalls += 1;
    activeStitchCount += 1;
    maxConcurrentStitches = Math.max(maxConcurrentStitches, activeStitchCount);
    await new Promise((resolve) => setTimeout(resolve, 60));
    fs.writeFileSync(targetPath, Buffer.alloc(512, 0x44));
    activeStitchCount -= 1;
  };

  try {
    const first = scheduleBackgroundAutoFitMasterNarration(seriesId, episodeId, [segment], 'bg-1', `${seriesId}:${episodeId}`, slowFakeStitch);
    const second = scheduleBackgroundAutoFitMasterNarration(seriesId, episodeId, [{ ...segment, speed: 1.2 }], 'bg-2', `${seriesId}:${episodeId}`, slowFakeStitch);
    const third = scheduleBackgroundAutoFitMasterNarration(seriesId, episodeId, [{ ...segment, speed: 1.3 }], 'bg-3', `${seriesId}:${episodeId}`, slowFakeStitch);

    assert.equal(first.backgroundPending, true);
    assert.equal(second.backgroundPending, true);
    assert.equal(third.backgroundPending, true);
    assert.ok(third.fullAudioUrl);

    await awaitPendingBatchMasterSync(seriesId, episodeId);

    assert.equal(maxConcurrentStitches, 1, 'Same-episode background master syncs must never run concurrently');
    assert.ok(stitchCalls <= 2, `Expected stale middle retry to be coalesced (<= 2 calls), got ${stitchCalls}`);
    const masterPath = path.join(audioDir, `${episodeId}_narration_khmer.mp3`);
    assert.ok(fs.existsSync(masterPath), 'Master narration MP3 should exist after awaitPendingBatchMasterSync');
  } finally {
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});
