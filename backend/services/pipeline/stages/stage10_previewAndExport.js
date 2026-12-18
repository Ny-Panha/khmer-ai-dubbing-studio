const fs = require('fs');
const path = require('path');
const {
  generateKhmerAssSubtitleFile,
  generateSrtFile,
  renderDubbedVideoWithDucking,
  getVideoDimensionsFast,
  resolveRenderAspectRatio,
  getVideoMetadata,
} = require('../../ffmpegService');
const { saveCheckpoint } = require('../checkpointManager');
const { scanEpisodeBrokenSegments } = require('../../../utils/translationQuality');

async function validateRenderedOutput(outputVideoPath, { requireAudio = false } = {}) {
  const result = {
    valid: false,
    reason: null,
    checks: {
      exists: false,
      regularFile: false,
      size: false,
      probe: false,
      videoStream: false,
      audioStream: !requireAudio,
      duration: false,
    },
    renderedSizeBytes: 0,
    renderedDurationSec: 0,
    metadata: null,
  };

  if (!outputVideoPath || typeof outputVideoPath !== 'string') {
    result.reason = 'OUTPUT_PATH_MISSING';
    return result;
  }
  try {
    result.checks.exists = fs.existsSync(outputVideoPath);
    if (!result.checks.exists) {
      result.reason = 'OUTPUT_NOT_FOUND';
      return result;
    }
    const stat = fs.statSync(outputVideoPath);
    result.checks.regularFile = stat.isFile();
    result.renderedSizeBytes = stat.size;
    result.checks.size = result.renderedSizeBytes > 100000;
    if (!result.checks.regularFile || !result.checks.size) {
      result.reason = 'OUTPUT_TOO_SMALL_OR_NOT_FILE';
      return result;
    }
    result.metadata = await getVideoMetadata(outputVideoPath);
    result.checks.probe = true;
    result.renderedDurationSec = Number(result.metadata?.durationSec || result.metadata?.duration || 0);
    result.checks.videoStream = Number(result.metadata?.width) > 0 && Number(result.metadata?.height) > 0;
    result.checks.audioStream = !requireAudio || Boolean(result.metadata?.hasAudio);
    result.checks.duration = Number.isFinite(result.renderedDurationSec) && result.renderedDurationSec > 0;
    if (!result.checks.videoStream) result.reason = 'VIDEO_STREAM_INVALID';
    else if (!result.checks.audioStream) result.reason = 'AUDIO_STREAM_MISSING';
    else if (!result.checks.duration) result.reason = 'DURATION_INVALID';
    else result.valid = true;
  } catch (err) {
    result.reason = 'FFPROBE_FAILED';
    result.error = err?.message || String(err);
  }
  return result;
}

function buildExportReadinessReport(segments = [], { checkAudioOnDisk = false, hasMasterAudio = false } = {}) {
  const safeSegs = Array.isArray(segments) ? segments : [];
  const checkAudioFileFn = checkAudioOnDisk
    ? (seg) => {
        if (hasMasterAudio) return true;
        const p = seg?.audioPath;
        return Boolean(p && typeof p === 'string' && fs.existsSync(p) && fs.statSync(p).size > 200);
      }
    : null;
  const scan = scanEpisodeBrokenSegments({ scriptData: { segments: safeSegs } }, { checkAudioFileFn });
  const reviewNeededSegmentIds = safeSegs
    .filter((s) => Boolean(s?.reviewNeeded || s?.translationStatus === 'review_needed' || s?.ttsStatus === 'error' || s?.ttsStatus === 'failed'))
    .map((s, idx) => s.sourceCueId || s.segmentId || s.id || idx + 1);

  const reviewWarnings = [];
  if (scan.textBrokenCount > 0) {
    reviewWarnings.push(
      `មានឃ្លា ${scan.textBrokenCount}/${safeSegs.length} មិនទាន់មានអត្ថបទខ្មែរត្រឹមត្រូវ (IDs: ${scan.textBrokenSegmentIds.slice(0, 10).join(', ')})`
    );
  }
  if (checkAudioOnDisk && !hasMasterAudio && scan.voiceBrokenCount > 0) {
    reviewWarnings.push(
      `មានឃ្លា ${scan.voiceBrokenCount}/${safeSegs.length} ខ្វះ ឬបរាជ័យសំឡេង TTS (IDs: ${scan.voiceBrokenSegmentIds.slice(0, 10).join(', ')})`
    );
  }
  if (reviewNeededSegmentIds.length > 0 && reviewWarnings.length === 0) {
    reviewWarnings.push(
      `មានឃ្លា ${reviewNeededSegmentIds.length}/${safeSegs.length} ត្រូវការផ្ទៀងផ្ទាត់មុន Export (review_needed)`
    );
  }

  return {
    totalSegments: safeSegs.length,
    untranslatedCount: scan.textBrokenCount,
    untranslatedSegmentIds: scan.textBrokenSegmentIds,
    missingOrFailedAudioCount: scan.voiceBrokenCount,
    missingOrFailedAudioSegmentIds: scan.voiceBrokenSegmentIds,
    reviewNeededCount: reviewNeededSegmentIds.length,
    reviewNeededSegmentIds,
    hasIncompleteDialogue:
      scan.textBrokenCount > 0
      || reviewNeededSegmentIds.length > 0
      || (checkAudioOnDisk && !hasMasterAudio && scan.voiceBrokenCount > 0),
    reviewNeeded: reviewWarnings.length > 0,
    reviewWarnings,
  };
}

