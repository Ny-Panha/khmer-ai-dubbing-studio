const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const rootDir = path.resolve(__dirname, '../..');
const audioSyncUtilsUrl = pathToFileURL(path.join(rootDir, 'frontend/src/utils/audioSyncUtils.js')).href;
const {
  readEpisodeMetadataAsync,
  syncSeriesMetadataSafely,
} = require('../services/episodeService');

test('Live Preview falls back to fullAudioUrl when only partial segments (e.g. 2/123) have audioUrl', async () => {
  const { getEpisodeAudioPlaybackPlan } = await import(audioSyncUtilsUrl);

  const segments = Array.from({ length: 123 }, (_, i) => ({
    id: i + 1,
    khmer: `ប្រយោគទី ${i + 1}`,
    audioUrl: i < 2 ? `/uploads/projects/s1/episodes/ep_35/audio/seg_${i + 1}.mp3` : null,
    ttsStatus: i < 2 ? 'ready' : 'pending',
  }));

  const plan = getEpisodeAudioPlaybackPlan({
    audioBaked: false,
    segments,
    audioGenerated: false, // Even if stale audioGenerated flag is false, fullAudioUrl is valid
    fullAudioUrl: '/uploads/projects/s1/episodes/ep_35/audio/ep_35_narration_khmer.mp3',
    seriesId: 's1',
    episodeId: 'ep_35',
  });

  assert.equal(plan.mode, 'master', 'Partial segment audio (2/123) with valid fullAudioUrl must play fullAudioUrl');
  assert.equal(plan.audioUrl, '/uploads/projects/s1/episodes/ep_35/audio/ep_35_narration_khmer.mp3');
  assert.deepEqual(plan.segmentAudioUrls, []);
});

test('Live Preview uses per-segment mode when all spoken segments have audioUrl even with skipped non-speech clips', async () => {
  const { getEpisodeAudioPlaybackPlan } = await import(audioSyncUtilsUrl);

  const segments = [
    { id: 1, khmer: 'សួស្តី', audioUrl: '/uploads/projects/s1/episodes/ep_34/audio/seg_1.mp3', ttsStatus: 'ready' },
    { id: 2, khmer: 'សំឡេងសើច', skipTTS: true, ttsStatus: 'skipped_non_speech', audioUrl: null },
    { id: 3, khmer: 'លាហើយ', audioUrl: '/uploads/projects/s1/episodes/ep_34/audio/seg_3.mp3', ttsStatus: 'ready' },
  ];

  const plan = getEpisodeAudioPlaybackPlan({
    audioBaked: false,
    segments,
    audioGenerated: true,
    fullAudioUrl: '/uploads/projects/s1/episodes/ep_34/audio/ep_34_narration_khmer.mp3',
    seriesId: 's1',
    episodeId: 'ep_34',
  });

  assert.equal(plan.mode, 'segments');
  assert.equal(plan.segmentAudioUrls.length, 2);
});

