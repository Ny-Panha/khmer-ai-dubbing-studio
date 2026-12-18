const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  saveSeriesMetadata,
  readEpisodeMetadataAsync,
  persistEpisodeTimelineOperation,
  syncSeriesMetadataSafely,
} = require('../services/episodeService');
const { normalizeSegment, getSegmentKhmerText } = require('../models/segmentModel');

function makeTempProjectsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dragondub_text_edit_persist_'));
}

function seedSeriesWithVoicedEpisode(projectsDir, seriesId, episodeId = 'ep_1') {
  const episodes = [
    {
      id: episodeId,
      episodeNumber: 1,
      title: 'ភាគទី 1 (EP1)',
      status: 'voicing',
      audioGenerated: true,
      hasAudio: true,
      scriptData: {
        mode: 'dialogue',
        hasScript: true,
        totalSegments: 2,
        updatedAt: 1000,
        segments: [
          {
            id: 1,
            segmentId: 1,
            _uid: 'seg_uid_1',
            startSec: 0,
            endSec: 2,
            textZh: '你好',
            originalChineseText: '你好',
            chineseText: '你好',
            textKh: 'សួស្តីចាស់',
            khmerText: 'សួស្តីចាស់',
            khmerTranslatedText: 'សួស្តីចាស់',
            khmer: 'សួស្តីចាស់',
            ttsStatus: 'ready',
            audioGenerated: true,
          },
          {
            id: 2,
            segmentId: 2,
            _uid: 'seg_uid_2',
            startSec: 2.5,
            endSec: 4.5,
            textZh: '再见',
            originalChineseText: '再见',
            chineseText: '再见',
            textKh: 'លាហើយចាស់',
            khmerText: 'លាហើយចាស់',
            khmerTranslatedText: 'លាហើយចាស់',
            khmer: 'លាហើយចាស់',
            ttsStatus: 'ready',
            audioGenerated: true,
          },
        ],
      },
    },
  ];
  return saveSeriesMetadata({ id: seriesId, title: 'Edit Persist Test', episodes }, { projectsDir });
}

