'use strict';

/**
 * SRT-Khmer AI Translator Routes (/api/srt-translator)
 * Exposes the in-app srt-khmer skill pipeline (Story Analysis -> Chunk Translation -> Quality Gate)
 * with strict path containment for local downloaded SRT selection and SRT-KHMER downloads.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const { getDownloadBaseDir } = require('../services/ytDlpDownloadService');
const { getSkillFilesStatus } = require('../services/srtTranslator/srtSkillPromptBuilder');
const { getProviderAvailability } = require('../services/srtTranslator/srtTranslatorAiCaller');
const {
  DEFAULT_SRT_KHMER_DIR,
  startSrtTranslationJob,
  resumeSrtTranslationJob,
  cancelSrtTranslationJob,
  getSrtTranslationJob,
  listSrtTranslationJobs,
  listGeneratedKhmerSrts,
} = require('../services/srtTranslator/srtTranslatorEngine');

const router = express.Router();

const MAX_SRT_FILE_BYTES = 10 * 1024 * 1024; // 10MB cap

function isPathInsideRoot(candidatePath, allowedRoot) {
  const raw = String(candidatePath || '');
  if (!raw || raw.includes('\0')) return false;
  try {
    const resolvedRoot = fs.existsSync(allowedRoot)
      ? fs.realpathSync(path.resolve(String(allowedRoot || '')))
      : path.resolve(String(allowedRoot || ''));
    const resolvedCandidate = fs.existsSync(raw)
      ? fs.realpathSync(path.resolve(raw))
      : path.resolve(raw);
    const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    const normCand = process.platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
    const rel = path.relative(normRoot, normCand);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const segments = rel.split(/[\\/]+/);
    if (segments.some((seg) => seg.startsWith('.'))) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function resolveAllowedLocalSrtPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  if (!/\.srt$/i.test(rawPath.trim())) return null;
  const candidate = path.resolve(rawPath.trim());
  const allowedRoots = [getDownloadBaseDir(), DEFAULT_SRT_KHMER_DIR];
  const allowed = allowedRoots.some((root) => isPathInsideRoot(candidate, root));
  if (!allowed || !fs.existsSync(candidate)) return null;
  return candidate;
}

function scanDownloadedSrtFiles() {
  const baseDir = getDownloadBaseDir();
  if (!baseDir || !fs.existsSync(baseDir)) return [];
  const found = [];
  try {
    const folders = fs.readdirSync(baseDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const folder of folders) {
      const folderPath = path.join(baseDir, folder.name);
      let entries = [];
      try {
        entries = fs.readdirSync(folderPath, { withFileTypes: true });
      } catch (_) {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile() || !/\.srt$/i.test(ent.name)) continue;
        const fullPath = path.join(folderPath, ent.name);
        try {
          const st = fs.statSync(fullPath);
          found.push({
            folderName: folder.name,
            fileName: ent.name,
            filePath: fullPath,
            sizeBytes: st.size,
            updatedAt: st.mtimeMs,
          });
        } catch (_) {
          // skip unreadable file
        }
      }
    }
  } catch (_) {
    // ignore scan errors
  }
  return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60);
}

router.get('/status', (_req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({
      success: true,
      skill: getSkillFilesStatus(),
      providers: getProviderAvailability(),
      generatedFiles: listGeneratedKhmerSrts(),
      downloadedSrts: scanDownloadedSrtFiles(),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/start', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let primarySrtContent = typeof body.primarySrtContent === 'string' ? body.primarySrtContent : '';
    let primaryFileName = body.primaryFileName || 'subtitle.srt';

    if (!primarySrtContent.trim() && body.localFilePath) {
      const safePath = resolveAllowedLocalSrtPath(body.localFilePath);
      if (!safePath) {
        return res.status(400).json({
          success: false,
          error: 'រកមិនឃើញ File .srt ឬទីតាំង File មិនត្រូវបានអនុញ្ញាត!',
        });
      }
      const stat = fs.statSync(safePath);
      if (stat.size > MAX_SRT_FILE_BYTES) {
        return res.status(413).json({
          success: false,
          error: 'File .srt ធំពេក (កំណត់អតិបរមា 10MB)!',
        });
      }
      primarySrtContent = fs.readFileSync(safePath, 'utf8');
      primaryFileName = path.basename(safePath);
    }

    if (!primarySrtContent.trim()) {
      return res.status(400).json({
        success: false,
        error: 'សូម Upload ឬ ជ្រើសរើស File .srt ជាមុនសិន!',
      });
    }

    const { job, donePromise } = startSrtTranslationJob({
      primarySrtContent,
      primaryFileName,
      secondarySrtContent: typeof body.secondarySrtContent === 'string' ? body.secondarySrtContent : null,
      outputFileName: body.outputFileName || '',
      provider: body.provider || 'auto',
      modelName: body.modelName || null,
      apiKey: body.apiKey || null,
      customDirection: body.customDirection || '',
      chunkSize: body.chunkSize || 55,
      sourceLanguage: body.sourceLanguage || 'auto',
    });
    donePromise?.catch((bgErr) => {
      console.error('[SrtTranslatorRoute] Background job error:', bgErr?.message || bgErr);
    });

    res.status(202).json({ success: true, job });
  } catch (err) {
    const status = Number(err?.status) || 400;
    res.status(status).json({ success: false, error: err.message || 'មិនអាចចាប់ផ្តើមបកប្រែ .srt បានទេ' });
  }
});

router.get('/jobs', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({
    success: true,
    jobs: listSrtTranslationJobs(),
  });
});

router.get('/jobs/:jobId', (req, res) => {
  const job = getSrtTranslationJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: 'រកមិនឃើញ SRT Translator Job នេះទេ' });
  }
  res.set('Cache-Control', 'no-store').json({ success: true, job });
});

router.post('/jobs/:jobId/cancel', (req, res) => {
  const job = cancelSrtTranslationJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: 'រកមិនឃើញ SRT Translator Job នេះទេ' });
  }
  res.json({ success: true, job });
});

router.post('/jobs/:jobId/resume', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { job, donePromise } = resumeSrtTranslationJob(req.params.jobId, {
      provider: body.provider || undefined,
      modelName: body.modelName || null,
      apiKey: body.apiKey || null,
    });
    donePromise?.catch((bgErr) => {
      console.error('[SrtTranslatorRoute] Background resume error:', bgErr?.message || bgErr);
    });
    res.status(202).json({ success: true, job });
  } catch (err) {
    const status = Number(err?.status) || 400;
    res.status(status).json({ success: false, error: err.message || 'មិនអាចបន្ត Job បានទេ' });
  }
});

router.get('/read/:fileName', (req, res) => {
  const safeName = path.basename(String(req.params.fileName || ''));
  if (!safeName || !/\.srt$/i.test(safeName)) {
    return res.status(400).json({ success: false, error: 'Invalid SRT filename' });
  }
  const fullPath = path.join(DEFAULT_SRT_KHMER_DIR, safeName);
  if (!isPathInsideRoot(fullPath, DEFAULT_SRT_KHMER_DIR) || !fs.existsSync(fullPath)) {
    return res.status(404).json({ success: false, error: 'រកមិនឃើញ File .km.srt នេះទេ' });
  }
  const stat = fs.statSync(fullPath);
  if (stat.size > MAX_SRT_FILE_BYTES) {
    return res.status(413).json({ success: false, error: 'File .km.srt ធំពេក (max 10MB)' });
  }
  const content = fs.readFileSync(fullPath, 'utf8');
  res.set('Cache-Control', 'no-store').json({
    success: true,
    fileName: safeName,
    content,
  });
});

router.get('/download/:fileName', (req, res) => {
  const safeName = path.basename(String(req.params.fileName || ''));
  if (!safeName || !/\.srt$/i.test(safeName)) {
    return res.status(400).json({ success: false, error: 'Invalid SRT filename' });
  }
  const fullPath = path.join(DEFAULT_SRT_KHMER_DIR, safeName);
  if (!isPathInsideRoot(fullPath, DEFAULT_SRT_KHMER_DIR) || !fs.existsSync(fullPath)) {
    return res.status(404).json({ success: false, error: 'រកមិនឃើញ File .km.srt នេះទេ' });
  }
  res.download(fullPath, safeName);
});

module.exports = router;
