'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const {
  createRemoteVoiceGuard,
  verifyApiKeyConstantTime,
  isAllowedRemoteVoicePath,
  isLoopbackAddress,
} = require('../middleware/remoteVoiceAuth');
const { createVoiceRateLimiter } = require('../middleware/voiceRateLimit');
const {
  createVoiceJobService,
  resolveCueVoice,
  safeDownloadFilename,
} = require('../services/voiceJobService');
const { createVoiceJobRouter } = require('../routes/voiceJobRoutes');

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

async function startTestApp({ rateLimiter, service } = {}) {
  const { remoteVoiceGuard, requireVoiceJobsAuth } = createRemoteVoiceGuard({ rateLimiter });
  const app = express();
  app.use(remoteVoiceGuard);
  app.use('/api/voice-jobs', express.json({ limit: '1mb' }));
  app.use(express.json({ limit: '1mb' }));

  const systemRoutes = require('../routes/systemRoutes');
  app.use('/api/voice-jobs', createVoiceJobRouter({ service, authMiddleware: requireVoiceJobsAuth }));
  app.use('/api', systemRoutes);
  app.get('/api/series', (_req, res) => res.json({ success: true, series: [] }));
  app.post('/api/upload', (_req, res) => res.json({ success: true }));
  app.post('/api/render-video', (_req, res) => res.json({ success: true }));
  app.get('/uploads/test.mp3', (_req, res) => res.send('audio'));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function createFakeTtsBatch({ delayMs = 20, failCueIds = new Set() } = {}) {
  return async function fakeGenerateBatch(segments, audioDir, options = {}) {
    fs.mkdirSync(audioDir, { recursive: true });
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        options.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('TTS request cancelled'), { code: 'TTS_CANCELLED' }));
        }, { once: true });
      });
    }
    return segments.map((seg) => {
      if (seg.skipTts) {
        return { ...seg, ttsStatus: 'skipped_non_speech', audioPath: null, audioDurationSec: 0 };
      }
      if (failCueIds.has(String(seg.id))) {
        return { ...seg, _failed: true, ttsStatus: 'error', error: 'Simulated Edge TTS failure' };
      }
      const filePath = path.join(audioDir, `cue_${seg.id}_${seg.voiceId}.mp3`);
      // Write > 300 bytes dummy MP3 payload for test artifact validation
      fs.writeFileSync(filePath, Buffer.alloc(600, 0x41));
      return {
        ...seg,
        ttsStatus: 'ready',
        audioGenerated: true,
        audioPath: filePath,
        audioFileName: path.basename(filePath),
        actualVoiceId: seg.voiceId,
        voiceId: seg.voiceId,
        audioDurationSec: 1.25,
        finalAudioDuration: 1.25,
        appliedSpeed: seg.speed || 1.0,
      };
    });
  };
}

function createFakeMasterBuilder() {
  return async function fakeBuildMaster(_segments, masterPath) {
    fs.mkdirSync(path.dirname(masterPath), { recursive: true });
    fs.writeFileSync(masterPath, Buffer.alloc(1200, 0x42));
    return masterPath;
  };
}

async function pollUntilDone(baseUrl, jobId, headers = {}, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/voice-jobs/${jobId}`, { headers });
    const data = await res.json();
    if (['completed', 'partial', 'failed', 'cancelled'].includes(data.status)) {
      return { res, data };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for voice job ${jobId}`);
}

