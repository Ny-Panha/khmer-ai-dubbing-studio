'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const nodeModule = require('node:module');
const { fileURLToPath, pathToFileURL } = require('node:url');

function createJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : (status === 409 ? 'Conflict' : 'Error'),
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  };
}

let cachedRunnerModule = null;
let deregisterHook = null;

async function loadSingleEpisodeRunners() {
  if (cachedRunnerModule) return cachedRunnerModule;

  if (typeof nodeModule.registerHooks === 'function') {
    const hookHandle = nodeModule.registerHooks({
      resolve(specifier, context, nextResolve) {
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const base = path.resolve(parentDir, specifier);
          for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return { url: pathToFileURL(candidate).href, shortCircuit: true };
            }
          }
        }
        return nextResolve(specifier, context);
      },
    });
    deregisterHook = () => hookHandle.deregister();
  } else if (typeof nodeModule.register === 'function') {
    const loaderSrc = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { fileURLToPath, pathToFileURL } from 'node:url';",
      'export async function resolve(specifier, context, nextResolve) {',
      "  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {",
      '    const parentDir = path.dirname(fileURLToPath(context.parentURL));',
      '    const base = path.resolve(parentDir, specifier);',
      "    for (const candidate of [base, base + '.js', path.join(base, 'index.js')]) {",
      '      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {',
      '        return { url: pathToFileURL(candidate).href, shortCircuit: true };',
      '      }',
      '    }',
      '  }',
      '  return nextResolve(specifier, context);',
      '}',
    ].join('\n');
    nodeModule.register(`data:text/javascript;base64,${Buffer.from(loaderSrc).toString('base64')}`);
  }

  const runnersUrl = pathToFileURL(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js')
  ).href;
  cachedRunnerModule = await import(runnersUrl);
  return cachedRunnerModule;
}

function createRunnerCtx() {
  const runnerUpdates = [];
  const patchedEpisodes = [];
  let liveStats = { translate: {}, repair: {}, compact: {}, demucs: {}, tts: {}, autofit: {} };
  const activeEps = new Set();

  return {
    runnerUpdates,
    patchedEpisodes,
    getLiveStats: () => liveStats,
    activeEps,
    ctx: {
      seriesId: 'series_conflict',
      updateRunnerState: (step, patch) => {
        const resolved = typeof patch === 'function' ? patch({ currentEpId: 'ep_63', status: 'running' }) : patch;
        runnerUpdates.push({ step, patch: resolved });
      },
      setRunnerLiveStats: (updater) => {
        liveStats = typeof updater === 'function' ? updater(liveStats) : updater;
      },
      markEpisodeActive: (epId) => activeEps.add(epId),
      markEpisodeInactive: (epId) => activeEps.delete(epId),
      patchEpisode: (epId, patcher) => {
        const next = typeof patcher === 'function' ? patcher({}) : patcher;
        patchedEpisodes.push({ epId, next });
      },
    },
  };
}

function createTestEpisode(id = 'ep_63', episodeNumber = 63) {
  return {
    id,
    episodeNumber,
    seriesId: 'series_conflict',
    video: {
      videoPath: `/uploads/projects/series_conflict/episodes/${id}/source.mp4`,
      videoUrl: `/uploads/projects/series_conflict/episodes/${id}/source.mp4`,
    },
  };
}

test.after(() => {
  if (typeof deregisterHook === 'function') {
    deregisterHook();
    deregisterHook = null;
  }
});