test('patch_segment updates textKh alongside khmer/khmerText/khmerTranslatedText so normalizeSegment never reverts edits', async () => {
  const projectsDir = makeTempProjectsDir();
  const seriesId = 'series_patch_textkh';
  try {
    seedSeriesWithVoicedEpisode(projectsDir, seriesId, 'ep_1');

    // Simulate frontend patching legacy Khmer keys without textKh
    await persistEpisodeTimelineOperation({
      seriesId,
      episodeId: 'ep_1',
      operation: 'patch_segment',
      segmentId: 1,
      segmentUid: 'seg_uid_1',
      patch: {
        khmer: 'សួស្តីថ្មីដែលបានកែ',
        khmerText: 'សួស្តីថ្មីដែលបានកែ',
        khmerTranslatedText: 'សួស្តីថ្មីដែលបានកែ',
        manualTextOverride: true,
        audioOutdated: true,
      },
      projectsDir,
    });

    const reloaded = await readEpisodeMetadataAsync(seriesId, 'ep_1', { projectsDir });
    const seg1 = reloaded.scriptData.segments[0];
    assert.equal(seg1.textKh, 'សួស្តីថ្មីដែលបានកែ');
    assert.equal(seg1.khmerText, 'សួស្តីថ្មីដែលបានកែ');
    assert.equal(seg1.khmerTranslatedText, 'សួស្តីថ្មីដែលបានកែ');
    assert.equal(seg1.khmer, 'សួស្តីថ្មីដែលបានកែ');
    assert.equal(seg1.manualTextOverride, true);
    assert.equal(getSegmentKhmerText(seg1), 'សួស្តីថ្មីដែលបានកែ');

    // Full canonical normalization must preserve the edited Khmer text
    const normalized = normalizeSegment(seg1, 0);
    assert.equal(normalized.textKh, 'សួស្តីថ្មីដែលបានកែ');
    assert.equal(normalized.khmerText, 'សួស្តីថ្មីដែលបានកែ');
    assert.equal(normalized.khmer, 'សួស្តីថ្មីដែលបានកែ');
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('update_segments reconciles stale textKh when incoming segment edited khmerText', async () => {
  const projectsDir = makeTempProjectsDir();
  const seriesId = 'series_update_segments_textkh';
  try {
    seedSeriesWithVoicedEpisode(projectsDir, seriesId, 'ep_1');
    const before = await readEpisodeMetadataAsync(seriesId, 'ep_1', { projectsDir });
    const editedSegments = before.scriptData.segments.map((s) =>
      s.id === 2
        ? {
            ...s,
            // Caller updated khmer/khmerText/khmerTranslatedText but left textKh at old value
            khmer: 'លាហើយថ្មី',
            khmerText: 'លាហើយថ្មី',
            khmerTranslatedText: 'លាហើយថ្មី',
          }
        : s
    );

    await persistEpisodeTimelineOperation({
      seriesId,
      episodeId: 'ep_1',
      operation: 'update_segments',
      segments: editedSegments,
      projectsDir,
    });

    const reloaded = await readEpisodeMetadataAsync(seriesId, 'ep_1', { projectsDir });
    const seg2 = reloaded.scriptData.segments[1];
    assert.equal(seg2.textKh, 'លាហើយថ្មី');
    assert.equal(seg2.khmerText, 'លាហើយថ្មី');
    assert.equal(getSegmentKhmerText(seg2), 'លាហើយថ្មី');
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('syncSeriesMetadataSafely guards summary episodes and reconciles stale textKh on newer incoming edits', async () => {
  const projectsDir = makeTempProjectsDir();
  const seriesId = 'series_sync_textkh_guard';
  try {
    seedSeriesWithVoicedEpisode(projectsDir, seriesId, 'ep_1');

    // 1. Summary episode with explicitClear=true must NEVER wipe disk segments
    await syncSeriesMetadataSafely(
      seriesId,
      {
        id: seriesId,
        title: 'Edit Persist Test',
        episodes: [
          {
            id: 'ep_1',
            episodeNumber: 1,
            isSummary: true,
            scriptData: { totalSegments: 2, updatedAt: Date.now() + 5000, explicitClear: true, segments: [] },
          },
        ],
      },
      { projectsDir }
    );
    const afterSummarySync = await readEpisodeMetadataAsync(seriesId, 'ep_1', { projectsDir });
    assert.equal(afterSummarySync.scriptData.segments.length, 2);

    // 2. Newer incoming full episode with edited khmerText but stale textKh must reconcile textKh
    const editedSegments = afterSummarySync.scriptData.segments.map((s) =>
      s.id === 1
        ? {
            ...s,
            khmer: 'អត្ថបទកែតាមSync',
            khmerText: 'អត្ថបទកែតាមSync',
            khmerTranslatedText: 'អត្ថបទកែតាមSync',
          }
        : s
    );
    await syncSeriesMetadataSafely(
      seriesId,
      {
        id: seriesId,
        title: 'Edit Persist Test',
        episodes: [
          {
            ...afterSummarySync,
            scriptData: {
              ...afterSummarySync.scriptData,
              segments: editedSegments,
              updatedAt: Date.now() + 10000,
            },
          },
        ],
      },
      { projectsDir }
    );
    const afterEditSync = await readEpisodeMetadataAsync(seriesId, 'ep_1', { projectsDir });
    assert.equal(afterEditSync.scriptData.segments[0].textKh, 'អត្ថបទកែតាមSync');
    assert.equal(afterEditSync.scriptData.segments[0].khmerText, 'អត្ថបទកែតាមSync');
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('batch TTS persistence preserves concurrent Khmer text edits on disk and marks audio outdated', () => {
  const { mergeBatchSegmentPreservingConcurrentTextEdit } = require('../routes/audio/ttsBatchPersistence');

  const diskSegAfterUserEdit = {
    id: 1,
    textKh: 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ',
    khmerText: 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ',
    khmerTranslatedText: 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ',
    khmer: 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ',
    manualTextOverride: true,
  };
  const staleBatchResultSeg = {
    id: 1,
    textKh: 'អត្ថបទចាស់មុនពេលកែ',
    khmerText: 'អត្ថបទចាស់មុនពេលកែ',
    khmerTranslatedText: 'អត្ថបទចាស់មុនពេលកែ',
    khmer: 'អត្ថបទចាស់មុនពេលកែ',
    audioUrl: '/uploads/projects/s/episodes/ep_1/audio/seg_1.mp3',
    ttsStatus: 'ready',
    audioGenerated: true,
    audioOutdated: false,
  };

  const merged = mergeBatchSegmentPreservingConcurrentTextEdit(diskSegAfterUserEdit, staleBatchResultSeg);
  assert.equal(merged.textKh, 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ');
  assert.equal(merged.khmerText, 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ');
  assert.equal(merged.khmerTranslatedText, 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ');
  assert.equal(merged.khmer, 'អត្ថបទថ្មីដែលអ្នកប្រើបានកែ');
  assert.equal(merged.manualTextOverride, true);
  assert.equal(merged.audioOutdated, true);
  assert.equal(merged.audioGenerated, false);
  assert.equal(merged.ttsStatus, 'outdated');
});

test('already-diverged disk segment (new khmerText + stale textKh) heals textKh instead of reverting on load/normalize', async () => {
  const projectsDir = makeTempProjectsDir();
  const seriesId = 'series_heal_diverged_textkh';
  try {
    seedSeriesWithVoicedEpisode(projectsDir, seriesId, 'ep_1');
    // Simulate exact ep_2/ep_4 on-disk diverged state: khmerText/khmer/khmerTranslatedText updated, textKh still old
    const epDataPath = path.join(projectsDir, seriesId, 'episodes', 'ep_1', 'episode-data.json');
    const rawEp = JSON.parse(fs.readFileSync(epDataPath, 'utf8'));
    rawEp.scriptData.segments[0].khmerText = 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។';
    rawEp.scriptData.segments[0].khmerTranslatedText = 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។';
    rawEp.scriptData.segments[0].khmer = 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។';
    rawEp.scriptData.segments[0].textKh = 'សុទ្ធតែជាគំនិតរបស់ចៅផ្ទាល់។';
    fs.writeFileSync(epDataPath, JSON.stringify(rawEp), 'utf8');

    const loaded = await readEpisodeMetadataAsync(seriesId, 'ep_1', { projectsDir });
    const seg1 = loaded.scriptData.segments[0];
    assert.equal(seg1.khmerText, 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។');
    assert.equal(seg1.textKh, 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។');
    assert.equal(getSegmentKhmerText(seg1), 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។');

    const normalized = normalizeSegment(seg1, 0);
    assert.equal(normalized.khmerText, 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។');
    assert.equal(normalized.textKh, 'សុទ្ធតែគំនិតខ្ញុំផ្ទាល់។');
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('stale unlocked relationship/pronoun metadata (grandparent & couple) is stripped on episode load and blocked in applyTranslatedSegmentResult', async () => {
  const { applyTranslatedSegmentResult } = require('../services/pipeline/stages/stage6PromptAndConsistency');

  // 1. AI output emitting addressee/relationshipType/pronounPair is NOT written onto unlocked segments
  const segUnlocked = { id: 1, originalChineseText: '我知道了' };
  applyTranslatedSegmentResult(
    segUnlocked,
    {
      khmerText: 'ខ្ញុំដឹងហើយ។',
      addressee: 'ប្រពន្ធ',
      addresseeId: 'spk_wife',
      relationshipType: 'couple',
      pronounPair: { self: 'បង', other: 'អូន' },
    },
    12,
    0
  );
  assert.equal(segUnlocked.addressee, undefined);
  assert.equal(segUnlocked.relationshipType, undefined);
  assert.equal(segUnlocked.pronounPair, undefined);
  assert.equal(segUnlocked.textKh, 'ខ្ញុំដឹងហើយ។');

  // 2. Existing episode-data.json on disk with stale unlocked grandparent or couple metadata is stripped on load
  const projectsDir = makeTempProjectsDir();
  const seriesId = 'series_strip_stale_relationships';
  try {
    seedSeriesWithVoicedEpisode(projectsDir, seriesId, 'ep_1');
    const epDataPath = path.join(projectsDir, seriesId, 'episodes', 'ep_1', 'episode-data.json');
    const rawEp = JSON.parse(fs.readFileSync(epDataPath, 'utf8'));
    rawEp.scriptData.segments[0].addressee = 'លោកយាយ';
    rawEp.scriptData.segments[0].addresseeId = 'spk_grandma';
    rawEp.scriptData.segments[0].relationshipType = 'grandparent_grandchild';
    rawEp.scriptData.segments[0].pronounPair = { self: 'ចៅ', other: 'លោកយាយ' };
    rawEp.scriptData.segments[1].addressee = 'ប្រពន្ធ';
    rawEp.scriptData.segments[1].relationshipType = 'couple';
    rawEp.scriptData.segments[1].pronounPair = { self: 'បង', other: 'អូន' };
    fs.writeFileSync(epDataPath, JSON.stringify(rawEp), 'utf8');

    const loaded = await readEpisodeMetadataAsync(seriesId, 'ep_1', { projectsDir });
    assert.equal(loaded.scriptData.segments[0].addressee, undefined);
    assert.equal(loaded.scriptData.segments[0].relationshipType, undefined);
    assert.equal(loaded.scriptData.segments[0].pronounPair, undefined);
    assert.equal(loaded.scriptData.segments[1].addressee, undefined);
    assert.equal(loaded.scriptData.segments[1].relationshipType, undefined);
    assert.equal(loaded.scriptData.segments[1].pronounPair, undefined);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});