test('readEpisodeMetadataAsync auto-relinks missing seg.audioUrl from sidecars and heals cross-episode fullAudioUrl', async () => {
  const tmpProjects = fs.mkdtempSync(path.join(os.tmpdir(), 'ep_relink_test_'));
  const seriesId = 'series_relink_check';
  const epId = 'ep_35';
  const epDir = path.join(tmpProjects, seriesId, 'episodes', epId);
  const epAudioDir = path.join(epDir, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  try {
    const khmerText = 'សូមព្រះអង្គមេត្តាលើកលែងទោសផង។';
    const textHash = crypto.createHash('sha256').update(khmerText).digest('hex');
    const segMp3 = 'ep_ep_35_seg_1_km-KH-SreymomNeural_voice_012a6158.mp3';
    const segJson = segMp3.replace(/\.mp3$/, '.json');
    fs.writeFileSync(path.join(epAudioDir, segMp3), Buffer.alloc(1024, 0x33));
    fs.writeFileSync(path.join(epAudioDir, segJson), JSON.stringify({
      provenanceVersion: 2,
      voiceId: 'km-KH-SreymomNeural',
      actualVoiceId: 'km-KH-SreymomNeural',
      textHash,
      text: khmerText,
      appliedSpeed: 1.0,
      speedCacheMode: 'fit',
      audioDurationSec: 2.108,
      timestamp: Date.now(),
    }));
    fs.writeFileSync(path.join(epAudioDir, 'ep_35_narration_khmer.mp3'), Buffer.alloc(2048, 0x44));

    fs.writeFileSync(path.join(tmpProjects, seriesId, 'series.json'), JSON.stringify({
      id: seriesId,
      title: 'Test Relink',
      episodes: [{ id: epId, episodeNumber: 35, isSummary: true }],
    }));
    fs.writeFileSync(path.join(epDir, 'episode-data.json'), JSON.stringify({
      id: epId,
      // Cross-episode contaminated fullAudioUrl pointing to ep_34!
      fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_34/audio/ep_34_narration_khmer.mp3`,
      fullAudioPath: path.join(tmpProjects, seriesId, 'episodes', 'ep_34', 'audio', 'ep_34_narration_khmer.mp3'),
      scriptData: {
        hasScript: true,
        segments: [
          {
            id: 1,
            segmentId: 1,
            startSec: 1.0,
            endSec: 3.2,
            khmer: khmerText,
            voiceId: 'km-KH-SreymomNeural',
            audioOutdated: true,
            ttsStatus: 'pending',
          },
        ],
      },
    }));

    const loaded = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpProjects });
    assert.ok(loaded);
    const seg1 = loaded.scriptData.segments[0];
    assert.equal(seg1.audioFile, segMp3);
    assert.equal(seg1.audioUrl, `/uploads/projects/${seriesId}/episodes/${epId}/audio/${segMp3}`);
    assert.equal(seg1.ttsStatus, 'ready');
    assert.equal(seg1.audioOutdated, false);
    assert.equal(seg1.audioDurationSec, 2.108);
    assert.equal(loaded.fullAudioUrl, `/uploads/projects/${seriesId}/episodes/${epId}/audio/ep_35_narration_khmer.mp3`);

    // Verify syncSeriesMetadataSafely NEVER wipes existing seg.audioUrl on a partial metadata save
    await syncSeriesMetadataSafely(seriesId, {
      id: seriesId,
      title: 'Test Relink',
      episodes: [{
        id: epId,
        // Stale client accidentally sends wrong ep_34 fullAudioUrl and omits seg.audioUrl
        fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_34/audio/ep_34_narration_khmer.mp3`,
        scriptData: {
          hasScript: true,
          updatedAt: Date.now() + 5000,
          segments: [{
            id: 1,
            segmentId: 1,
            startSec: 1.0,
            endSec: 3.2,
            khmer: khmerText,
            voiceId: 'km-KH-SreymomNeural',
          }],
        },
      }],
    }, { projectsDir: tmpProjects });

    const savedEp = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpProjects, skipDiskHydration: true });
    assert.equal(savedEp.scriptData.segments[0].audioUrl, `/uploads/projects/${seriesId}/episodes/${epId}/audio/${segMp3}`);
    assert.equal(savedEp.fullAudioUrl, `/uploads/projects/${seriesId}/episodes/${epId}/audio/ep_35_narration_khmer.mp3`);
  } finally {
    fs.rmSync(tmpProjects, { recursive: true, force: true });
  }
});

