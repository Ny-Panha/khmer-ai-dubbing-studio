const express = require('express');
const { sanitizeProjectName } = require('../utils/pathUtils');
const { buildContentDisposition } = require('../utils/scanSrtFormatter');
const {
  scanEpisodeSubtitleOnly,
  readEpisodeScanSrtFile,
  resolveBatchScanSrtEntries,
  resolveBatchScanCsvEntries,
} = require('../services/scanSubtitleOnlyService');

const router = express.Router();

function buildMergedChineseSrtNames(rawProjectName) {
  const raw = typeof rawProjectName === 'string' ? rawProjectName.trim() : '';
  if (!raw) {
    return { asciiName: 'all_episodes_zh.srt', utf8Name: 'all_episodes_zh.srt' };
  }
  const cleaned = sanitizeProjectName(raw);
  if (!cleaned || cleaned === 'drama_project') {
    return { asciiName: 'all_episodes_zh.srt', utf8Name: 'all_episodes_zh.srt' };
  }
  const utf8Name = `${cleaned}_all_zh.srt`;
  const asciiStem = cleaned.replace(/[^\x20-\x7E]/g, '').replace(/^_+|_+$/g, '');
  const asciiName = asciiStem ? `${asciiStem}_all_zh.srt` : 'all_episodes_zh.srt';
  return { asciiName, utf8Name };
}

function buildMergedChineseCsvNames(rawProjectName) {
  const raw = typeof rawProjectName === 'string' ? rawProjectName.trim() : '';
  if (!raw) {
    return { asciiName: 'all_episodes_zh_boy_girl.csv', utf8Name: 'all_episodes_zh_boy_girl.csv' };
  }
  const cleaned = sanitizeProjectName(raw);
  if (!cleaned || cleaned === 'drama_project') {
    return { asciiName: 'all_episodes_zh_boy_girl.csv', utf8Name: 'all_episodes_zh_boy_girl.csv' };
  }
  const utf8Name = `${cleaned}_zh_boy_girl.csv`;
  const asciiStem = cleaned.replace(/[^\x20-\x7E]/g, '').replace(/^_+|_+$/g, '');
  const asciiName = asciiStem ? `${asciiStem}_zh_boy_girl.csv` : 'all_episodes_zh_boy_girl.csv';
  return { asciiName, utf8Name };
}

function resolveHttpErrorStatus(err) {
  const raw = err?.status;
  return Number.isInteger(raw) && raw >= 400 && raw < 600 ? raw : 500;
}

function attachRequestAbortController(req, res) {
  const controller = new AbortController();
  const abortScan = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  req.on('aborted', abortScan);
  res.on('close', () => {
    if (!res.writableEnded) abortScan();
  });
  return controller;
}

function sendScanError(res, err, signal) {
  if (res.headersSent || res.writableEnded) return;
  if (err?.name === 'AbortError' || signal?.aborted) {
    res.status(499).json({
      success: false,
      aborted: true,
      error: err?.message || 'Scan subtitle cancelled',
    });
    return;
  }
  res.status(resolveHttpErrorStatus(err)).json({
    success: false,
    error: err?.message || 'Failed to scan subtitles',
  });
}

/**
 * POST /api/series/:seriesId/episodes/:episodeId/scan-subtitle-only
 * Runs source-only OCR/ASR Chinese subtitle extraction (ZERO translation calls)
 * and persists scanOnlySrt + scan-only.zh.srt without touching scriptData.
 */
router.post('/:seriesId/episodes/:episodeId/scan-subtitle-only', async (req, res) => {
  const controller = attachRequestAbortController(req, res);
  try {
    const body = req.body || {};
    const result = await scanEpisodeSubtitleOnly({
      seriesId: req.params.seriesId,
      episodeId: req.params.episodeId,
      pipelineMode: body.pipelineMode || 'fast_ocr',
      ocrMode: body.ocrMode || null,
      ocrRegion: body.ocrRegion || null,
      ocrZone: body.ocrZone || null,
      force: Boolean(body.force),
      signal: controller.signal,
    });
    if (!res.headersSent && !res.writableEnded) {
      res.json(result);
    }
  } catch (err) {
    sendScanError(res, err, controller.signal);
  }
});

/**
 * GET /api/series/:seriesId/episodes/:episodeId/scan-srt
 * Downloads EP001.zh.srt (UTF-8 BOM, Chinese-only: prefers scanOnlySrt, falls back to scriptData Chinese text),
 * or 404 if no Chinese cues exist.
 */