test('409 Conflict on same episode adopts existing active jobId and resolves cleanly without Separation job mismatch', async (t) => {
  const { runSingleCleanBgm } = await loadSingleEpisodeRunners();
  const origFetch = global.fetch;
  t.after(() => {
    global.fetch = origFetch;
  });

  const existingJobId = 'sep_ep_63_turbo_1777000000_abcd';
  const expectedNoVocalsUrl = '/uploads/cache/separation/ep63/no_vocals.wav';
  let separatePostCount = 0;
  let adoptedPollCount = 0;
  const seenProgressJobIds = [];

  global.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/audio/separate') && !urlStr.includes('/separate-kill')) {
      separatePostCount += 1;
      return createJsonResponse(
        {
          success: false,
          busy: true,
          error: 'Demucs AI កំពុងដំណើរការបំបែកសំឡេង (source.mp4)។',
        },
        409
      );
    }

    if (urlStr.includes('/api/audio/separation-progress')) {
      const parsed = new URL(urlStr, 'http://localhost');
      const requestedJobId = parsed.searchParams.get('jobId');
      const requestedEp = parsed.searchParams.get('episodeId');
      seenProgressJobIds.push(requestedJobId);

      // Initial conflict inspection query (without jobId) returns the active job for ep_63
      if (!requestedJobId && requestedEp === 'ep_63') {
        return createJsonResponse({
          success: true,
          status: 'separating',
          progress: 42,
          seriesId: 'series_conflict',
          episodeId: 'ep_63',
          separationPreset: 'turbo',
          jobId: existingJobId,
          message: 'Demucs Separation: 42%',
          logs: [],
        });
      }

      // Polling loop MUST query with the adopted existingJobId
      if (requestedJobId === existingJobId) {
        adoptedPollCount += 1;
        if (adoptedPollCount === 1) {
          return createJsonResponse({
            success: true,
            status: 'separating',
            progress: 80,
            seriesId: 'series_conflict',
            episodeId: 'ep_63',
            separationPreset: 'turbo',
            jobId: existingJobId,
            message: 'Demucs Separation: 80%',
            logs: [],
          });
        }
        return createJsonResponse({
          success: true,
          status: 'completed',
          progress: 100,
          seriesId: 'series_conflict',
          episodeId: 'ep_63',
          separationPreset: 'turbo',
          jobId: existingJobId,
          noVocalsUrl: expectedNoVocalsUrl,
          noVocalsPath: '/tmp/ep63/no_vocals.wav',
          message: 'Separation Completed 100%',
          logs: [],
        });
      }

      return createJsonResponse({
        success: true,
        status: 'idle',
        progress: 0,
        jobId: null,
        separationPreset: 'turbo',
      });
    }

    throw new Error(`Unexpected fetch URL: ${urlStr} (${init.method || 'GET'})`);
  };

  const harness = createRunnerCtx();
  const result = await runSingleCleanBgm(
    createTestEpisode('ep_63', 63),
    { separationPreset: 'turbo', cleanBgmMode: 'full' },
    null,
    harness.ctx
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.success, true);
  assert.equal(result.completed, true);
  assert.equal(result.data.jobId, existingJobId);
  assert.equal(result.data.noVocalsUrl, expectedNoVocalsUrl);
  assert.equal(separatePostCount, 1, 'Should adopt active same-episode job instead of re-POSTing');
  assert.ok(seenProgressJobIds.includes(existingJobId), 'Should poll using the adopted active jobId');
  assert.equal(harness.patchedEpisodes.length, 1);
  assert.equal(harness.patchedEpisodes[0].next.bgmAudioUrl, expectedNoVocalsUrl);
  assert.equal(harness.activeEps.size, 0, 'Should mark episode inactive in finally');
});

