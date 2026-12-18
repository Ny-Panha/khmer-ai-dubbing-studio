const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { previewAndExport, buildExportReadinessReport } = require('../services/pipeline/stages/stage10_previewAndExport');
const {
  saveCheckpoint,
  getLatestValidCheckpoint,
  validateCheckpointIntegrity,
} = require('../services/pipeline/checkpointManager');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 10 blocks review_needed segments when blockOnIncomplete is enabled', async () => {
  const episodeDir = makeTempDir('stage10-review-needed-');
  try {
    const segments = [{
      segmentId: 'seg_review_1',
      startTime: 0,
      endTime: 1,
      originalText: 'hello',
      translatedText: 'សួស្តី',
      translationStatus: 'review_needed',
    }];

    const readiness = buildExportReadinessReport(segments);
    assert.equal(readiness.reviewNeeded, true);
    assert.equal(readiness.hasIncompleteDialogue, true);

    await assert.rejects(
      previewAndExport({
        episodeDir,
        segments,
        videoPath: path.join(episodeDir, 'missing-input.mp4'),
        exportOptions: {
          renderVideo: true,
          blockOnIncomplete: true,
        },
      }),
      (error) => error && error.code === 'EXPORT_REVIEW_NEEDED'
    );
  } finally {
    fs.rmSync(episodeDir, { recursive: true, force: true });
  }
});

test('Stage 10 review_needed checkpoint preserves valid artifact integrity checks', () => {
  const baseUploadsDir = makeTempDir('stage10-checkpoint-');
  try {
    const seriesId = 'series_regression';
    const episodeId = 'ep_1';
    const jobId = 'job_review_needed';
    const subtitlePath = path.join(baseUploadsDir, 'subtitles', 'dialogue.ass');
    fs.mkdirSync(path.dirname(subtitlePath), { recursive: true });
    fs.writeFileSync(subtitlePath, 'subtitle');

    saveCheckpoint({
      seriesId,
      episodeId,
      jobId,
      stage: 'stage10_previewAndExport',
      stageIndex: 10,
      stageStatus: 'review_needed',
      artifacts: { assSubtitlePath: subtitlePath },
      baseUploadsDir,
    });

    const valid = getLatestValidCheckpoint(
      jobId,
      seriesId,
      episodeId,
      { baseUploadsDir, requireArtifactsExist: true },
      baseUploadsDir
    );
    assert.equal(valid.stageStatus, 'review_needed');
    assert.equal(valid.artifacts.assSubtitlePath, subtitlePath);

    fs.rmSync(subtitlePath);
    assert.equal(
      getLatestValidCheckpoint(
        jobId,
        seriesId,
        episodeId,
        { baseUploadsDir, requireArtifactsExist: true },
        baseUploadsDir
      ),
      null
    );
  } finally {
    fs.rmSync(baseUploadsDir, { recursive: true, force: true });
  }
});

test('checkpoint artifact containment rejects sibling paths sharing the base prefix', () => {
  const baseUploadsDir = makeTempDir('checkpoint-base-');
  const siblingDir = `${baseUploadsDir}_evil`;
  try {
    const checkpoint = {
      checkpointId: 'chk_test',
      sequence: 1,
      schemaVersion: '1.0',
      jobId: 'job_test',
      seriesId: 'series_test',
      episodeId: 'ep_1',
      stage: 'stage10_previewAndExport',
      stageStatus: 'completed',
      videoFingerprint: 'fingerprint',
      artifacts: { outputVideoPath: path.join(siblingDir, 'output.mp4') },
    };
    const result = validateCheckpointIntegrity(checkpoint, { baseUploadsDir });
    assert.equal(result.valid, false);
    assert.match(result.reason, /ARTIFACT_OUTSIDE_BASE/);
  } finally {
    fs.rmSync(baseUploadsDir, { recursive: true, force: true });
    fs.rmSync(siblingDir, { recursive: true, force: true });
  }
});

test('Stage 10 rejects renderVideo=true when input videoPath is missing on disk', async () => {
  const episodeDir = makeTempDir('stage10-missing-video-');
  try {
    const res = await previewAndExport({
      episodeDir,
      segments: [{ segmentId: 'seg_1', startTime: 0, endTime: 1, translatedText: 'សួស្តី' }],
      videoPath: path.join(episodeDir, 'does_not_exist.mp4'),
      exportOptions: { renderVideo: true },
    });
    assert.equal(res.outputVideoPath, null);
    assert.equal(res.validationResult.valid, false);
    assert.equal(res.validationResult.reason, 'INPUT_VIDEO_MISSING');
  } finally {
    fs.rmSync(episodeDir, { recursive: true, force: true });
  }
});