test('readEpisodeMetadataAsync matches canonical cleanTextForTts sidecar hashes (pinyin diacritics & Khmer phonetics) and heals stale audioOutdated', async () => {
  const { computeTextSha256, cleanTextForTts } = require('../services/ttsService');
  const tmpProjects = fs.mkdtempSync(path.join(os.tmpdir(), 'ep_tts_hash_test_'));
  const seriesId = 'series_tts_hash_check';
  const epId = 'ep_34';
  const epDir = path.join(tmpProjects, seriesId, 'episodes', epId);
  const epAudioDir = path.join(epDir, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });

  try {
    const rawPinyinText = 'ហេតុនេះ Chén Jiàn។';
    const rawKhmerQuestion = 'ថ្ងៃនេះត្រូវព្រាត់គ្នាហើយឬ?';

    const mp3_1 = 'ep_ep_34_seg_14_km-KH-SreymomNeural_voice_232f1248.mp3';
    const mp3_2 = 'ep_ep_34_seg_31_km-KH-SreymomNeural_voice_6e3b87d3.mp3';
    fs.writeFileSync(path.join(epAudioDir, mp3_1), Buffer.alloc(1024, 0x33));
    fs.writeFileSync(path.join(epAudioDir, mp3_1.replace(/\.mp3$/, '.json')), JSON.stringify({
      provenanceVersion: 2,
      voiceId: 'km-KH-SreymomNeural',
      actualVoiceId: 'km-KH-SreymomNeural',
      textHash: computeTextSha256(rawPinyinText),
      text: cleanTextForTts(rawPinyinText),
      appliedSpeed: 1.0,
      speedCacheMode: 'fit',
      audioDurationSec: 1.8,
      timestamp: Date.now(),
    }));

    fs.writeFileSync(path.join(epAudioDir, mp3_2), Buffer.alloc(1024, 0x33));
    fs.writeFileSync(path.join(epAudioDir, mp3_2.replace(/\.mp3$/, '.json')), JSON.stringify({
      provenanceVersion: 2,
      voiceId: 'km-KH-SreymomNeural',
      actualVoiceId: 'km-KH-SreymomNeural',
      textHash: computeTextSha256(rawKhmerQuestion),
      text: cleanTextForTts(rawKhmerQuestion),
      appliedSpeed: 1.0,
      speedCacheMode: 'fit',
      audioDurationSec: 2.0,
      timestamp: Date.now(),
    }));

    fs.writeFileSync(path.join(tmpProjects, seriesId, 'series.json'), JSON.stringify({
      id: seriesId,
      title: 'Test Canonical Hash',
      episodes: [{ id: epId, episodeNumber: 34, isSummary: true }],
    }));
    fs.writeFileSync(path.join(epDir, 'episode-data.json'), JSON.stringify({
      id: epId,
      scriptData: {
        hasScript: true,
        segments: [
          {
            id: 14,
            segmentId: 14,
            startSec: 1.0,
            endSec: 3.0,
            khmer: rawPinyinText,
            voiceId: 'km-KH-SreymomNeural',
            audioOutdated: true,
            ttsStatus: 'pending',
          },
          {
            id: 31,
            segmentId: 31,
            startSec: 4.0,
            endSec: 6.0,
            khmer: rawKhmerQuestion,
            voiceId: 'km-KH-SreymomNeural',
            audioUrl: `/uploads/projects/${seriesId}/episodes/${epId}/audio/${mp3_2}`,
            audioPath: path.join(epAudioDir, mp3_2),
            audioOutdated: true,
            ttsStatus: 'ready',
          },
        ],
      },
    }));

    const loaded = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpProjects });
    assert.equal(loaded.scriptData.segments[0].audioFile, mp3_1);
    assert.equal(loaded.scriptData.segments[0].audioOutdated, false);
    assert.equal(loaded.scriptData.segments[0].ttsStatus, 'ready');
    assert.equal(loaded.scriptData.segments[1].audioFile, mp3_2);
    assert.equal(loaded.scriptData.segments[1].audioOutdated, false);
    assert.equal(loaded.scriptData.segments[1].ttsStatus, 'ready');
  } finally {
    fs.rmSync(tmpProjects, { recursive: true, force: true });
  }
});