test('409 Conflict adopts active jobId by sep_${episodeId}_ prefix and survives disk provenance recovery with force=true', async (t) => {
  const { runSingleCleanBgm } = await loadSingleEpisodeRunners();
  const origFetch = global.fetch;
  t.after(() => {
    global.fetch = origFetch;
  });

  const existingJobId = 'sep_ep_63_turbo_prefix_4567';
  const expectedNoVocalsUrl = '/uploads/cache/separation/ep63_disk/no_vocals.wav';
  let statusChecks = 0;

  global.fetch = async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/audio/separate') && !urlStr.includes('/separate-kill')) {
      return createJsonResponse({ success: false, busy: true, error: 'Demucs busy' }, 409);
    }

    if (urlStr.includes('/api/audio/separation-progress')) {
      const parsed = new URL(urlStr, 'http://localhost');
      const videoPath = parsed.searchParams.get('videoPath');
      const requestedJobId = parsed.searchParams.get('jobId');

      // Global view identifies same episode strictly via sep_ep_63_ prefix (no episodeId/seriesId fields)
      if (!videoPath && !requestedJobId) {
        return createJsonResponse({
          success: true,
          status: 'separating',
          progress: 70,
          separationPreset: 'turbo',
          jobId: existingJobId,
          activeMedia: 'source.mp4',
        });
      }

      // After adoption, progress returns idle -> triggers tryRecoverCompletedStemFromDisk()
      return createJsonResponse({
        success: true,
        status: 'idle',
        progress: 0,
        jobId: null,
        separationPreset: 'turbo',
      });
    }

    if (urlStr.includes('/api/audio/separation-status')) {
      statusChecks += 1;
      return createJsonResponse({
        success: true,
        available: true,
        noVocalsUrl: expectedNoVocalsUrl,
        noVocalsPath: '/tmp/ep63_disk/no_vocals.wav',
        separationPreset: 'turbo',
        jobId: existingJobId,
      });
    }

    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  const harness = createRunnerCtx();
  const result = await runSingleCleanBgm(
    createTestEpisode('ep_63', 63),
    { separationPreset: 'turbo', cleanBgmMode: 'full', force: true },
    null,
    harness.ctx
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.data.recoveredFromDisk, true);
  assert.equal(result.data.jobId, existingJobId);
  assert.equal(result.data.noVocalsUrl, expectedNoVocalsUrl);
  assert.equal(statusChecks, 1);
});

test('409 Conflict when a different episode holds Demucs lock waits cleanly until lock clears then retries POST once', async (t) => {
  const { runSingleCleanBgm } = await loadSingleEpisodeRunners();
  const origFetch = global.fetch;
  t.after(() => {
    global.fetch = origFetch;
  });

  const expectedNoVocalsUrl = '/uploads/cache/separation/ep63_retry/no_vocals.wav';
  let separatePostCount = 0;
  let globalPollCount = 0;

  global.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/audio/separate') && !urlStr.includes('/separate-kill')) {
      separatePostCount += 1;
      const body = JSON.parse(init.body || '{}');
      if (separatePostCount === 1) {
        return createJsonResponse(
          {
            success: false,
            busy: true,
            error: 'Demucs AI កំពុងដំណើរការបំបែកសំឡេង (ep_62.mp4)។',
          },
          409
        );
      }
      return createJsonResponse({
        success: true,
        noVocalsUrl: expectedNoVocalsUrl,
        noVocalsPath: '/tmp/ep63_retry/no_vocals.wav',
        separationPreset: 'turbo',
        jobId: body.jobId,
      });
    }

    if (urlStr.includes('/api/audio/separation-progress')) {
      const parsed = new URL(urlStr, 'http://localhost');
      const videoPath = parsed.searchParams.get('videoPath');
      if (!videoPath) {
        globalPollCount += 1;
        if (globalPollCount <= 2) {
          return createJsonResponse({
            success: true,
            status: 'separating',
            progress: globalPollCount === 1 ? 65 : 92,
            seriesId: 'series_conflict',
            episodeId: 'ep_62',
            separationPreset: 'turbo',
            jobId: 'sep_ep_62_turbo_other_ep',
            activeMedia: 'ep_62.mp4',
          });
        }
        return createJsonResponse({
          success: true,
          status: 'completed',
          progress: 100,
          seriesId: 'series_conflict',
          episodeId: 'ep_62',
          separationPreset: 'turbo',
          jobId: 'sep_ep_62_turbo_other_ep',
          activeMedia: null,
        });
      }
      return createJsonResponse({
        success: true,
        status: 'idle',
        progress: 0,
        jobId: null,
        separationPreset: 'turbo',
      });
    }

    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  const harness = createRunnerCtx();
  const result = await runSingleCleanBgm(
    createTestEpisode('ep_63', 63),
    { separationPreset: 'turbo', cleanBgmMode: 'full', conflictPollIntervalMs: 10, conflictWaitTimeoutMs: 2000 },
    null,
    harness.ctx
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.data.noVocalsUrl, expectedNoVocalsUrl);
  assert.equal(separatePostCount, 2, 'Should retry POST /api/audio/separate once after lock clears');
  assert.equal(globalPollCount, 3, 'Should poll until different-episode lock clears');
  assert.ok(
    harness.runnerUpdates.some((u) => String(u.patch?.message || '').includes('ep_62')),
    'Should surface waiting message referencing blocking episode'
  );
});

