'use strict';
const fs = require('node:fs');
const path = require('node:path');

const uploadsRoot = path.resolve(__dirname, '..', 'uploads');
function inside(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

// Every invocation owns a unique workspace. No sweeping of real project data.
function createUploadWorkspace(kind, { root = uploadsRoot } = {}) {
  if (!['tts', 'tests'].includes(kind)) throw new Error('Unknown temporary upload workspace');
  const parent = path.join(root, 'temp', kind);
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, kind + '-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) };
}

function createTtsTempWorkspace(outputPath) {
  const destination = path.resolve(path.dirname(outputPath));
  // Tests with private output roots must never write into production uploads.
  const testRoot = path.join(uploadsRoot, 'temp', 'tests');
  const root = inside(uploadsRoot, destination) && !inside(testRoot, destination) ? uploadsRoot : destination;
  const workspace = createUploadWorkspace('tts', { root });
  return {
    tempPath: path.join(workspace.dir, 'speech.mp3'),
    cleanup: () => {
      try { workspace.cleanup(); } catch (err) {
        // Do not mask a provider error; the workspace remains isolated.
        console.warn('[TTS] temporary workspace cleanup failed:', err.code || err.message);
      }
    },
  };
}

module.exports = { createUploadWorkspace, createTtsTempWorkspace };
