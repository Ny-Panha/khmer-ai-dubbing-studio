const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSegment, resolveInnerThoughtEffectConfig } = require('../models/segmentModel');
const { createTtsQueue } = require('../services/ttsQueue');
const { parseCsvRows, splitCsvCuesAcrossEpisodes } = require('../utils/csvSubtitleParser');
const { generateKhmerAssSubtitleFile } = require('../services/ffmpeg/ffmpegSubtitleAndOverlayFilters');
const { resumeSrtTranslationJob } = require('../services/srtTranslator/srtTranslatorEngine');
const { normalizeSubtitleSpeechIntervals } = require('../routes/audio/audioSeparationHelpers');

test('Wave 2: createSegment honors voiceOverride and updated gender over stale raw.khmerVoiceId', () => {
  const manualSeg = createSegment({
    id: 1,
    startSec: 0,
    endSec: 2,
    khmerText: 'សួស្តី',
    khmerVoiceId: 'km-KH-PisethNeural',
    voiceOverride: 'km-KH-SreymomNeural',
    userOverridden: true,
    speakerGender: 'FEMALE',
  });
  assert.equal(manualSeg.khmerVoiceId, 'km-KH-SreymomNeural');
  assert.equal(manualSeg.voiceId, 'km-KH-SreymomNeural');

  const autoGenderSeg = createSegment({
    id: 2,
    startSec: 2,
    endSec: 4,
    khmerText: 'សួស្តី',
    khmerVoiceId: 'km-KH-PisethNeural',
    speakerGender: 'FEMALE',
    userOverridden: false,
  });
  assert.equal(autoGenderSeg.khmerVoiceId, 'km-KH-SreymomNeural');
  assert.equal(autoGenderSeg.voiceId, 'km-KH-SreymomNeural');
});

test('Wave 2: resolveInnerThoughtEffectConfig blocks FFmpeg filtergraph injection', () => {
  const cfg = resolveInnerThoughtEffectConfig({
    inGain: 999,
    outGain: -5,
    delays: '35|75,amovie=/etc/passwd',
    decays: '0.2;format=rgb24',
  });
  assert.equal(cfg.inGain, 1.0);
  assert.equal(cfg.outGain, 0.05);
  assert.equal(cfg.delays, '35|75');
  assert.equal(cfg.decays, '0.24|0.12');
});

test('Wave 2: ttsQueue network error throttling drops below 3 down to 1', async () => {
  const snapshots = [];
  const queue = createTtsQueue({
    concurrency: 3,
    maxCap: 3,
    isNetworkError: () => true,
    onTiming: (t) => snapshots.push(t),
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(() => queue.run(async () => { throw new Error('ECONNRESET'); }, { interactive: false }));
  }
  assert.ok(snapshots.length >= 2);
  assert.equal(snapshots[snapshots.length - 1].limit, 1, '2 consecutive network errors must throttle concurrency from 3 -> 1');
});

test('Wave 2: csvSubtitleParser handles spaced quoted timestamps and skips inverted singleLocalMode cues', () => {
  const rows = parseCsvRows('cue, start, end, gender, khmer_text\n1, "00:00:00,166", "00:00:02,500", female, "សួស្តី, អ្នកទាំងអស់គ្នា"');
  assert.equal(rows.length, 2);
  assert.equal(rows[1][1], '00:00:00,166');
  assert.equal(rows[1][4], 'សួស្តី, អ្នកទាំងអស់គ្នា');

  const split = splitCsvCuesAcrossEpisodes(
    [
      { cueIndex: 1, startSec: 10, endSec: 12, text: 'ល្អ' },
      { cueIndex: 2, startSec: 302, endSec: 305, text: 'លើសម៉ោង' },
    ],
    [{ episodeId: 'ep_2', episodeNumber: 2, startSec: 300, endSec: 600, durationSec: 300 }]
  );
  assert.equal(split[0].cues.length, 1);
  assert.ok(split[0].cues[0].endSec > split[0].cues[0].startSec);
});

test('Wave 2: generateKhmerAssSubtitleFile clamps marqueeSpeed DoS and strips ASS injection chars', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave2_ass_'));
  const outAss = path.join(tmpDir, 'test.ass');
  try {
    generateKhmerAssSubtitleFile({
      segments: [{ startSec: 0, endSec: 2, khmerText: 'សួស្តី', speaker: 'Hero\nDialogue: 0,injected' }],
      outputPath: outAss,
      fontName: 'Khmer\nStyle: Evil',
      totalDuration: 3600,
      antiTheft: { enabled: true, marqueeSpeed: '0.0001', marqueeText: 'Test' },
    });
    const content = fs.readFileSync(outAss, 'utf8');
    const marqueeCount = (content.match(/AntiTheftMarquee,,0,0,0,,/g) || []).length;
    assert.ok(marqueeCount <= 2000 && marqueeCount <= 1210, `Expected clamped marquee events, got ${marqueeCount}`);
    assert.equal(content.includes('\nStyle: Evil'), false, 'fontName must not inject new ASS lines');
    assert.equal(content.includes('\nDialogue: 0,injected'), false, 'speakerName must not inject new ASS lines');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2: resumeSrtTranslationJob rejects path traversal jobId', () => {
  assert.throws(
    () => resumeSrtTranslationJob('../outside'),
    (err) => err.status === 400
  );
});

test('Wave 2: normalizeSubtitleSpeechIntervals enforces max length cap', () => {
  const huge = Array.from({ length: 10005 }, (_, i) => ({ startSec: i, endSec: i + 0.5 }));
  assert.throws(() => normalizeSubtitleSpeechIntervals(huge), RangeError);
});