test('Auth helpers: loopback, constant-time compare, and remote voice-only allowlist', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('203.0.113.5'), false);
  assert.equal(isLoopbackAddress(''), false);

  assert.equal(verifyApiKeyConstantTime('secret-123', 'secret-123'), true);
  assert.equal(verifyApiKeyConstantTime('secret-124', 'secret-123'), false);
  assert.equal(verifyApiKeyConstantTime('short', 'very-long-secret-key'), false);
  assert.equal(verifyApiKeyConstantTime('', 'secret-123'), false);
  assert.equal(verifyApiKeyConstantTime('secret-123', ''), false);

  assert.equal(isAllowedRemoteVoicePath('/api/health'), true);
  assert.equal(isAllowedRemoteVoicePath('/api/voice-jobs'), true);
  assert.equal(isAllowedRemoteVoicePath('/api/voice-jobs/vj_12345678/download'), true);
  assert.equal(isAllowedRemoteVoicePath('/api/generate-audio'), true);
  assert.equal(isAllowedRemoteVoicePath('/api/series'), false);
  assert.equal(isAllowedRemoteVoicePath('/api/upload'), false);
  assert.equal(isAllowedRemoteVoicePath('/api/render-video'), false);
  assert.equal(isAllowedRemoteVoicePath('/api/gemini/keys-status'), false);
  assert.equal(isAllowedRemoteVoicePath('/uploads/projects/SS2/ep_1.mp4'), false);
  assert.equal(isAllowedRemoteVoicePath('/api/voice-jobs/../series'), false);
});

test('Voice job boy/girl resolution and filename sanitization', () => {
  assert.equal(resolveCueVoice({ gender: 'boy' }, 0).voiceId, 'km-KH-PisethNeural');
  assert.equal(resolveCueVoice({ gender: 'male' }, 0).voiceId, 'km-KH-PisethNeural');
  assert.equal(resolveCueVoice({ gender: 'ប្រុស' }, 0).voiceId, 'km-KH-PisethNeural');
  assert.equal(resolveCueVoice({ gender: 'girl' }, 0).voiceId, 'km-KH-SreymomNeural');
  assert.equal(resolveCueVoice({ gender: 'female' }, 0).voiceId, 'km-KH-SreymomNeural');
  assert.equal(resolveCueVoice({ gender: 'ស្រី' }, 0).voiceId, 'km-KH-SreymomNeural');
  assert.equal(resolveCueVoice({ voiceId: 'km-KH-SreymomNeural' }, 0).gender, 'girl');
  assert.throws(() => resolveCueVoice({ gender: 'robot' }, 0), /invalid gender/i);
  assert.throws(() => resolveCueVoice({ voiceId: 'en-US-AriaNeural' }, 0), /unsupported voiceId/i);
  assert.throws(() => resolveCueVoice({ gender: 'girl', voiceId: 'km-KH-PisethNeural' }, 0), /does not match/i);
  assert.equal(safeDownloadFilename('../ep 1\r\n.mp3'), 'ep_1_.mp3');
});

