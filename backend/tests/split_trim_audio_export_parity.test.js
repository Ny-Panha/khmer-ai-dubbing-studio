const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  FFMPEG_PATH,
  buildSegmentMixFilterChain,
  buildDynamicDuckingFilter,
  createSynchronizedNarrationAudio,
  renderDubbedVideoWithDucking,
} = require('../services/ffmpegService');
const { preserveSegmentAudioFromDisk } = require('../services/episode/episodeAudioPreserve');
const { mergeSyncedSegmentFields } = require('../routes/audio/audioWaveformAndSyncRoutes');

function hasFfmpegBinary() {
  try {
    execFileSync(FFMPEG_PATH || 'ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Measure RMS amplitude and zero-crossing-estimated dominant frequency (Hz)
 * for a time window [startSec, endSec] of a 44100 Hz mono s16le PCM buffer.
 */
function analyzePcmWindow(pcmBuf, sampleRate, startSec, endSec) {
  const totalSamples = Math.floor(pcmBuf.length / 2);
  const startIdx = Math.max(0, Math.min(totalSamples, Math.floor(startSec * sampleRate)));
  const endIdx = Math.max(startIdx, Math.min(totalSamples, Math.floor(endSec * sampleRate)));
  const count = endIdx - startIdx;
  if (count < 10) return { rms: 0, freqHz: 0 };

  let sumSq = 0;
  let crossings = 0;
  let prev = pcmBuf.readInt16LE(startIdx * 2);
  for (let i = startIdx + 1; i < endIdx; i++) {
    const cur = pcmBuf.readInt16LE(i * 2);
    const norm = cur / 32768;
    sumSq += norm * norm;
    if ((prev < 0 && cur >= 0) || (prev >= 0 && cur < 0)) {
      crossings += 1;
    }
    prev = cur;
  }
  const rms = Math.sqrt(sumSq / count);
  const durSec = count / sampleRate;
  const freqHz = (crossings / 2) / durSec;
  return { rms, freqHz };
}

function decodeToMonoPcm44100(mediaPath) {
  return execFileSync(
    FFMPEG_PATH || 'ffmpeg',
    ['-v', 'error', '-i', mediaPath, '-ac', '1', '-ar', '44100', '-f', 's16le', 'pipe:1'],
    { maxBuffer: 32 * 1024 * 1024 }
  );
}

test('buildSegmentMixFilterChain preserves audioOffset >= slice dur on uneven split right-half', () => {
  // 3.4s source file split at 2.0s -> right half has audioOffset=2.0, durSec=1.4
  const filterWithProbed = buildSegmentMixFilterChain({
    startSec: 28.6,
    durSec: 1.4,
    audioOffset: 2.0,
    audioTrimmed: true,
    userTrimmed: true,
    _probedFileDur: 3.4,
  }, null, 28600);
  assert.match(filterWithProbed, /atrim=start=2:duration=1\.4/, `Expected audioOffset=2 preserved, got: ${filterWithProbed}`);

  // When source file duration is unknown, keep Math.max(0, rawOffset) instead of clobbering against slice dur
  const filterUnknownFileDur = buildSegmentMixFilterChain({
    startSec: 28.6,
    durSec: 1.4,
    audioOffset: 2.0,
    userTrimmed: true,
  }, null, 28600);
  assert.match(filterUnknownFileDur, /atrim=start=2:duration=1\.4/, `Expected audioOffset=2 preserved when file dur unknown, got: ${filterUnknownFileDur}`);

  // When audioFileDurationSec is provided and rawOffset < audioFileDurationSec, keep offset
  const filterWithMetaFileDur = buildSegmentMixFilterChain({
    startSec: 28.6,
    durSec: 1.4,
    audioOffset: 2.0,
    audioTrimmed: true,
    audioFileDurationSec: 3.4,
  }, null, 28600);
  assert.match(filterWithMetaFileDur, /atrim=start=2:duration=1\.4/, `Expected audioOffset=2 preserved with audioFileDurationSec=3.4, got: ${filterWithMetaFileDur}`);

  // Corrupt/overshot offset >= real source file duration still guards safely to 0
  const filterOvershot = buildSegmentMixFilterChain({
    startSec: 28.6,
    durSec: 1.4,
    audioOffset: 3.6,
    audioTrimmed: true,
    _probedFileDur: 3.4,
  }, null, 28600);
  assert.match(filterOvershot, /atrim=start=0:duration=1\.4/, `Expected overshot offset >= 3.4 reset to 0, got: ${filterOvershot}`);
});

test('buildDynamicDuckingFilter prefers audioStartSec and trimmed audioEndSec - audioStartSec window', () => {
  const filter = buildDynamicDuckingFilter([
    {
      startSec: 1.0,
      startSeconds: 1.0,
      audioStartSec: 4.5,
      audioEndSec: 5.9,
      userTrimmed: true,
      duration: 3.4,
    },
  ], 0.25, 1.0);

  // Window should be [4.5 - 0.1, 4.5 + 1.4 + 0.1] = [4.40, 6.00]
  assert.match(filter, /between\(t,4\.40,6\.00\)/, `Expected ducking window around audioStartSec 4.40..6.00, got: ${filter}`);
  assert.match(filter, /0\.25,1\.00/, `Expected BGM ducking volume 0.25/1.00, got: ${filter}`);
});

test('preserveSegmentAudioFromDisk does not mark split/trimmed slice as audioOutdated', () => {
  const diskSegments = [
    {
      id: 11,
      _uid: 'seg_11',
      khmer: 'សួស្តី បងប្រុស តើសុខសប្បាយទេ?',
      audioUrl: '/uploads/projects/p1/episodes/ep1/seg_11.mp3',
      audioGenerated: true,
      ttsStatus: 'ready',
      audioOutdated: false,
    },
    {
      id: 15,
      _uid: 'seg_15',
      khmer: 'ខ្ញុំទៅផ្ទះហើយ',
      audioUrl: '/uploads/projects/p1/episodes/ep1/seg_15.mp3',
      audioGenerated: true,
      ttsStatus: 'ready',
      audioOutdated: false,
    },
  ];

  const incomingSegments = [
    // Split left-half matching disk #11 by id & same audioUrl, trimmed portion of text
    {
      id: 11,
      _uid: 'seg_11_a',
      khmer: 'សួស្តី បងប្រុស',
      audioUrl: '/uploads/projects/p1/episodes/ep1/seg_11.mp3',
      audioTrimmed: true,
      userTrimmed: true,
      audioGenerated: true,
      ttsStatus: 'ready',
      audioOutdated: false,
    },
    // Untrimmed segment with genuine text edit -> MUST still become outdated
    {
      id: 15,
      _uid: 'seg_15',
      khmer: 'ខ្ញុំទៅផ្សារវិញ',
      audioUrl: '/uploads/projects/p1/episodes/ep1/seg_15.mp3',
      audioTrimmed: false,
      userTrimmed: false,
      audioGenerated: true,
      ttsStatus: 'ready',
      audioOutdated: false,
    },
  ];

  const result = preserveSegmentAudioFromDisk(incomingSegments, diskSegments);
  assert.equal(result[0].audioOutdated, false, 'Split left-half slice must NOT be marked audioOutdated');
  assert.equal(result[0].audioGenerated, true, 'Split left-half slice must keep audioGenerated=true');
  assert.equal(result[0].ttsStatus, 'ready', 'Split left-half slice must keep ttsStatus=ready');

  assert.equal(result[1].audioOutdated, true, 'Untrimmed edited segment must still be marked audioOutdated');
  assert.equal(result[1].audioGenerated, false);
  assert.equal(result[1].ttsStatus, 'outdated');

  // Trimmed segment whose text was rewritten to unrelated text -> MUST still become outdated
  const rewrittenTrimmed = preserveSegmentAudioFromDisk([
    {
      id: 11,
      khmer: 'អរគុណច្រើនណាស់',
      audioUrl: '/uploads/projects/p1/episodes/ep1/seg_11.mp3',
      audioTrimmed: true,
      userTrimmed: true,
      audioGenerated: true,
      ttsStatus: 'ready',
      audioOutdated: false,
    },
  ], diskSegments);
  assert.equal(rewrittenTrimmed[0].audioOutdated, true, 'Rewritten trimmed segment with non-substring text must be marked audioOutdated');
});

test('mergeSyncedSegmentFields preserves audioOffset, audioTrimStartSec, audioTrimEndSec, and renderedEnd', () => {
  const existing = {
    id: 12,
    audioStartSec: 28.6,
    audioEndSec: 30.0,
    audioOffset: 1.5,
    audioTrimStartSec: 0.2,
    audioTrimEndSec: 3.1,
    renderedEnd: 29.8,
  };

  const mergedUpdated = mergeSyncedSegmentFields(existing, {
    id: 12,
    audioStartSec: 28.6,
    audioEndSec: 30.0,
    audioOffset: 2.0,
    audioTrimStartSec: 0.4,
    audioTrimEndSec: 3.4,
    renderedEnd: 30.0,
    audioTrimmed: true,
    userTrimmed: true,
  });

  assert.equal(mergedUpdated.audioOffset, 2.0);
  assert.equal(mergedUpdated.audioTrimStartSec, 0.4);
  assert.equal(mergedUpdated.audioTrimEndSec, 3.4);
  assert.equal(mergedUpdated.renderedEnd, 30.0);

  // When omitted on updated, falls back to existing values
  const mergedFallback = mergeSyncedSegmentFields(existing, {
    id: 12,
    audioStartSec: 28.6,
    audioTrimmed: true,
  });
  assert.equal(mergedFallback.audioOffset, 1.5);
  assert.equal(mergedFallback.audioTrimStartSec, 0.2);
  assert.equal(mergedFallback.audioTrimEndSec, 3.1);
  assert.equal(mergedFallback.renderedEnd, 29.8);
});

test('Real FFmpeg PCM: uneven split right-half exports exact right-half audio in createSynchronizedNarrationAudio and renderDubbedVideoWithDucking', async (t) => {
  if (!hasFfmpegBinary()) {
    t.skip('ffmpeg binary not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'split_export_parity_'));
  try {
    // Generate a 3.4s dual-tone source clip:
    // [0.0s..2.0s] = 300 Hz sine (left half), [2.0s..3.4s] = 1200 Hz sine (right half)
    const dualTonePath = path.join(tmpDir, 'dual_tone_3_4s.wav');
    execFileSync(FFMPEG_PATH || 'ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=44100:duration=2.0',
      '-f', 'lavfi', '-i', 'sine=frequency=1200:sample_rate=44100:duration=1.4',
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[out]',
      '-map', '[out]',
      '-ac', '2', '-ar', '44100',
      dualTonePath,
    ], { stdio: 'ignore' });

    // 1) createSynchronizedNarrationAudio — single-segment path (audioOffset=2.0 >= slice dur=1.4)
    const singleOutPath = path.join(tmpDir, 'single_right_half.wav');
    await createSynchronizedNarrationAudio([
      {
        id: 12,
        audioPath: dualTonePath,
        audioStartSec: 0,
        audioEndSec: 1.4,
        audioDurationSec: 1.4,
        audioOffset: 2.0,
        userTrimmed: true,
      },
    ], singleOutPath);

    const singlePcm = decodeToMonoPcm44100(singleOutPath);
    const singleStats = analyzePcmWindow(singlePcm, 44100, 0.25, 1.15);
    assert.ok(singleStats.rms > 0.05, `Single-segment right-half should be audible, rms=${singleStats.rms}`);
    assert.ok(
      singleStats.freqHz > 950 && singleStats.freqHz < 1450,
      `Single-segment right-half must play ~1200 Hz (offset=2.0s), got ${singleStats.freqHz.toFixed(1)} Hz`
    );

    // 2) createSynchronizedNarrationAudio — multi-segment path (left half + uneven right half)
    const multiOutPath = path.join(tmpDir, 'multi_split.wav');
    await createSynchronizedNarrationAudio([
      {
        id: 11,
        audioPath: dualTonePath,
        audioStartSec: 0.0,
        audioEndSec: 2.0,
        audioDurationSec: 2.0,
        audioOffset: 0.0,
        audioTrimmed: true,
        userTrimmed: true,
      },
      {
        id: 12,
        audioPath: dualTonePath,
        audioStartSec: 2.5,
        audioEndSec: 3.9,
        audioDurationSec: 1.4,
        audioOffset: 2.0,
        audioTrimmed: true,
        userTrimmed: true,
      },
    ], multiOutPath);

    const multiPcm = decodeToMonoPcm44100(multiOutPath);
    const leftStats = analyzePcmWindow(multiPcm, 44100, 0.4, 1.5);
    const rightStats = analyzePcmWindow(multiPcm, 44100, 2.8, 3.6);
    assert.ok(
      leftStats.freqHz > 200 && leftStats.freqHz < 450,
      `Multi-segment left half must play ~300 Hz, got ${leftStats.freqHz.toFixed(1)} Hz`
    );
    assert.ok(
      rightStats.freqHz > 950 && rightStats.freqHz < 1450,
      `Multi-segment right half must play ~1200 Hz (offset=2.0s), got ${rightStats.freqHz.toFixed(1)} Hz`
    );

    // 3) renderDubbedVideoWithDucking — fallback multi-segment path (no masterAudioPath)
    // Also verifies audioStartSec (1.0s) is preferred over startSec (0.2s)
    const inputVideoPath = path.join(tmpDir, 'input_4s.mp4');
    execFileSync(FFMPEG_PATH || 'ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=4.0:r=24',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=4.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      inputVideoPath,
    ], { stdio: 'ignore' });

    const renderedVideoPath = path.join(tmpDir, 'rendered_fallback.mp4');
    await renderDubbedVideoWithDucking({
      inputVideoPath,
      outputVideoPath: renderedVideoPath,
      segments: [
        {
          id: 12,
          audioPath: dualTonePath,
          startSec: 0.2,
          endSec: 1.6,
          audioStartSec: 1.0,
          audioEndSec: 2.4,
          audioDurationSec: 1.4,
          audioOffset: 2.0,
          userTrimmed: true,
        },
      ],
      soundMode: 'replace',
      bgVolume: 0,
      khmerVolume: 1.0,
      burnSubtitles: false,
      expectedDurationSec: 4.0,
    });

    const renderedPcm = decodeToMonoPcm44100(renderedVideoPath);
    const preAudioStats = analyzePcmWindow(renderedPcm, 44100, 0.25, 0.75);
    const shiftedRightStats = analyzePcmWindow(renderedPcm, 44100, 1.3, 2.1);
    assert.ok(
      preAudioStats.rms < 0.01,
      `Fallback export should honor audioStartSec=1.0s (quiet at 0.25..0.75s), got rms=${preAudioStats.rms}`
    );
    assert.ok(
      shiftedRightStats.rms > 0.05,
      `Fallback export right-half should be audible at 1.3..2.1s, rms=${shiftedRightStats.rms}`
    );
    assert.ok(
      shiftedRightStats.freqHz > 950 && shiftedRightStats.freqHz < 1450,
      `Fallback export right-half must play ~1200 Hz (offset=2.0s), got ${shiftedRightStats.freqHz.toFixed(1)} Hz`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
