const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');

const {
  uploadsDir,
  getFileSha256,
  sanitizeProjectName,
  sanitizeEpisodeId,
  resolveMediaFile,
  resolveMediaFileAsync,
} = require('../utils/pathUtils');
const episodeService = require('../services/episodeService');
const { sanitizeIdentifier } = require('../services/pipeline/stages/stage1_ingestEpisode');
const { getSafeCliPath } = require('../services/ffmpeg/ffmpegProbeAndFrames');
const { renderDubbedVideoWithDucking } = require('../services/ffmpegService');
const { createSynchronizedNarrationAudio } = require('../services/ffmpeg/ffmpegAudioMixAndDucking');

test('Phase 2A: sanitizeProjectName, sanitizeEpisodeId, and sanitizeIdentifier block "." and ".." traversal', async () => {
  for (const malicious of ['..', '.', '...', '../..', '..\\..', '/..', './..', '  ..  ']) {
    const p1 = sanitizeProjectName(malicious);
    const e1 = sanitizeEpisodeId(malicious);
    const s1 = sanitizeIdentifier(malicious, 'series_default');

    for (const val of [p1, e1, s1]) {
      assert.ok(val && val !== '.' && val !== '..' && !val.includes('..') && !val.includes('/') && !val.includes('\\'),
        `Sanitizer leaked unsafe identifier "${val}" for input "${malicious}"`);
    }
  }

  // Legitimate Khmer/Chinese/versioned names remain intact
  assert.equal(sanitizeProjectName('My Drama v2.0'), 'My_Drama_v2.0');
  assert.equal(sanitizeEpisodeId('ep_12'), 'ep_12');

  // Verify episodeService.deleteSeries('..') and deleteEpisode(id, '..') NEVER delete parent folders
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phase2a_del_guard_'));
  const projectsDir = path.join(tempRoot, 'projects');
  const sentinelOutside = path.join(tempRoot, 'sentinel.txt');
  const validSeries = path.join(projectsDir, 'safe_series');
  fs.mkdirSync(path.join(validSeries, 'episodes', 'ep_1'), { recursive: true });
  fs.writeFileSync(sentinelOutside, 'must-survive');
  fs.writeFileSync(path.join(validSeries, 'series.json'), JSON.stringify({ id: 'safe_series', episodes: [{ id: 'ep_1', episodeNumber: 1 }] }));
  try {
    const delSeriesRes = await episodeService.deleteSeries('..', { projectsDir });
    assert.equal(delSeriesRes.success, false, 'deleteSeries("..") must be explicitly rejected');
    assert.ok(fs.existsSync(sentinelOutside), 'deleteSeries("..") must never delete parent directory');
    assert.ok(fs.existsSync(validSeries), 'deleteSeries("..") must never wipe sibling projects');

    const delEpRes = await episodeService.deleteEpisode('safe_series', '..', { projectsDir });
    assert.equal(delEpRes.success, false, 'deleteEpisode(series, "..") must be explicitly rejected');
    assert.ok(fs.existsSync(validSeries), 'deleteEpisode(series, "..") must never delete series directory');
    assert.ok(fs.existsSync(path.join(validSeries, 'episodes', 'ep_1')), 'ep_1 must survive deleteEpisode("..")');
    assert.ok(fs.existsSync(path.join(validSeries, 'series.json')), 'series.json must survive deleteEpisode("..")');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Phase 2A: resolveMediaFile and resolveMediaFileAsync enforce uploadsDir containment', async () => {
  const outsideFile = path.resolve(__dirname, '../server.js');
  assert.ok(fs.existsSync(outsideFile), 'Test fixture backend/server.js must exist');

  // Out-of-root absolute & relative traversal inputs must be rejected (null)
  assert.equal(resolveMediaFile(outsideFile), null);
  assert.equal(await resolveMediaFileAsync(outsideFile), null);
  assert.equal(resolveMediaFile('../../backend/server.js'), null);
  assert.equal(await resolveMediaFileAsync('../../backend/server.js'), null);
  assert.equal(resolveMediaFile('/uploads/../../backend/server.js'), null);
  assert.equal(await resolveMediaFileAsync('/uploads/../../backend/server.js'), null);
  assert.equal(resolveMediaFile('.env'), null);
  assert.equal(await resolveMediaFileAsync('.env'), null);
  assert.equal(resolveMediaFile('foo\0bar.mp4'), null);

  // Valid file inside uploadsDir resolves cleanly via relative, /uploads/ URL, and absolute in-tree path
  const tmpName = `_tmp_phase2a_resolve_${Date.now()}.mp4`;
  const tmpInside = path.join(uploadsDir, tmpName);
  fs.writeFileSync(tmpInside, 'dummy-video-bytes');
  try {
    assert.equal(path.resolve(resolveMediaFile(tmpName)), path.resolve(tmpInside));
    assert.equal(path.resolve(await resolveMediaFileAsync(tmpName)), path.resolve(tmpInside));
    assert.equal(path.resolve(resolveMediaFile(`/uploads/${tmpName}`)), path.resolve(tmpInside));
    assert.equal(path.resolve(await resolveMediaFileAsync(`/uploads/${tmpName}`)), path.resolve(tmpInside));
    assert.equal(path.resolve(resolveMediaFile(tmpInside)), path.resolve(tmpInside));
    assert.equal(path.resolve(await resolveMediaFileAsync(tmpInside)), path.resolve(tmpInside));
  } finally {
    fs.rmSync(tmpInside, { force: true });
  }
});

test('Phase 2A: getFileSha256 streams file hash asynchronously without fs.readFileSync', async () => {
  const tmpFile = path.join(os.tmpdir(), `phase2a_sha_${Date.now()}.bin`);
  const payload = Buffer.from('khmer-ai-dubbing-streaming-sha256-test-payload');
  const expected = crypto.createHash('sha256').update(payload).digest('hex');
  fs.writeFileSync(tmpFile, payload);
  try {
    const promise = getFileSha256(tmpFile);
    assert.equal(typeof promise?.then, 'function', 'getFileSha256 must return a Promise');
    const actual = await promise;
    assert.equal(actual, expected);
    assert.equal(await getFileSha256(path.join(os.tmpdir(), 'definitely_missing_file_phase2a.bin')), null);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }

  const pathUtilsSrc = fs.readFileSync(path.resolve(__dirname, '../utils/pathUtils.js'), 'utf8');
  assert.match(pathUtilsSrc, /fs\.createReadStream\(filePath\)/);
});

test('Phase 2A: getSafeCliPath resolves Unicode + shell metacharacter path safely without cmd.exe /c', () => {
  const probeSrc = fs.readFileSync(path.resolve(__dirname, '../services/ffmpeg/ffmpegProbeAndFrames.js'), 'utf8');
  assert.doesNotMatch(probeSrc, /execSync\(\s*`cmd\.exe\s+\/c/i, 'Must not invoke execSync("cmd.exe /c ...")');

  if (process.platform === 'win32') {
    const markerFile = path.join(os.tmpdir(), `phase2a_injected_${Date.now()}.txt`);
    const nastyDir = path.join(os.tmpdir(), `kads_រឿង_&echo_pwn_${Date.now()}`);
    const nastyFile = path.join(nastyDir, 'ភាគ_1.mp4');
    fs.mkdirSync(nastyDir, { recursive: true });
    fs.writeFileSync(nastyFile, 'x');
    try {
      const resolved = getSafeCliPath(nastyFile);
      assert.ok(resolved && fs.existsSync(resolved), 'Resolved CLI path must exist on disk');
      assert.equal(fs.existsSync(markerFile), false, 'Shell metacharacters must never execute');
    } finally {
      fs.rmSync(nastyDir, { recursive: true, force: true });
      fs.rmSync(markerFile, { force: true });
    }
  }
});

test('Phase 2A: Multer blocks spoofed MIME .html/.svg uploads and ignores malicious originalFilename extension', async () => {
  const systemRoutes = require('../routes/systemRoutes');
  const app = express();
  app.use('/api', systemRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const createdFiles = [];
  try {
    // 1. Spoofed video/mp4 MIME with .html filename must be rejected (HTTP 400)
    const htmlForm = new FormData();
    htmlForm.append('video', new Blob(['<script>alert(1)</script>'], { type: 'video/mp4' }), 'payload.html');
    const htmlRes = await fetch(`http://127.0.0.1:${port}/api/upload`, { method: 'POST', body: htmlForm });
    assert.equal(htmlRes.status, 400, 'Spoofed MIME .html video upload must be rejected');

    // 2. Spoofed audio/mpeg MIME with .svg filename on /api/upload-custom-bgm must be rejected (HTTP 400)
    const svgForm = new FormData();
    svgForm.append('file', new Blob(['<svg onload="alert(1)"/>'], { type: 'audio/mpeg' }), 'bad.svg');
    const svgRes = await fetch(`http://127.0.0.1:${port}/api/upload-custom-bgm`, { method: 'POST', body: svgForm });
    assert.equal(svgRes.status, 400, 'Spoofed MIME .svg BGM upload must be rejected');

    // 3. Valid .mp4 upload with malicious req.body.originalFilename="evil.html" must save as .mp4, NOT .html
    const safeSeries = `tmp_phase2a_upload_${Date.now()}`;
    const okForm = new FormData();
    okForm.append('seriesId', safeSeries);
    okForm.append('episodeId', 'ep_1');
    okForm.append('originalFilename', 'evil.html');
    okForm.append('video', new Blob([Buffer.alloc(32, 0)], { type: 'video/mp4' }), 'clean.mp4');
    const okRes = await fetch(`http://127.0.0.1:${port}/api/upload`, { method: 'POST', body: okForm });
    const okBody = await okRes.json();
    assert.equal(okRes.status, 200);
    assert.match(okBody.videoUrl, /\.mp4$/i, 'Saved video URL must end with allowlisted .mp4, not .html');
    assert.doesNotMatch(okBody.videoUrl, /\.html$/i);
    createdFiles.push(path.join(uploadsDir, 'projects', okBody.seriesId || safeSeries));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const dir of createdFiles) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Phase 2A: P0 fixes verified (batchExportService isMergeMode order, scriptRoutes res.on close, async rejections)', async () => {
  const batchSrc = fs.readFileSync(path.resolve(__dirname, '../services/batchExportService.js'), 'utf8');
  const declIdx = batchSrc.indexOf('const isMergeMode = job.mode === "merge";');
  const useIdx = batchSrc.indexOf('const applyAdToMerged = Boolean(rawVideoAd?.enabled && isMergeMode');
  assert.ok(declIdx > 0 && useIdx > declIdx, 'isMergeMode must be declared before applyAdToMerged');

  const scriptSrc = fs.readFileSync(path.resolve(__dirname, '../routes/scriptRoutes.js'), 'utf8');
  assert.match(scriptSrc, /res\.on\('close',\s*onClientClose\)/);
  assert.match(scriptSrc, /res\.off\('close',\s*onClientClose\)/);
  assert.doesNotMatch(scriptSrc, /req\.on\('close',\s*onClientClose\)/);

  // Refactored async functions cleanly reject invalid inputs instead of hanging
  await assert.rejects(
    () => renderDubbedVideoWithDucking({ inputVideoPath: path.join(os.tmpdir(), 'missing_phase2a.mp4') }),
    /រកមិនឃើញវីដេអូដើម/
  );
  await assert.rejects(
    () => createSynchronizedNarrationAudio([], path.join(os.tmpdir(), 'out_phase2a.mp3')),
    /No segments provided/
  );
});

test('Phase 2A: audioRoutes autofit-speed blocks arbitrary rawAudioPath outside allowed audio directories', async (t) => {
  const audioSrc = fs.readFileSync(path.resolve(__dirname, '../routes/audio/audioAutoFitHandler.js'), 'utf8');
  const persistenceSrc = fs.readFileSync(path.resolve(__dirname, '../routes/audio/audioAutoFitPersistence.js'), 'utf8');
  assert.match(audioSrc, /resolveAutoFitSegmentAudioPath\(seg, scope, isAllowedAutoFitAudioPath\)/);
  assert.match(persistenceSrc, /resolved && allow\(resolved\)/);
  assert.match(persistenceSrc, /scopedResolved && allow\(scopedResolved\)/);
  assert.match(persistenceSrc, /resolvedUnscoped && allow\(resolvedUnscoped\)/);
  assert.match(persistenceSrc, /resolvedCache && allow\(resolvedCache\)/);

  // Live HTTP test: even if client sends rawAudioPath pointing to backend/server.js, it is NOT copied over target mp3
  const audioRoutes = require('../routes/audioRoutes');
  const seriesId = `_tmp_phase2a_autofit_${Date.now()}`;
  const sanitizedSeriesId = sanitizeProjectName(seriesId);
  const cleanupTestDirs = () => {
    for (const dirName of new Set([seriesId, sanitizedSeriesId])) {
      try {
        fs.rmSync(path.join(uploadsDir, 'projects', dirName), { recursive: true, force: true });
      } catch (_) {}
    }
  };
  t.after(cleanupTestDirs);
  const epId = 'ep_1';
  const epAudioDir = path.join(uploadsDir, 'projects', sanitizedSeriesId, 'episodes', epId, 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });
  const targetMp3 = path.join(epAudioDir, 'ep_1_seg_1_test.mp3');
  const originalContent = Buffer.from('original-mp3-placeholder');
  fs.writeFileSync(targetMp3, originalContent);

  const seriesMeta = {
    id: seriesId,
    title: seriesId,
    episodes: [{
      id: epId,
      episodeNumber: 1,
      title: 'EP1',
      scriptData: {
        segments: [{
          id: 1,
          startSec: 0,
          endSec: 1.0,
          khmerText: 'សួស្តី',
          audioPath: targetMp3,
          audioUrl: `/uploads/projects/${seriesId}/episodes/${epId}/audio/ep_1_seg_1_test.mp3`,
          audioDurationSec: 2.5,
          appliedSpeed: 1.2,
        }],
      },
    }],
  };
  await episodeService.saveSeriesMetadataAsync(seriesMeta);

  const app = express();
  app.use(express.json());
  app.use('/api', audioRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/audio/autofit-speed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seriesId,
        episodeId: epId,
        segments: [{
          id: 1,
          startSec: 0,
          endSec: 1.0,
          khmerText: 'សួស្តី',
          audioPath: targetMp3,
          audioUrl: `/uploads/projects/${seriesId}/episodes/${epId}/audio/ep_1_seg_1_test.mp3`,
          rawAudioPath: path.resolve(__dirname, '../server.js'),
          audioDurationSec: 2.5,
          appliedSpeed: 1.2,
        }],
      }),
    });
    assert.ok(resp.status === 200 || resp.status === 400);
    // Critical security invariant: backend/server.js content must NEVER have been copied into targetMp3
    const afterBytes = fs.readFileSync(targetMp3);
    assert.equal(afterBytes.toString('utf8').includes('express'), false, 'Outside file must never be copied into uploads/');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanupTestDirs();
  }
});