test('Localhost remains unchanged without key when remote auth env is off', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice_local_test_'));
  const service = createVoiceJobService({
    jobsRoot: tmpDir,
    generateBatchSegmentsAudio: createFakeTtsBatch({ delayMs: 5 }),
    createSynchronizedNarrationAudio: createFakeMasterBuilder(),
    getMediaDuration: async () => 2.5,
  });
  const appInfo = await startTestApp({ rateLimiter: createVoiceRateLimiter(), service });
  try {
    await withEnv({ VOICE_API_KEY: undefined, VOICE_AUTH_REQUIRED: undefined, REMOTE_VOICE_ONLY: undefined, RENDER: undefined }, async () => {
      const healthRes = await fetch(`${appInfo.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.status, 'ok');
      assert.equal('models' in healthJson, true);

      const seriesRes = await fetch(`${appInfo.baseUrl}/api/series`);
      assert.equal(seriesRes.status, 200);

      // Proxy forwarding header forces auth fail-closed even on 127.0.0.1!
      const proxiedRes = await fetch(`${appInfo.baseUrl}/api/series`, {
        headers: { 'x-forwarded-for': '203.0.113.10', Host: 'localhost:5000' },
      });
      assert.equal(proxiedRes.status, 401);
    });
  } finally {
    service.shutdown();
    await appInfo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Remote mode enforces fail-closed 401, allows health minimal, blocks non-voice routes with 403', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice_auth_test_'));
  const service = createVoiceJobService({
    jobsRoot: tmpDir,
    generateBatchSegmentsAudio: createFakeTtsBatch({ delayMs: 5 }),
    createSynchronizedNarrationAudio: createFakeMasterBuilder(),
    getMediaDuration: async () => 2.5,
  });
  const limiter = createVoiceRateLimiter({ submitLimit: 10, generalLimit: 50, authFailLimit: 20 });
  const appInfo = await startTestApp({ rateLimiter: limiter, service });
  const apiKey = 'test-render-voice-secret-key-987654';

  try {
    // 1. Fail-closed when VOICE_AUTH_REQUIRED=true and VOICE_API_KEY is unset
    await withEnv({ VOICE_AUTH_REQUIRED: 'true', REMOTE_VOICE_ONLY: 'true', VOICE_API_KEY: undefined }, async () => {
      const res = await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices`);
      assert.equal(res.status, 401);
      const data = await res.json();
      assert.equal(data.code, 'VOICE_API_KEY_NOT_CONFIGURED');
    });

    // 2. With key configured
    await withEnv({ VOICE_AUTH_REQUIRED: 'true', REMOTE_VOICE_ONLY: 'true', VOICE_API_KEY: apiKey }, async () => {
      // Minimal health check stays public for Render probes without leaking key counts
      const healthRes = await fetch(`${appInfo.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthData = await healthRes.json();
      assert.equal(healthData.mode, 'remote_voice_only');
      assert.equal('activeKeysCount' in healthData, false);
      assert.equal('models' in healthData, false);

      // Missing key -> 401
      assert.equal((await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices`)).status, 401);
      assert.equal((await fetch(`${appInfo.baseUrl}/api/series`)).status, 401);
      assert.equal((await fetch(`${appInfo.baseUrl}/uploads/test.mp3`)).status, 401);

      // Wrong key -> 401
      assert.equal((await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices`, {
        headers: { 'x-api-key': 'wrong-key' },
      })).status, 401);

      // Query param API key rejected -> 401
      assert.equal((await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices?apiKey=${apiKey}`)).status, 401);

      // Valid x-api-key & Bearer work on voice routes
      const xKeyRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices`, {
        headers: { 'x-api-key': apiKey },
      });
      assert.equal(xKeyRes.status, 200);
      const voicesJson = await xKeyRes.json();
      assert.equal(voicesJson.genderMap.boy, 'km-KH-PisethNeural');
      assert.equal(voicesJson.genderMap.girl, 'km-KH-SreymomNeural');

      const bearerRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      assert.equal(bearerRes.status, 200);

      // Valid key still blocked (403) on non-voice routes when REMOTE_VOICE_ONLY=true
      assert.equal((await fetch(`${appInfo.baseUrl}/api/series`, { headers: { 'x-api-key': apiKey } })).status, 403);
      assert.equal((await fetch(`${appInfo.baseUrl}/api/upload`, { method: 'POST', headers: { 'x-api-key': apiKey } })).status, 403);
      assert.equal((await fetch(`${appInfo.baseUrl}/api/render-video`, { method: 'POST', headers: { 'x-api-key': apiKey } })).status, 403);
      assert.equal((await fetch(`${appInfo.baseUrl}/uploads/test.mp3`, { headers: { 'x-api-key': apiKey } })).status, 403);
    });
  } finally {
    service.shutdown();
    await appInfo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Voice job API: submit boy/girl cues, idempotency, poll, download master/cue/manifest, delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice_jobs_flow_'));
  const service = createVoiceJobService({
    jobsRoot: tmpDir,
    generateBatchSegmentsAudio: createFakeTtsBatch({ delayMs: 25 }),
    createSynchronizedNarrationAudio: createFakeMasterBuilder(),
    getMediaDuration: async () => 3.75,
  });
  const appInfo = await startTestApp({ rateLimiter: createVoiceRateLimiter({ submitLimit: 20, generalLimit: 100 }), service });
  const apiKey = 'jarvis-test-key-xyz';
  const headers = { 'x-api-key': apiKey, 'Content-Type': 'application/json' };

  try {
    await withEnv({ VOICE_AUTH_REQUIRED: 'true', REMOTE_VOICE_ONLY: 'true', VOICE_API_KEY: apiKey }, async () => {
      const payload = {
        seriesId: 'SS2',
        episodeId: 'ep_6',
        cues: [
          { id: 1, text: 'សួស្តីបង!', gender: 'girl', startSec: 0.2, endSec: 1.5 },
          { id: 2, text: 'បាទ អូនទៅណា?', gender: 'boy', startSec: 1.6, endSec: 3.0 },
          { id: 3, text: '哈哈', gender: 'girl', skipTts: true, startSec: 3.1, endSec: 3.6 },
        ],
      };

      const submitRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'ep6-run-1' },
        body: JSON.stringify(payload),
      });
      assert.equal(submitRes.status, 202);
      const submitted = await submitRes.json();
      assert.match(submitted.jobId, /^vj_/);
      assert.equal(submitted.totalCues, 3);
      assert.equal(submitted.spokenCues, 2);
      assert.equal(submitted.skippedCues, 1);

      // Idempotent replay with same payload returns 200 and same jobId
      const replayRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'ep6-run-1' },
        body: JSON.stringify(payload),
      });
      assert.equal(replayRes.status, 200);
      const replayed = await replayRes.json();
      assert.equal(replayed.reused, true);
      assert.equal(replayed.jobId, submitted.jobId);

      // Reused idempotency key with different payload -> 422
      const mismatchRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'ep6-run-1' },
        body: JSON.stringify({ ...payload, episodeId: 'ep_7' }),
      });
      assert.equal(mismatchRes.status, 422);

      // Invalid jobId -> 400
      assert.equal((await fetch(`${appInfo.baseUrl}/api/voice-jobs/bad_id`, { headers })).status, 400);

      // Poll until done
      const { data: done } = await pollUntilDone(appInfo.baseUrl, submitted.jobId, headers);
      assert.equal(done.status, 'completed');
      assert.equal(done.progress.succeeded, 2);
      assert.equal(done.progress.skipped, 1);
      assert.equal(done.progress.failed, 0);
      assert.equal(done.master.ready, true);
      assert.equal(done.master.durationSec, 3.75);
      assert.equal(done.cues[0].voiceId, 'km-KH-SreymomNeural');
      assert.equal(done.cues[1].voiceId, 'km-KH-PisethNeural');
      assert.equal(done.cues[2].status, 'skipped');

      // Download master MP3
      const masterRes = await fetch(`${appInfo.baseUrl}${done.master.downloadUrl}`, { headers });
      assert.equal(masterRes.status, 200);
      assert.equal(masterRes.headers.get('content-type'), 'audio/mpeg');
      assert.match(masterRes.headers.get('content-disposition'), /attachment; filename="ep_6_voice_master\.mp3"/);
      assert.equal((await masterRes.arrayBuffer()).byteLength, 1200);

      // Download individual cue MP3
      const cueRes = await fetch(`${appInfo.baseUrl}${done.cues[0].downloadUrl}`, { headers });
      assert.equal(cueRes.status, 200);
      assert.match(cueRes.headers.get('content-disposition'), /ep_6_cue_1_girl\.mp3/);
      assert.equal((await cueRes.arrayBuffer()).byteLength, 600);

      // Download manifest
      const manRes = await fetch(`${appInfo.baseUrl}${done.manifestDownloadUrl}`, { headers });
      assert.equal(manRes.status, 200);
      const manData = await manRes.json();
      assert.equal(manData.jobId, submitted.jobId);

      // Delete removes disk directory
      const jobDir = path.join(tmpDir, submitted.jobId);
      assert.equal(fs.existsSync(jobDir), true);
      const delRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs/${submitted.jobId}`, { method: 'DELETE', headers });
      assert.equal(delRes.status, 200);
      assert.equal(fs.existsSync(jobDir), false);
    });
  } finally {
    service.shutdown();
    await appInfo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Queue limits, validation guards, rate limits, and auth-fail lockout return 400/429', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice_limits_test_'));
  const service = createVoiceJobService({
    jobsRoot: tmpDir,
    limits: { concurrency: 1, maxQueue: 2, maxCues: 2, maxCueChars: 20, maxTotalChars: 35, ttlMs: 60000, maxStored: 10 },
    generateBatchSegmentsAudio: createFakeTtsBatch({ delayMs: 120 }),
    createSynchronizedNarrationAudio: createFakeMasterBuilder(),
    getMediaDuration: async () => 1.0,
  });
  const limiter = createVoiceRateLimiter({ submitLimit: 2, generalLimit: 50, authFailLimit: 2 });
  const appInfo = await startTestApp({ rateLimiter: limiter, service });
  const apiKey = 'limit-test-key';
  const headers = { 'x-api-key': apiKey, 'Content-Type': 'application/json' };

  try {
    await withEnv({ VOICE_AUTH_REQUIRED: 'true', REMOTE_VOICE_ONLY: 'true', VOICE_API_KEY: apiKey }, async () => {
      // Cue count > maxCues (2) -> 400
      const tooManyRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          cues: [
            { id: 1, text: 'មួយ', gender: 'boy' },
            { id: 2, text: 'ពីរ', gender: 'girl' },
            { id: 3, text: 'បី', gender: 'boy' },
          ],
        }),
      });
      assert.equal(tooManyRes.status, 400);

      // Reset submit bucket after validation-400 check so the next 2 submits test queue fill + 3rd hits 429
      limiter.clear();

      // Fill queue (2 allowed submits within rate limit)
      const q1 = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cues: [{ id: 1, text: 'សួស្តី', gender: 'boy' }] }),
      });
      assert.equal(q1.status, 202);
      const j1 = await q1.json();

      const q2 = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cues: [{ id: 1, text: 'ចាស', gender: 'girl' }] }),
      });
      assert.equal(q2.status, 202);
      const j2 = await q2.json();

      // 3rd submit within 1 min hits submit rate limit -> 429
      const rateLimitedRes = await fetch(`${appInfo.baseUrl}/api/voice-jobs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cues: [{ id: 1, text: 'អរគុណ', gender: 'boy' }] }),
      });
      assert.equal(rateLimitedRes.status, 429);
      assert.equal(Boolean(rateLimitedRes.headers.get('retry-after')), true);

      // Queue full check directly on service (maxQueue=2 active)
      assert.throws(
        () => service.submitJob({ cues: [{ id: 1, text: 'តេស្ត', gender: 'boy' }] }),
        (err) => err.status === 429 && err.code === 'VOICE_QUEUE_FULL'
      );

      // Cancel both jobs cleanly
      await fetch(`${appInfo.baseUrl}/api/voice-jobs/${j2.jobId}`, { method: 'DELETE', headers });
      await fetch(`${appInfo.baseUrl}/api/voice-jobs/${j1.jobId}`, { method: 'DELETE', headers });
    });

    // Separate rate-limit lockout test for auth brute force
    limiter.clear();
    await withEnv({ VOICE_AUTH_REQUIRED: 'true', REMOTE_VOICE_ONLY: 'true', VOICE_API_KEY: apiKey }, async () => {
      assert.equal((await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices`, { headers: { 'x-api-key': 'bad1' } })).status, 401);
      assert.equal((await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices`, { headers: { 'x-api-key': 'bad2' } })).status, 401);
      const locked = await fetch(`${appInfo.baseUrl}/api/voice-jobs/voices`, { headers: { 'x-api-key': 'bad3' } });
      assert.equal(locked.status, 429);
      const lockData = await locked.json();
      assert.equal(lockData.code, 'TOO_MANY_AUTH_FAILURES');
    });
  } finally {
    service.shutdown();
    await appInfo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