/**
 * Stage 10: Preview and Export
 * Generates subtitle files (ASS/SRT), synchronizes timeline data,
 * and renders/validates exported dubbed video with audio ducking and Job isolation.
 * 
 * @param {object} params
 * @param {string} params.videoPath - Original video
 * @param {Array} params.segments - Canonical segments
 * @param {string} params.episodeDir - Episode root dir
 * @param {object} [params.exportOptions={}]
 * @param {string} [params.jobId=null]
 * @param {string} [params.seriesId='series_default']
 * @param {string} [params.episodeId='ep_1']
 * @param {AbortSignal} [params.signal=null]
 * @param {string} [params.baseUploadsDir=null]
 * @returns {Promise<object>} Export artifacts and validation result
 */
async function previewAndExport({
  videoPath,
  segments = [],
  episodeDir,
  exportOptions = {},
  jobId = null,
  seriesId = 'series_default',
  episodeId = 'ep_1',
  signal = null,
  baseUploadsDir = null,
}) {
  if (!episodeDir) {
    // កែពី ../../../../uploads មកជា ../../../uploads
    const uploadsDir = baseUploadsDir || path.resolve(__dirname, '../../../uploads');
    episodeDir = path.join(
      uploadsDir,
      'projects',
      String(seriesId).replace(/[/\\?%*:|"<>]/g, '_'),
      'episodes',
      String(episodeId).replace(/[/\\?%*:|"<>]/g, '_')
    );
  }
  if (!fs.existsSync(episodeDir)) {
    fs.mkdirSync(episodeDir, { recursive: true });
  }

  if (signal?.aborted) {
    const err = new Error('Export cancelled by user signal');
    err.name = 'AbortError';
    throw err;
  }

  const subtitlesDir = path.join(episodeDir, 'subtitles');
  if (!fs.existsSync(subtitlesDir)) {
    fs.mkdirSync(subtitlesDir, { recursive: true });
  }

  // 1. Generate Subtitle Files (.ass and .srt)
  const assPath = path.join(subtitlesDir, 'dialogue_khmer.ass');
  const srtPath = path.join(subtitlesDir, 'dialogue_khmer.srt');

  const sourceDimensions = getVideoDimensionsFast(videoPath);
  const options = exportOptions.subtitleOptions || {};
  const subtitleSize = options.subtitleSize ?? exportOptions.subtitleSize;
  const subtitleOptions = {
    textColor: options.textColor || exportOptions.subtitleColor || '#FFFFFF',
    subtitleSize,
    // Older stage callers used subtitleSize for an explicit number.
    fontSize: options.fontSize ?? exportOptions.fontSize ?? (Number(subtitleSize) || null),
    aspectRatio: resolveRenderAspectRatio(options.aspectRatio || exportOptions.aspectRatio, sourceDimensions),
    verticalStyle: options.verticalStyle || exportOptions.verticalStyle || 'pad',
  };
  generateKhmerAssSubtitleFile({
    segments,
    outputPath: assPath,
    ...subtitleOptions,
    sourceDimensions,
  });

  generateSrtFile(segments, srtPath);

  const assExists = fs.existsSync(assPath) && fs.statSync(assPath).size > 20;
  const srtExists = fs.existsSync(srtPath) && fs.statSync(srtPath).size > 10;

  const exportReadiness = buildExportReadinessReport(segments, {
    checkAudioOnDisk: Boolean(exportOptions.renderVideo),
    hasMasterAudio: Boolean(exportOptions.masterAudioPath && fs.existsSync(exportOptions.masterAudioPath)),
  });
  if (exportReadiness.reviewWarnings.length > 0) {
    console.warn(`[Stage 10 Export] ⚠️ Review warning(s): ${exportReadiness.reviewWarnings.join(' | ')}`);
  }
  if (exportOptions.renderVideo && exportOptions.blockOnIncomplete && exportReadiness.hasIncompleteDialogue) {
    const err = new Error(`Export blocked: ${exportReadiness.reviewWarnings.join('; ')}`);
    err.code = 'EXPORT_REVIEW_NEEDED';
    err.statusCode = 400;
    err.exportReadiness = exportReadiness;
    throw err;
  }

  // 2. Video Rendering if requested
  let outputVideoPath = null;
  let validationResult = exportOptions.renderVideo
    ? { valid: false, reason: 'INPUT_VIDEO_MISSING' }
    : { valid: true };

  if (exportOptions.renderVideo && videoPath && fs.existsSync(videoPath)) {
    if (signal?.aborted) {
      const err = new Error('Render cancelled before start');
      err.name = 'AbortError';
      throw err;
    }

    const videoOutDir = path.join(episodeDir, 'video');
    if (!fs.existsSync(videoOutDir)) {
      fs.mkdirSync(videoOutDir, { recursive: true });
    }
    const outFilename = `dubbed_export_${Date.now()}.mp4`;
    const targetOutPath = path.join(videoOutDir, outFilename);

    const renderRes = await renderDubbedVideoWithDucking({
      inputVideoPath: videoPath,
      videoPath,
      segments,
      outputVideoPath: targetOutPath,
      outputPath: targetOutPath,
      subtitleOptions,
      burnSubtitles: exportOptions.burnSubtitles !== false,
      bgVolume: exportOptions.bgVolume ?? exportOptions.duckingVolume ?? 0.15,
      duckingVolume: exportOptions.duckingVolume ?? exportOptions.bgVolume ?? 0.15,
      khmerVolume: exportOptions.khmerVolume ?? 1.3,
      logoSettings: exportOptions.logoSettings || null,
      antiTheft: exportOptions.antiTheft || null,
      jobId,
      signal,
    });

    outputVideoPath = renderRes.outputVideoPath;

    // Validate rendered video with FFprobe and basic media-contract checks
    validationResult = await validateRenderedOutput(outputVideoPath, { requireAudio: true });
  }

  // 3. Persist Stage 10 Checkpoint if Job ID provided
  if (jobId) {
    try {
      saveCheckpoint({
        jobId,
        seriesId,
        episodeId,
        stage: 'stage10_previewAndExport',
        stageIndex: 10,
        stageStatus: exportReadiness.reviewNeeded ? 'review_needed' : 'completed',
        data: {
          assSubtitlePath: assExists ? assPath : null,
          srtSubtitlePath: srtExists ? srtPath : null,
          outputVideoPath,
          validationResult,
          exportReadiness,
        },
        artifacts: {
          assSubtitlePath: assExists ? assPath : null,
          srtSubtitlePath: srtExists ? srtPath : null,
          outputVideoPath: validationResult.valid ? outputVideoPath : null,
        },
        baseUploadsDir,
      });
    } catch (_) {}
  }

  return {
    assSubtitlePath: assExists ? assPath : null,
    srtSubtitlePath: srtExists ? srtPath : null,
    outputVideoPath,
    validationResult,
    reviewNeeded: exportReadiness.reviewNeeded,
    reviewWarnings: exportReadiness.reviewWarnings,
    exportReadiness,
    exportedAt: Date.now(),
  };
}

module.exports = {
  previewAndExport,
  buildExportReadinessReport,
  validateRenderedOutput,
};
