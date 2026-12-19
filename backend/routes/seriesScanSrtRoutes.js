const express = require('express');
const { sanitizeProjectName } = require('../utils/pathUtils');
const { createZipStreamWriter } = require('../utils/zipStreamWriter');
const {
  scanEpisodeSubtitleOnly,
  readEpisodeScanSrtFile,
  resolveBatchScanSrtEntries,
} = require('../services/scanSubtitleOnlyService');

const router = express.Router();

function buildZipDownloadFileName(rawProjectName) {
  const raw = typeof rawProjectName === 'string' ? rawProjectName.trim() : '';
  if (!raw) return 'all_episodes_scan_srt.zip';
  const cleaned = sanitizeProjectName(raw);
  if (!cleaned || cleaned === 'drama_project') {
    return 'all_episodes_scan_srt.zip';
  }
  return `${cleaned}_scan_srt.zip`;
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
 * Downloads EP001.zh.srt (UTF-8 BOM) for a scanned episode, or 404 if not scanned yet.
 */
router.get('/:seriesId/episodes/:episodeId/scan-srt', async (req, res) => {
  try {
    const { seriesId, episodeId } = req.params;
    const fileInfo = await readEpisodeScanSrtFile({ seriesId, episodeId });
    if (!fileInfo) {
      return res.status(404).json({
        success: false,
        error: 'Scan-only subtitle not found for this episode',
      });
    }

    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${fileInfo.fileName}"`);
    res.set('Cache-Control', 'no-store');
    return res.send(fileInfo.contentBuffer);
  } catch (err) {
    return res.status(resolveHttpErrorStatus(err)).json({
      success: false,
      error: err?.message || 'Failed to download scan-only subtitle',
    });
  }
});

/**
 * POST /api/series/:seriesId/download-scan-srt
 * Streams ONE PKZIP archive (zero temp files) containing EP001.zh.srt, EP002.zh.srt, ...
 * for selected episodes with scan-only SRT ready.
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

    const { included, skipped } = await resolveBatchScanSrtEntries({
      seriesId,
      episodeIds,
    });

    if (included.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No scan-only subtitle files are ready for the selected episodes.',
        skippedCount: skipped.length,
        skippedEpisodes: skipped,
      });
    }

    const zipFileName = buildZipDownloadFileName(projectName);
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="${zipFileName}"`);
    res.set('Cache-Control', 'no-store');
    res.set('X-SRT-Included-Count', String(included.length));
    res.set('X-SRT-Skipped-Count', String(skipped.length));
    res.set('X-SRT-Skipped-Episodes', encodeURIComponent(JSON.stringify(skipped)));

    const zipWriter = createZipStreamWriter(res);
    for (const entry of included) {
      await zipWriter.addFile(entry.fileName, entry.contentBuffer);
    }
    await zipWriter.finalize();
  } catch (err) {
    if (!res.headersSent) {
      return res.status(resolveHttpErrorStatus(err)).json({
        success: false,
        error: err?.message || 'Failed to stream scan-only subtitle ZIP',
      });
    }
    if (!res.writableEnded) {
      res.destroy(err);
    }
  }
});

module.exports = router;