router.get('/:seriesId/episodes/:episodeId/scan-srt', async (req, res) => {
  try {
    const { seriesId, episodeId } = req.params;
    const fileInfo = await readEpisodeScanSrtFile({ seriesId, episodeId });
    if (!fileInfo) {
      return res.status(404).json({
        success: false,
        error: 'Chinese subtitle not found for this episode',
      });
    }

    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', buildContentDisposition(fileInfo.fileName, fileInfo.fileName));
    res.set('Cache-Control', 'no-store');
    return res.send(fileInfo.contentBuffer);
  } catch (err) {
    return res.status(resolveHttpErrorStatus(err)).json({
      success: false,
      error: err?.message || 'Failed to download Chinese subtitle',
    });
  }
});

/**
 * POST /api/series/:seriesId/download-scan-srt
 * Streams ONE continuous merged Chinese `.zh.srt` file (UTF-8 BOM, Chinese-only — NEVER Khmer)
 * across selected episodes with cumulative episode timestamp offsets.
 */
router.post('/:seriesId/download-scan-srt', async (req, res) => {
  try {
    const { seriesId } = req.params;
    const { episodeIds, projectName } = req.body || {};

    if (!Array.isArray(episodeIds) || episodeIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No episodes selected. Please select at least one episode.',
      });
    }

    const { included, skipped, totalCues, mergedSrtBuffer } = await resolveBatchScanSrtEntries({
      seriesId,
      episodeIds,
    });

    if (included.length === 0 || totalCues === 0) {
      return res.status(400).json({
        success: false,
        error: 'No Chinese subtitle cues are ready for the selected episodes.',
        skippedCount: skipped.length,
        skippedEpisodes: skipped,
      });
    }

    const { asciiName, utf8Name } = buildMergedChineseSrtNames(projectName);
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', buildContentDisposition(asciiName, utf8Name));
    res.set('Cache-Control', 'no-store');
    res.set('X-SRT-Included-Count', String(included.length));
    res.set('X-SRT-Skipped-Count', String(skipped.length));
    res.set('X-SRT-Total-Cues', String(totalCues));
    res.set('X-SRT-Skipped-Episodes', encodeURIComponent(JSON.stringify(skipped)));

    return res.send(mergedSrtBuffer);
  } catch (err) {
    if (!res.headersSent) {
      return res.status(resolveHttpErrorStatus(err)).json({
        success: false,
        error: err?.message || 'Failed to build merged Chinese SRT',
      });
    }
    if (!res.writableEnded) {
      res.destroy(err);
    }
  }
});

/**
 * POST /api/series/:seriesId/download-scan-csv
 * Streams ONE UTF-8 BOM CSV file (`cue,episode,start,end,boy_girl,voice,confidence,pitch_hz,khmer_text,chinese_text`)
 * with per-episode local timestamps, gender metadata when available, and khmer_text left empty for muse.ai.
 */
router.post('/:seriesId/download-scan-csv', async (req, res) => {
  try {
    const { seriesId } = req.params;
    const { episodeIds, projectName } = req.body || {};

    if (!Array.isArray(episodeIds) || episodeIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No episodes selected. Please select at least one episode.',
      });
    }

    const { included, skipped, totalCues, mergedCsvBuffer } = await resolveBatchScanCsvEntries({
      seriesId,
      episodeIds,
    });

    if (included.length === 0 || totalCues === 0) {
      return res.status(400).json({
        success: false,
        error: 'No Chinese subtitle cues are ready for the selected episodes.',
        skippedCount: skipped.length,
        skippedEpisodes: skipped,
      });
    }

    const { asciiName, utf8Name } = buildMergedChineseCsvNames(projectName);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', buildContentDisposition(asciiName, utf8Name));
    res.set('Cache-Control', 'no-store');
    res.set('X-CSV-Included-Count', String(included.length));
    res.set('X-CSV-Skipped-Count', String(skipped.length));
    res.set('X-CSV-Total-Cues', String(totalCues));
    res.set('X-CSV-Skipped-Episodes', encodeURIComponent(JSON.stringify(skipped)));

    return res.send(mergedCsvBuffer);
  } catch (err) {
    if (!res.headersSent) {
      return res.status(resolveHttpErrorStatus(err)).json({
        success: false,
        error: err?.message || 'Failed to build merged Chinese CSV',
      });
    }
    if (!res.writableEnded) {
      res.destroy(err);
    }
  }
});

module.exports = router;
