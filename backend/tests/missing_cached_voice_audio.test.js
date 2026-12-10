const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const rootDir = path.resolve(__dirname, '../..');

test('Episode hydration clears missing segment audio and cached voice variants', () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'missing-segment-audio-'));
  const seriesId = 'missing_audio_test';
  const seriesDir = path.join(projectsDir, seriesId);
  const missingAudioPath = path.join(
    seriesDir,
    'episodes',
    'ep_1',
    'audio',
    'ep_ep_1_seg_7_km-KH-PisethNeural_voice_deadbeef.mp3'
  );
  const missingAudioUrl = `/uploads/projects/${seriesId}/episodes/ep_1/audio/${path.basename(missingAudioPath)}`;

  try {
    const ep = {
      id: 'ep_1',
      scriptData: {
        segments: [{
          id: 7,
          segmentId: 7,
          khmerText: 'ឃ្លាសាកល្បង',
          voiceId: 'km-KH-PisethNeural',
          audioUrl: missingAudioUrl,
          audioPath: missingAudioPath,
          audioFile: path.basename(missingAudioPath),
          audioFileName: path.basename(missingAudioPath),
          audioGenerated: true,
          ttsStatus: 'ready',
          voiceAudioVariants: {
            'km-KH-PisethNeural': {
              audioUrl: missingAudioUrl,
              audioPath: missingAudioPath,
              audioFile: path.basename(missingAudioPath),
            },
          },
        }],
      },
    };

    const { applySafeDiskHydration } = require('../services/episode/episodeHydration');
    const mutated = applySafeDiskHydration(ep, seriesId, seriesDir, projectsDir);
    const segment = ep.scriptData.segments[0];

    assert.equal(mutated, true);
    assert.equal(segment.audioUrl, null);
    assert.equal(segment.audioPath, null);
    assert.equal(segment.audioFile, null);
    assert.equal(segment.audioFileName, null);
    assert.equal(segment.audioGenerated, false);
    assert.equal(segment.ttsStatus, 'pending');
    assert.equal(segment.audioFileMissing, true);
    assert.deepEqual(segment.voiceAudioVariants, {});
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('Voice-switch cache rejects a missing audio URL instead of treating it as available', async () => {
  const { isCachedVoiceVariantAvailable } = await import(
    pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js')).href
  );
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => {
    assert.equal(options.method, 'HEAD');
    return { ok: false, status: 404 };
  };

  try {
    assert.equal(await isCachedVoiceVariantAvailable({ audioUrl: '/deleted.mp3' }), false);
  } finally {
    global.fetch = originalFetch;
  }
});
