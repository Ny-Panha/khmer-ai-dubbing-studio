'use strict';

/**
 * Series Episode SRT Download & Batch Merged .km.srt Stream Export Routes
 * Mounted under `/api/series` in `routes/seriesRoutes.js`.
 *
 * Security & Containment:
 * - Same local-studio access model and strict path containment as `routes/seriesRoutes.js`
 *   and `routes/srtTranslatorRoutes.js` (`sanitizeProjectName`, `sanitizeEpisodeId`,
 *   `isSafeUploadPathAsync`).
 * - Strictly read-only: ZERO disk writes, ZERO temp files, ZERO Gemini/AI calls.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  uploadsDir: defaultUploadsDir,
  sanitizeProjectName,
  sanitizeEpisodeId,
  isSafeUploadPathAsync,
} = require('../utils/pathUtils');
const {
  readSeriesManifestAsync,
} = require('../services/episodeService');
const {
  getEpisodeStoredSegments,
  hasEpisodeKhmerSrtReady,
  buildEpisodeSrtText,
  buildEpisodeSrtBuffer,
  resolveEpisodeDurationSec,
  resolveEpisodeNumber,
  formatEpisodeSrtFileName,
  buildAllSrtFileName,
  buildContentDispositionHeader,
} = require('../utils/episodeSrtExport');

const READ_CONCURRENCY = 12;

async function readEpisodeForSrtExport(seriesDir, baseUploadsDir, manifestEp) {
  if (!manifestEp || !manifestEp.id) return null;
  const cleanEp = sanitizeEpisodeId(manifestEp.id);
  const epDataPath = path.join(seriesDir, 'episodes', cleanEp, 'episode-data.json');
  if (!await isSafeUploadPathAsync(epDataPath, baseUploadsDir)) {
    return manifestEp;
  }
  try {
    const raw = await fs.promises.readFile(epDataPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...manifestEp,
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
      id: manifestEp.id,
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return manifestEp;
    }
    throw err;
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex++;
        results[currentIndex] = await worker(items[currentIndex], currentIndex);
      }
    })
  );
  return results;
}

function registerSeriesSrtExportRoutes(router, options = {}) {
  const getBaseUploadsDir = () => options.uploadsDir || defaultUploadsDir;

  // Single-episode SRT download (defaults to Khmer `.km.srt`; `?lang=source` mirrors legacy card Chinese SRT).
  router.get('/:seriesId/episodes/:episodeId/srt', async (req, res) => {
    try {
      const baseUploadsDir = getBaseUploadsDir();
      const projectsDir = path.join(baseUploadsDir, 'projects');
      const cleanSeries = sanitizeProjectName(req.params.seriesId);
      const cleanEp = sanitizeEpisodeId(req.params.episodeId);
      const seriesDir = path.join(projectsDir, cleanSeries);

      if (!await isSafeUploadPathAsync(seriesDir, baseUploadsDir)) {
        return res.status(400).json({ success: false, error: 'Invalid series path' });
      }

      const manifest = await readSeriesManifestAsync(cleanSeries, { projectsDir });
      if (!manifest) {
        return res.status(404).json({ success: false, error: 'Series not found' });
      }

      const manifestEp = (manifest.episodes || []).find(
        (ep) => sanitizeEpisodeId(ep.id) === cleanEp
      );
      if (!manifestEp) {
        return res.status(404).json({ success: false, error: 'Episode not found' });
      }

      const fullEp = await readEpisodeForSrtExport(seriesDir, baseUploadsDir, manifestEp);
      const lang = String(req.query.lang || 'km').toLowerCase() === 'source' ? 'source' : 'km';

      if (lang === 'km' && !hasEpisodeKhmerSrtReady(fullEp)) {
        return res.status(404).json({
          success: false,
          error: 'Episode does not have Khmer SRT ready',
        });
      }

      const segments = getEpisodeStoredSegments(fullEp);
      const srtBuf = buildEpisodeSrtBuffer(segments, { lang });
      if (!srtBuf) {
        return res.status(404).json({
          success: false,
          error: 'Episode does not have SRT segments',
        });
      }

      const epNum = resolveEpisodeNumber(manifestEp);
      const fileName = formatEpisodeSrtFileName(epNum, { lang });
      res.set('Content-Type', 'text/plain; charset=utf-8');
      res.set('Content-Disposition', buildContentDispositionHeader(fileName, fileName));
      res.set('Cache-Control', 'no-store');
      return res.send(srtBuf);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Batch download of selected episodes merged into ONE continuous Khmer `.km.srt` file
  // (sorted EP001..EPN, sequential cue numbers 1..Total, cumulative episode timestamp offsets).
  router.post('/:seriesId/download-all-srt', async (req, res) => {
    let clientDisconnected = false;
    const onClose = () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
      }
    };
    res.on('close', onClose);

    try {
      const baseUploadsDir = getBaseUploadsDir();
      const projectsDir = path.join(baseUploadsDir, 'projects');
      const cleanSeries = sanitizeProjectName(req.params.seriesId);
      const seriesDir = path.join(projectsDir, cleanSeries);

      if (!await isSafeUploadPathAsync(seriesDir, baseUploadsDir)) {
        return res.status(400).json({ success: false, error: 'Invalid series path' });
      }

      const rawIds = req.body?.episodeIds;
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'សូមជ្រើសរើសយ៉ាងតិច 1 ភាគ (No episodes selected)',
        });
      }

      const requestedIds = [];
      const seenReqIds = new Set();
      for (const rawId of rawIds) {
        if (typeof rawId !== 'string' && typeof rawId !== 'number') continue;
        const cleanId = sanitizeEpisodeId(String(rawId).trim());
        if (!cleanId || seenReqIds.has(cleanId)) continue;
        seenReqIds.add(cleanId);
        requestedIds.push(cleanId);
      }

      if (requestedIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'សូមជ្រើសរើសយ៉ាងតិច 1 ភាគ (No valid episode IDs provided)',
        });
      }

      const manifest = await readSeriesManifestAsync(cleanSeries, { projectsDir });
      if (!manifest) {
        return res.status(404).json({ success: false, error: 'Series not found' });
      }

      const manifestById = new Map();
      (manifest.episodes || []).forEach((ep, idx) => {
        if (!ep || !ep.id) return;
        const cleanId = sanitizeEpisodeId(ep.id);
        manifestById.set(cleanId, { ep, idx });
      });

      const skippedEpisodes = [];
      const matched = [];
      for (const id of requestedIds) {
        const found = manifestById.get(id);
        if (!found) {
          const numMatch = String(id).match(/(\d+)/);
          skippedEpisodes.push(numMatch ? Number(numMatch[1]) : id);
          continue;
        }
        matched.push({
          ...found,
          epNum: resolveEpisodeNumber(found.ep, found.idx),
        });
      }

      matched.sort((a, b) => {
        if (a.epNum !== b.epNum) return a.epNum - b.epNum;
        return String(a.ep.id).localeCompare(String(b.ep.id));
      });

      const loadedResults = await mapWithConcurrency(matched, READ_CONCURRENCY, async (item) => {
        if (clientDisconnected) return null;
        const fullEp = await readEpisodeForSrtExport(seriesDir, baseUploadsDir, item.ep);
        if (!hasEpisodeKhmerSrtReady(fullEp)) {
          return { skipped: true, epNum: item.epNum };
        }
        const segments = getEpisodeStoredSegments(fullEp);
        if (!Array.isArray(segments) || segments.length === 0) {
          return { skipped: true, epNum: item.epNum };
        }
        return {
          skipped: false,
          epNum: item.epNum,
          epId: item.ep.id,
          segments,
          durationSec: resolveEpisodeDurationSec(fullEp, segments),
        };
      });

      if (clientDisconnected) return undefined;

      const readyEntries = [];
      let totalCues = 0;

      for (const result of loadedResults) {
        if (!result) continue;
        if (result.skipped) {
          skippedEpisodes.push(result.epNum);
          continue;
        }
        readyEntries.push(result);
        totalCues += result.segments.length;
      }

      skippedEpisodes.sort((a, b) => {
        const na = typeof a === 'number' ? a : Number.MAX_SAFE_INTEGER;
        const nb = typeof b === 'number' ? b : Number.MAX_SAFE_INTEGER;
        if (na !== nb) return na - nb;
        return String(a).localeCompare(String(b));
      });

      if (readyEntries.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'មិនមានភាគណាមាន Khmer SRT រួចរាល់ទេ (No selected episodes have Khmer SRT ready)',
          includedCount: 0,
          skippedCount: skippedEpisodes.length,
          skippedEpisodes,
        });
      }

      const rawProjectName = typeof req.body?.projectName === 'string' && req.body.projectName.trim()
        ? req.body.projectName.trim()
        : (manifest.title || manifest.name || '');
      const { utf8FileName, asciiFileName } = buildAllSrtFileName(rawProjectName);
      const skippedHeaderList = skippedEpisodes.slice(0, 500);

      res.set('Content-Type', 'text/plain; charset=utf-8');
      res.set('Content-Disposition', buildContentDispositionHeader(utf8FileName, asciiFileName));
      res.set('Cache-Control', 'no-store');
      res.set('X-SRT-Included-Count', String(readyEntries.length));
      res.set('X-SRT-Skipped-Count', String(skippedEpisodes.length));
      res.set('X-SRT-Total-Cues', String(totalCues));
      res.set('X-SRT-Skipped-Episodes', encodeURIComponent(JSON.stringify(skippedHeaderList)));
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      // Stream UTF-8 BOM + each episode's SRT block directly to HTTP response (zero temp files)
      res.write('\uFEFF', 'utf8');
      let cueIndex = 1;
      let offsetSec = 0;
      for (let i = 0; i < readyEntries.length; i++) {
        if (clientDisconnected || res.destroyed) return undefined;
        const entry = readyEntries[i];
        const blockText = buildEpisodeSrtText(entry.segments, {
          lang: 'km',
          startCueIndex: cueIndex,
          offsetSec,
        });
        if (i > 0) {
          res.write('\n\n', 'utf8');
        }
        res.write(blockText, 'utf8');
        cueIndex += entry.segments.length;
        offsetSec += entry.durationSec;
      }
      res.end();
      return undefined;
    } catch (err) {
      if (!res.headersSent) {
        return res.status(500).json({ success: false, error: err.message });
      }
      if (!res.destroyed) {
        res.destroy(err);
      }
      return undefined;
    } finally {
      res.off('close', onClose);
    }
  });
}

module.exports = {
  registerSeriesSrtExportRoutes,
};
