const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const audioRoutes = require('../routes/audioRoutes');
const { getMediaDuration } = require('../services/ffmpegService');
const {
  buildSegmentMixFilterChain,
  resolveSegmentRelativeAtempoFactor,
} = require('../services/ffmpeg/ffmpegAudioMixAndDucking');
const { uploadsDir, ensureProjectDirs } = require('../utils/pathUtils');
const { getSeriesMetadata, updateSeriesMetadata } = require('../services/episodeService');

function createSineWaveWav(durationSec = 2) {
  const sampleRate = 44100;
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
    wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 9000), 44 + i * 2);
  }
  return wav;
}

test('segment speed endpoint stretches one existing clip and marks only the master narration outdated', async () => {
  const seriesId = `speed_edit_${Date.now()}`;
  const episodeId = 'ep_speed_test';
  const { audioDir } = ensureProjectDirs(seriesId, episodeId, seriesId);
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  const audioPath = path.join(audioDir, 'clip_source.wav');
  fs.writeFileSync(audioPath, createSineWaveWav());
  const originalDuration = await getMediaDuration(audioPath);
  const segment = {
    id: 'clip-17',
    _uid: 'clip-17-uid',
    khmer: 'សំឡេងសាកល្បង',
    audioPath,
    rawAudioPath: audioPath,
    audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/clip_source.wav`,
    audioDurationSec: originalDuration,
    finalAudioDuration: originalDuration,
    naturalAudioDuration: originalDuration,
    rawAudioDurationSec: originalDuration,
    audioFileSpeed: 1,
    appliedSpeed: 1,
    audioStartSec: 2,
    startSec: 2,
    endSec: 5,
    trackRow: 0,
    userShifted: false,
    ttsStatus: 'ready',
    audioEffect: 'none',
    deliveryType: 'out_loud',
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
    id: seriesId,
    episodes: [{
      id: episodeId,
      audioGenerated: true,
      fullAudioUrl: '/uploads/stale-master.mp3',
      fullAudioPath: path.join(audioDir, 'stale-master.mp3'),
      scriptData: { segments: [segment], updatedAt: Date.now() },
    }],
  }));
  try {
    const speedRoute = audioRoutes.stack
      .find((layer) => layer.route?.path === '/audio/segment-speed')
      ?.route.stack[0].handle;
    assert.equal(typeof speedRoute, 'function');
    const response = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        this.data = data;
        return this;
      },
    };
    const speedRequest = speedRoute({
      body: { seriesId, episodeId, segmentId: segment.id, segmentUid: segment._uid, speed: 2 },
    }, response);
    updateSeriesMetadata(seriesId, (series) => {
      const currentEpisode = series.episodes.find((item) => item.id === episodeId);
      const currentSegment = currentEpisode.scriptData.segments[0];
      Object.assign(currentSegment, {
        startSec: 20,
        endSec: 23,
        audioStartSec: 20,
        audioEndSec: 23,
        trackRow: 2,
        userShifted: true,
        ttsStatus: 'warning',
      });
      return true;
    });
    await speedRequest;

    assert.equal(response.statusCode, 200);
    assert.equal(response.data.success, true);
    assert.equal(response.data.segment.appliedSpeed, 2);
    assert.equal(response.data.segment.audioFileSpeed, 2);
    assert.ok(Math.abs(response.data.segment.audioDurationSec - originalDuration / 2) < 0.1);
    assert.ok(fs.existsSync(response.data.segment.audioPath));
    assert.ok(fs.statSync(response.data.segment.audioPath).size > 0, 'retimed audio must be non-empty');
    assert.ok(Math.abs(await getMediaDuration(audioPath) - originalDuration) < 0.02, 'source audio must remain unchanged');

    const savedEpisode = getSeriesMetadata(seriesId, { forceDisk: true })
      .episodes.find((episode) => episode.id === episodeId);
    assert.equal(savedEpisode.audioOutdated, true);
    assert.equal(savedEpisode.fullAudioUrl, null);
    assert.equal(savedEpisode.scriptData.segments[0].audioOutdated, false);
    assert.equal(savedEpisode.scriptData.segments[0].speed, 2);
    assert.equal(savedEpisode.scriptData.segments[0].startSec, 20, 'retiming must not revert a concurrent timeline move');
    assert.equal(savedEpisode.scriptData.segments[0].audioStartSec, 20);
    assert.equal(savedEpisode.scriptData.segments[0].trackRow, 2);
    assert.equal(savedEpisode.scriptData.segments[0].userShifted, true);
    assert.equal(savedEpisode.scriptData.segments[0].ttsStatus, 'warning');
  } finally {
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('metadata-only speed edits preserve source audio and waveform while scaling duration from base speed', async () => {
  const seriesId = `speed_metadata_${Date.now()}`;
  const episodeId = 'ep_speed_metadata_test';
  const { audioDir } = ensureProjectDirs(seriesId, episodeId, seriesId);
  const seriesDir = path.join(uploadsDir, 'projects', seriesId);
  const audioPath = path.join(audioDir, 'clip_source.wav');
  const audioBytes = createSineWaveWav();
  fs.writeFileSync(audioPath, audioBytes);
  const segment = {
    id: 'clip-metadata',
    _uid: 'clip-metadata-uid',
    khmer: 'សំឡេងសាកល្បង',
    audioPath,
    rawAudioPath: audioPath,
    audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/clip_source.wav`,
    audioDurationSec: 2,
    finalAudioDuration: 2,
    baseAudioDurationSec: 2,
    rawAudioDurationSec: 2,
    naturalAudioDuration: 2,
    audioFileDurationSec: 2,
    audioFileSpeed: 1,
    appliedSpeed: 1,
    speed: 1,
    audioStartSec: 0,
    audioEndSec: 2,
    waveformPeaks: [0.1, 0.6, 0.2],
    waveformDuration: 2,
    ttsStatus: 'ready',
  };
  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
    id: seriesId,
    episodes: [{ id: episodeId, scriptData: { segments: [segment] } }],
  }));
  try {
    const speedRoute = audioRoutes.stack
      .find((layer) => layer.route?.path === '/audio/segment-speed')
      ?.route.stack[0].handle;
    assert.equal(typeof speedRoute, 'function');

    const updateSpeed = async (speed) => {
      const response = {
        statusCode: 200,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          this.data = data;
          return this;
        },
      };
      await speedRoute({
        body: {
          seriesId,
          episodeId,
          segmentId: segment.id,
          segmentUid: segment._uid,
          speed,
          metadataOnly: true,
        },
      }, response);
      assert.equal(response.statusCode, 200);
      assert.equal(response.data.success, true);
      return response.data.segment;
    };

    const fastSegment = await updateSpeed(1.5);
    assert.equal(fastSegment.audioPath, audioPath);
    assert.equal(fastSegment.audioUrl, segment.audioUrl);
    assert.equal(fastSegment.audioFileSpeed, 1);
    assert.equal(fastSegment.baseAudioDurationSec, 2);
    assert.ok(Math.abs(fastSegment.finalAudioDuration - (2 / 1.5)) < 0.001);
    assert.deepEqual(fastSegment.waveformPeaks, segment.waveformPeaks);
    assert.equal(fastSegment.waveformDuration, segment.waveformDuration);

    const slowSegment = await updateSpeed(0.75);
    assert.equal(slowSegment.audioPath, audioPath);
    assert.equal(slowSegment.audioFileSpeed, 1);
    assert.ok(Math.abs(slowSegment.finalAudioDuration - (2 / 0.75)) < 0.001);
    assert.deepEqual(fs.readFileSync(audioPath), audioBytes, 'metadata speed changes must not rewrite source audio');
  } finally {
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test('HTML-audio preview maps target speed to source offset and effective clip duration', async () => {
  const {
    computeSegmentAudioSyncTarget,
    getSegmentRelativePlaybackRate,
    getSegmentPlaybackEnginePlan,
  } = await import('../../frontend/src/utils/audioSyncUtils.js');
  const syncTarget = computeSegmentAudioSyncTarget({
    seg: {
      audioStartSec: 1,
      audioDurationSec: 2,
      audioFileDurationSec: 4,
      audioFileSpeed: 1,
      appliedSpeed: 2,
      speed: 2,
    },
    now: 2,
    audioDuration: 4,
    playbackRate: 2,
  });

  assert.equal(syncTarget.expectedOffset, 2);
  assert.equal(syncTarget.effectiveSegEnd, 3);
  assert.equal(syncTarget.inRange, true);

  const originalSegment = { audioFileSpeed: 1, appliedSpeed: 1, speed: 1 };
  const speedEditedSegment = {
    ...originalSegment,
    speed: 1.8,
    userCustomSpeed: true,
    speedPending: true,
  };
  const enginePlan = getSegmentPlaybackEnginePlan([originalSegment, speedEditedSegment], true, true);
  assert.equal(enginePlan.useWebAudio, true);
  assert.deepEqual(enginePlan.webAudioSegments, [originalSegment]);
  assert.deepEqual(enginePlan.htmlAudioSegments, [speedEditedSegment]);
  assert.equal(getSegmentRelativePlaybackRate(speedEditedSegment.speed, speedEditedSegment.audioFileSpeed), 1.8);
});

test('existing-audio speed edits update local state before the TTS regeneration path', () => {
  const hookCode = fs.readFileSync(
    path.join(__dirname, '../../frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js'),
    'utf8'
  );
  const handlerStart = hookCode.indexOf('const handleUpdateSegmentSpeed = async');
  const ttsPathStart = hookCode.indexOf('const currentKhmerText =', handlerStart);
  const existingAudioPath = hookCode.slice(handlerStart, ttsPathStart);

  assert.ok(handlerStart >= 0);
  assert.ok(ttsPathStart > handlerStart);
  assert.match(existingAudioPath, /if \(hasExistingAudio && Number\.isFinite\(numericSpeed\)\)/);
  assert.match(existingAudioPath, /setScriptData\(/);
  assert.match(existingAudioPath, /updateSegmentSpeedApi\(/);
  assert.doesNotMatch(existingAudioPath, /generateSingleSegmentAudio\(/);
  assert.doesNotMatch(existingAudioPath, /textStatus:\s*autoRegen\s*\?\s*'generating'/);
});

test('clip speed control persists metadata without entering a TTS regeneration path', () => {
  const hookCode = fs.readFileSync(
    path.join(__dirname, '../../frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js'),
    'utf8'
  );
  const voiceSettingsCode = fs.readFileSync(
    path.join(__dirname, '../../frontend/src/components/voice/VoiceSettings.jsx'),
    'utf8'
  );
  const handlerStart = hookCode.indexOf('const handleUpdateSegmentSpeed = async');
  const ttsPathStart = hookCode.indexOf('const currentKhmerText =', handlerStart);
  const existingAudioPath = hookCode.slice(handlerStart, ttsPathStart);
  const speedControl = voiceSettingsCode.match(/const handleClipSpeedChange = useCallback\([\s\S]*?\n  \}, \[onUpdateSegmentSpeed/);

  assert.ok(speedControl, 'Clip Inspector speed control handler should exist');
  assert.match(speedControl[0], /onUpdateSegmentSpeed\(segIdOrIndex,\s*newSpeed,\s*false,\s*effectiveIndex\)/);
  assert.match(existingAudioPath, /metadataOnly:\s*true/);
  assert.doesNotMatch(existingAudioPath, /generateSingleSegmentAudio\(/);
  assert.doesNotMatch(existingAudioPath, /delete\s+\w+\.waveform/);
});

test('export mix applies relative atempo to an untouched base-speed source', () => {
  assert.equal(resolveSegmentRelativeAtempoFactor({ speed: 1.5, audioFileSpeed: 1 }), 1.5);
  assert.equal(resolveSegmentRelativeAtempoFactor({ speed: 0.75, audioFileSpeed: 1.5 }), 0.5);

  const filter = buildSegmentMixFilterChain({
    audioOffset: 0,
    audioTrimmed: true,
    durSec: 2,
    speed: 1.5,
    audioFileSpeed: 1,
  });

  assert.match(filter, /atrim=start=0:duration=3/);
  assert.match(filter, /atempo=1\.5000/);
});

test('export mix preserves the full duration of a clip with baked Auto-Fit speed', () => {
  const segment = {
    startSec: 12.5,
    endSec: 13.8,
    audioStartSec: 12.5,
    audioEndSec: 14.75,
    audioDurationSec: 2.25,
    finalAudioDuration: 2.25,
    durSec: 2.25,
    speed: 1,
    appliedSpeed: 1.18,
    audioFileSpeed: 1.18,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
  };

  assert.equal(resolveSegmentRelativeAtempoFactor(segment), 1);
  assert.doesNotMatch(buildSegmentMixFilterChain(segment, null, 12500), /(?:atrim|atempo)=/);
  assert.equal(
    resolveSegmentRelativeAtempoFactor({ ...segment, userCustomSpeed: true }),
    1 / 1.18
  );
});