test('409 Conflict wait for different episode respects AbortSignal without retrying or killing blocking episode', async (t) => {
  const { runSingleCleanBgm } = await loadSingleEpisodeRunners();
  const origFetch = global.fetch;
  t.after(() => {
    global.fetch = origFetch;
  });

  let separatePostCount = 0;
  let killCallCount = 0;
  const controller = new AbortController();

  global.fetch = async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/audio/separate-kill')) {
      killCallCount += 1;
      return createJsonResponse({ success: true });
    }
    if (urlStr.includes('/api/audio/separate')) {
      separatePostCount += 1;
      return createJsonResponse({ success: false, busy: true, error: 'Demucs busy' }, 409);
    }
    if (urlStr.includes('/api/audio/separation-progress')) {
      const parsed = new URL(urlStr, 'http://localhost');
      if (!parsed.searchParams.get('videoPath')) {
        setTimeout(() => controller.abort(), 15);
        return createJsonResponse({
          success: true,
          status: 'separating',
          progress: 30,
          seriesId: 'series_conflict',
          episodeId: 'ep_62',
          separationPreset: 'turbo',
          jobId: 'sep_ep_62_turbo_blocking',
          activeMedia: 'ep_62.mp4',
        });
      }
      return createJsonResponse({ success: true, status: 'idle', progress: 0, jobId: null });
    }
    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  const harness = createRunnerCtx();
  await assert.rejects(
    () =>
      runSingleCleanBgm(
        createTestEpisode('ep_63', 63),
        { separationPreset: 'turbo', conflictPollIntervalMs: 5000, conflictWaitTimeoutMs: 30000 },
        controller.signal,
        harness.ctx
      ),
    /aborted by user/i
  );

  assert.equal(separatePostCount, 1, 'Aborted wait must not fire retry POST');
  assert.equal(killCallCount, 0, 'Aborted wait must not kill another episode separation job');
  assert.equal(harness.activeEps.size, 0);
});

test('409 Conflict does NOT adopt an active job for the same episode running a different separationPreset', async (t) => {
  const { runSingleCleanBgm } = await loadSingleEpisodeRunners();
  const origFetch = global.fetch;
  t.after(() => {
    global.fetch = origFetch;
  });

  let separatePostCount = 0;
  let globalChecks = 0;

  global.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/audio/separate') && !urlStr.includes('/separate-kill')) {
      separatePostCount += 1;
      const body = JSON.parse(init.body || '{}');
      if (separatePostCount === 1) {
        return createJsonResponse({ success: false, busy: true, error: 'Demucs busy (fight_sfx)' }, 409);
      }
      assert.equal(body.separationPreset, 'turbo');
      return createJsonResponse({
        success: true,
        noVocalsUrl: '/uploads/cache/separation/ep63_turbo/no_vocals.wav',
        noVocalsPath: '/tmp/ep63_turbo/no_vocals.wav',
        separationPreset: 'turbo',
        jobId: body.jobId,
      });
    }
    if (urlStr.includes('/api/audio/separation-progress')) {
      const parsed = new URL(urlStr, 'http://localhost');
      if (!parsed.searchParams.get('videoPath')) {
        globalChecks += 1;
        if (globalChecks === 1) {
          return createJsonResponse({
            success: true,
            status: 'separating',
            progress: 55,
            seriesId: 'series_conflict',
            episodeId: 'ep_63',
            separationPreset: 'fight_sfx',
            jobId: 'sep_ep_63_fight_sfx_777',
            activeMedia: 'source.mp4',
          });
        }
        return createJsonResponse({
          success: true,
          status: 'completed',
          progress: 100,
          seriesId: 'series_conflict',
          episodeId: 'ep_63',
          separationPreset: 'fight_sfx',
          jobId: 'sep_ep_63_fight_sfx_777',
          activeMedia: null,
        });
      }
      return createJsonResponse({ success: true, status: 'idle', progress: 0, jobId: null });
    }
    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  const harness = createRunnerCtx();
  const result = await runSingleCleanBgm(
    createTestEpisode('ep_63', 63),
    { separationPreset: 'turbo', cleanBgmMode: 'full', conflictPollIntervalMs: 10, conflictWaitTimeoutMs: 2000 },
    null,
    harness.ctx
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.data.separationPreset, 'turbo');
  assert.equal(separatePostCount, 2, 'Different preset on same episode must wait and retry, never adopt');
});

