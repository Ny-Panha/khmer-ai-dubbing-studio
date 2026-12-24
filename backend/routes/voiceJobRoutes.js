'use strict';

const fs = require('node:fs');
const express = require('express');
const { defaultVoiceJobService, safeDownloadFilename } = require('../services/voiceJobService');

function sendJobError(res, err) {
  const status = Number(err?.status || err?.statusCode);
  const statusCode = Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;
  if (err?.retryAfterSec) {
    res.setHeader('Retry-After', String(err.retryAfterSec));
  }
  return res.status(statusCode).json({
    success: false,
    code: err?.code || (statusCode === 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST'),
    error: statusCode === 500 ? 'Internal voice job error.' : String(err?.message || 'Request failed.'),
    ...(err?.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}),
  });
}

function streamAudioAttachment(req, res, { filePath, fileName, contentType }) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    return res.status(404).json({
      success: false,
      code: 'AUDIO_FILE_MISSING',
      error: 'Audio file is no longer available.',
    });
  }
  const safeName = safeDownloadFilename(fileName, 'voice.mp3');
  res.setHeader('Content-Type', contentType || 'audio/mpeg');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'HEAD') return res.end();

  const stream = fs.createReadStream(filePath);
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  req.on('aborted', cleanup);
  res.on('close', cleanup);
  stream.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.status(500).json({ success: false, code: 'STREAM_ERROR', error: 'Failed to stream audio file.' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  return stream.pipe(res);
}

function createVoiceJobRouter({ service = defaultVoiceJobService, authMiddleware } = {}) {
  const router = express.Router();

  if (typeof authMiddleware === 'function') {
    router.use(authMiddleware);
  }

  router.get('/voices', (_req, res) => {
    return res.json({
      success: true,
      ...service.getVoicesCatalog(),
    });
  });

  router.get('/', (_req, res) => {
    return res.json({
      success: true,
      ...service.listJobs(),
    });
  });

  router.post('/', (req, res) => {
    try {
      const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();
      const { reused, job } = service.submitJob(req.body, { idempotencyKey });
      return res.status(reused ? 200 : 202).json({
        ...job,
        reused,
        totalCues: job.progress.total,
        spokenCues: job.progress.spokenTotal,
        skippedCues: job.cues.filter((c) => c.status === 'skipped').length,
      });
    } catch (err) {
      return sendJobError(res, err);
    }
  });

  router.get('/:jobId', (req, res) => {
    try {
      const job = service.getJob(req.params.jobId);
      if (!job) {
        return res.status(404).json({
          success: false,
          code: 'JOB_NOT_FOUND',
          error: 'Voice job not found or expired.',
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json(job);
    } catch (err) {
      return sendJobError(res, err);
    }
  });

  router.get('/:jobId/manifest', (req, res) => {
    try {
      const job = service.getJob(req.params.jobId);
      if (!job) {
        return res.status(404).json({
          success: false,
          code: 'JOB_NOT_FOUND',
          error: 'Voice job not found or expired.',
        });
      }
      const safeName = `${safeDownloadFilename(job.episodeId, 'ep')}_voice_manifest.json`;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.send(JSON.stringify(job, null, 2));
    } catch (err) {
      return sendJobError(res, err);
    }
  });

  router.get('/:jobId/cues/:cueId', (req, res) => {
    try {
      const fileInfo = service.resolveCueDownload(req.params.jobId, req.params.cueId);
      return streamAudioAttachment(req, res, fileInfo);
    } catch (err) {
      return sendJobError(res, err);
    }
  });

  router.get('/:jobId/download', (req, res) => {
    try {
      const format = String(req.query.format || 'master').trim().toLowerCase();
      const cueParam = req.query.cue !== undefined ? String(req.query.cue).trim() : '';

      if (cueParam) {
        const fileInfo = service.resolveCueDownload(req.params.jobId, cueParam);
        return streamAudioAttachment(req, res, fileInfo);
      }
      if (format === 'manifest' || format === 'json') {
        const job = service.getJob(req.params.jobId);
        if (!job) {
          return res.status(404).json({
            success: false,
            code: 'JOB_NOT_FOUND',
            error: 'Voice job not found or expired.',
          });
        }
        const safeName = `${safeDownloadFilename(job.episodeId, 'ep')}_voice_manifest.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(JSON.stringify(job, null, 2));
      }
      if (format !== 'master') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_FORMAT',
          error: 'Unsupported download format. Use master, manifest, or ?cue=<id>.',
        });
      }
      const fileInfo = service.resolveMasterDownload(req.params.jobId);
      return streamAudioAttachment(req, res, fileInfo);
    } catch (err) {
      return sendJobError(res, err);
    }
  });

  router.delete('/:jobId', (req, res) => {
    try {
      const result = service.cancelOrDeleteJob(req.params.jobId);
      if (!result) {
        return res.status(404).json({
          success: false,
          code: 'JOB_NOT_FOUND',
          error: 'Voice job not found or expired.',
        });
      }
      return res.json({ success: true, ...result });
    } catch (err) {
      return sendJobError(res, err);
    }
  });

  return router;
}

module.exports = {
  createVoiceJobRouter,
};