test('Smart mode keeps waiting on progress-only full no_vocals.wav until separation-status confirms selective_clean_bgm.wav + selectiveApplied=true', async (t) => {
  const { runSingleCleanBgm } = await loadSingleEpisodeRunners();
  const origFetch = global.fetch;
  t.after(() => {
    global.fetch = origFetch;
  });

  const existingJobId = 'sep_ep_63_turbo_smart_race_999';
  const fullUrl = '/uploads/cache/separation/ep63_race/no_vocals.wav';
  const selectiveUrl = '/uploads/cache/separation/ep63_race/selective_clean_bgm.wav?t=12345';
  let statusCalls = 0;
  const seenStatusBodies = [];

  global.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/api/audio/separate') && !urlStr.includes('/separate-kill')) {
      return createJsonResponse({ success: false, busy: true, error: 'Demucs busy' }, 409);
    }
    if (urlStr.includes('/api/audio/separation-progress')) {
      const parsed = new URL(urlStr, 'http://localhost');
      const requestedJobId = parsed.searchParams.get('jobId');
      if (!requestedJobId) {
        return createJsonResponse({
          success: true,
          status: 'separating',
          progress: 90,
          seriesId: 'series_conflict',
          episodeId: 'ep_63',
          separationPreset: 'turbo',
          jobId: existingJobId,
        });
      }
      // Progress reports Demucs completed with FULL no_vocals.wav before selective post-process finishes!
      return createJsonResponse({
        success: true,
        status: 'completed',
        progress: 100,
        seriesId: 'series_conflict',
        episodeId: 'ep_63',
        separationPreset: 'turbo',
        jobId: existingJobId,
        noVocalsUrl: fullUrl,
        noVocalsPath: '/tmp/ep63_race/no_vocals.wav',
      });
    }
    if (urlStr.includes('/api/audio/separation-status')) {
      statusCalls += 1;
      seenStatusBodies.push(JSON.parse(init.body || '{}'));
      if (statusCalls === 1) {
        // Selective post-process still running -> status still reports full stem
        return createJsonResponse({
          success: true,
          available: true,
          noVocalsUrl: fullUrl,
          noVocalsPath: '/tmp/ep63_race/no_vocals.wav',
          separationPreset: 'turbo',
          cleanBgmMode: 'full',
          selectiveApplied: false,
          jobId: existingJobId,
        });
      }
      // Selective post-process finished!
      return createJsonResponse({
        success: true,
        available: true,
        noVocalsUrl: selectiveUrl,
        noVocalsPath: '/tmp/ep63_race/selective_clean_bgm.wav',
        separationPreset: 'turbo',
        cleanBgmMode: 'smart',
        selectiveApplied: true,
        hasPureFullStem: true,
        isLegacyStem: false,
        jobId: existingJobId,
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  const harness = createRunnerCtx();
  const result = await runSingleCleanBgm(
    createTestEpisode('ep_63', 63),
    { separationPreset: 'turbo', cleanBgmMode: 'smart', selectiveWaitPollMs: 10, selectiveWaitMaxTicks: 10 },
    null,
    harness.ctx
  );

  assert.equal(result.status, 'completed');
  assert.equal(statusCalls, 2, 'Must keep waiting past full-stem status until selective_clean_bgm.wav is ready');
  assert.equal(seenStatusBodies[0].cleanBgmMode, 'smart');
  assert.equal(result.data.noVocalsUrl, selectiveUrl);
  assert.equal(result.data.cleanBgmMode, 'smart');
  assert.equal(result.data.selectiveApplied, true);
  assert.equal(harness.patchedEpisodes.length, 1);
  assert.equal(harness.patchedEpisodes[0].next.bgmAudioUrl, selectiveUrl);
  assert.equal(harness.patchedEpisodes[0].next.cleanBgmMode, 'smart');
  assert.equal(harness.patchedEpisodes[0].next.separationArtifacts.turbo.selectiveApplied, true);
});
