const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const jobRoutes = require('../routes/jobRoutes');
const { productionJobQueue } = require('../services/pipeline/productionJobQueue');
const { pickAttemptRetryError } = require('../services/ttsService');

test('SSE /api/jobs/stream cleans up listeners and ends cleanly on closeAllJobStreams() and client abort', async () => {
  const app = express();
  app.use('/api/jobs', jobRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const initialListeners = productionJobQueue.events.listenerCount('job_change');
  const initialSettledListeners = productionJobQueue.events.listenerCount('worker_settled');

  try {
    // 1. Open an SSE stream and receive initial init event
    let sseReq = null;
    const streamClosed = new Promise((resolve, reject) => {
      sseReq = http.get(`http://127.0.0.1:${port}/api/jobs/stream`, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'], /text\/event-stream/i);
        let received = '';
        let triggered = false;
        res.on('data', (chunk) => {
          received += chunk.toString('utf8');
          if (!triggered && received.includes('event: init')) {
            triggered = true;
            // Once stream is active and listener is registered, trigger closeAllJobStreams()
            assert.equal(
              productionJobQueue.events.listenerCount('job_change'),
              initialListeners + 1,
              'SSE connection should attach one job_change listener'
            );
            assert.equal(
              productionJobQueue.events.listenerCount('worker_settled'),
              initialSettledListeners + 1,
              'SSE connection should attach one worker_settled listener'
            );
            jobRoutes.closeAllJobStreams();
          }
        });
        res.on('end', () => resolve(received));
        res.on('error', reject);
      });
      sseReq.on('error', reject);
    });

    const received = await streamClosed;
    assert.ok(received.includes('event: init'), 'SSE client must receive initial event: init');
    assert.equal(
      productionJobQueue.events.listenerCount('job_change'),
      initialListeners,
      'closeAllJobStreams() must detach all job_change listeners'
    );
    assert.equal(
      productionJobQueue.events.listenerCount('worker_settled'),
      initialSettledListeners,
      'closeAllJobStreams() must detach all worker_settled listeners'
    );

    // 2. Verify client abort also cleans up listener without leak
    await new Promise((resolve, reject) => {
      const req2 = http.get(`http://127.0.0.1:${port}/api/jobs/stream`, (res2) => {
        res2.once('data', () => {
          req2.destroy();
          setTimeout(() => {
            try {
              assert.equal(
                productionJobQueue.events.listenerCount('job_change'),
                initialListeners,
                'Aborted SSE client must clean up job_change listener'
              );
              assert.equal(
                productionJobQueue.events.listenerCount('worker_settled'),
                initialSettledListeners,
                'Aborted SSE client must clean up worker_settled listener'
              );
              resolve();
            } catch (err) {
              reject(err);
            }
          }, 50);
        });
      });
      req2.on('error', () => {});
    });

    // 3. Verify worker_settled pushes follow-up job_update flipping isStopping=false so UI Stop... never hangs
    const fakeJobId = `job_settled_sse_test_${Date.now()}`;
    const fakeJob = {
      jobId: fakeJobId,
      seriesId: 'series_sse_settle',
      episodeId: 'ep_1',
      status: 'cancelled',
      progress: 25,
      stageMessage: 'Job was cancelled by user',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      logs: [],
    };
    productionJobQueue.inMemoryJobs.set(fakeJobId, fakeJob);
    try {
      const settledEventPayload = await new Promise((resolve, reject) => {
        const req3 = http.get(`http://127.0.0.1:${port}/api/jobs/stream`, (res3) => {
          let buf = '';
          let emitted = false;
          res3.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            if (!emitted && buf.includes('event: init')) {
              emitted = true;
              productionJobQueue.events.emit('worker_settled', {
                jobId: fakeJobId,
                seriesId: fakeJob.seriesId,
                episodeId: fakeJob.episodeId,
              });
            }
            const match = buf.match(/event: job_update\ndata: ([^\n]+)\n/);
            if (match) {
              req3.destroy();
              try {
                resolve(JSON.parse(match[1]));
              } catch (e) {
                reject(e);
              }
            }
          });
          res3.on('error', reject);
        });
        req3.on('error', () => {});
      });
      assert.equal(settledEventPayload.action, 'worker_settled');
      assert.equal(settledEventPayload.job?.jobId, fakeJobId);
      assert.equal(settledEventPayload.job?.status, 'cancelled');
      assert.equal(settledEventPayload.job?.isExecuting, false);
      assert.equal(settledEventPayload.job?.isStopping, false);
    } finally {
      productionJobQueue.inMemoryJobs.delete(fakeJobId);
    }

    // Verify BatchEpisodeCard hides settled cancelled banner when episode already has valid script
    const cardSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/dashboard/BatchEpisodeCard.jsx'),
      'utf8'
    );
    assert.match(cardSrc, /activeJob\.status === 'cancelled'\s*&&\s*\(activeJob\.isStopping \|\| !hasScript \|\| isActiveRepairJob\)/);
  } finally {
    jobRoutes.closeAllJobStreams();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Frontend JobQueueContext HMR singleton, ErrorBoundary, and useJobQueue SSE reconnect resilience', () => {
  const storeSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/context/jobQueueStore.js'), 'utf8');
  assert.match(storeSrc, /Symbol\.for\(/, 'jobQueueStore must pin context identity with Symbol.for across Vite HMR reloads');
  assert.match(storeSrc, /globalThis\[/, 'jobQueueStore must persist singleton Context on globalThis');
  const ctxSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/context/JobQueueContext.jsx'), 'utf8');
  assert.match(ctxSrc, /export function JobQueueProvider/, 'JobQueueContext.jsx must cleanly export only JobQueueProvider component for Fast Refresh');

  const hookSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/useJobQueue.js'), 'utf8');
  assert.match(hookSrc, /setIsConnected\(false\)/, 'useJobQueue must clear isConnected on any SSE error');
  assert.match(hookSrc, /backend-online/, 'useJobQueue must recover SSE immediately upon backend-online event');
  assert.match(hookSrc, /document\.hidden/, 'useJobQueue must guard SSE reconnects while tab is hidden');

  const appSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/App.jsx'), 'utf8');
  assert.match(appSrc, /<ErrorBoundary[\s\S]*JobDashboardModal/, 'JobDashboardModal must be wrapped inside ErrorBoundary');

  const mainSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/main.jsx'), 'utf8');
  assert.match(mainSrc, /<ErrorBoundary[\s\S]*<App\s*\/>/, 'Root <App /> must be wrapped inside ErrorBoundary');

  const serverSrc = fs.readFileSync(path.resolve(__dirname, '../server.js'), 'utf8');
  assert.match(serverSrc, /closeAllJobStreams/, 'server.js shutdown must close active job SSE streams');
  assert.match(serverSrc, /closeAllConnections/, 'server.js shutdown must tear down lingering keep-alive sockets');
});

test('ttsService pickAttemptRetryError preserves transient 429 when optional CLI fails with ENOENT', () => {
  const err429 = new Error('Unexpected server response: 429');
  const errEnoent = Object.assign(new Error('spawn edge-tts ENOENT'), { code: 'ENOENT' });

  const picked = pickAttemptRetryError([err429, err429, errEnoent]);
  assert.equal(picked, err429, 'Transient 429 must not be masked by missing optional CLI ENOENT');

  const permanent = new Error('Invalid SSML payload');
  const pickedPerm = pickAttemptRetryError([permanent, errEnoent]);
  assert.equal(pickedPerm, permanent, 'Real Edge error must be preserved over ENOENT when no transient error occurred');
});

test('processQueue avoids head-of-line deadlock when duplicate queued jobs share an episode', async () => {
  const os = require('node:os');
  const { ProductionJobQueue, JOB_STATUS } = require('../services/pipeline/productionJobQueue');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_queue_hol_'));
  const queue = new ProductionJobQueue({ maxConcurrency: 2, baseUploadsDir: tmpRoot });
  const started = [];
  let releaseWorker;
  const gate = new Promise((resolve) => {
    releaseWorker = resolve;
  });

  try {
    queue.registerWorkerHandler(async (job) => {
      started.push(`${job.seriesId}/${job.episodeId}`);
      await gate;
      return { success: true };
    });

    // Two duplicate queued jobs for series_A/ep_1 plus a queued job for series_B/ep_1
    queue.inMemoryJobs.set('dup_1', {
      jobId: 'dup_1',
      seriesId: 'series_A',
      episodeId: 'ep_1',
      status: JOB_STATUS.QUEUED,
      priority: 5,
      createdAt: 1000,
    });
    queue.inMemoryJobs.set('dup_2', {
      jobId: 'dup_2',
      seriesId: 'series_A',
      episodeId: 'ep_1',
      status: JOB_STATUS.QUEUED,
      priority: 5,
      createdAt: 1001,
    });
    queue.inMemoryJobs.set('other_1', {
      jobId: 'other_1',
      seriesId: 'series_B',
      episodeId: 'ep_1',
      status: JOB_STATUS.QUEUED,
      priority: 5,
      createdAt: 1002,
    });

    queue.processQueue();
    await new Promise((r) => setTimeout(r, 40));

    assert.deepEqual(
      started.sort(),
      ['series_A/ep_1', 'series_B/ep_1'],
      'Both available worker slots must run distinct episodes without deadlocking on dup_1/dup_2'
    );
    assert.equal(queue.getJob('dup_2').status, JOB_STATUS.QUEUED, 'Second job for same episode stays safely queued');

    releaseWorker();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(queue.getJob('dup_2').status, JOB_STATUS.COMPLETED);
  } finally {
    queue.clearMemoryForTesting();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }
});

test('duplicate submissions identify virtual episode locks separately from monitorable jobs', () => {
  const { ProductionJobQueue } = require('../services/pipeline/productionJobQueue');
  const queue = new ProductionJobQueue({ maxConcurrency: 1 });

  try {
    queue.acquireEpisodeLock('series_lock', 'ep_1');
    assert.throws(
      () => queue.enqueueJob({ seriesId: 'series_lock', episodeId: 'ep_1' }),
      (err) => {
        assert.equal(err.code, 'DUPLICATE_ACTIVE_JOB');
        assert.equal(err.isVirtualLock, true);
        assert.equal(err.existingJobId, 'direct_worker');
        return true;
      }
    );
    assert.throws(
      () => queue.acquireEpisodeLock('series_lock', 'ep_1', 'pipeline', 'second_worker'),
      (err) => {
        assert.equal(err.code, 'DUPLICATE_ACTIVE_JOB');
        assert.equal(err.isVirtualLock, true);
        return true;
      }
    );
  } finally {
    queue.clearMemoryForTesting();
  }
});

test('forced script translation leaves reset to backend and does not poll virtual lock IDs', () => {
  const runnerSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'),
    'utf8'
  );
  const translateRunner = runnerSrc.slice(
    runnerSrc.indexOf('export async function runSingleTranslate'),
    runnerSrc.indexOf('export async function runSingleTextRepair')
  );
  assert.doesNotMatch(translateRunner, /resetEpisodeStateApi/);
  assert.match(translateRunner, /!startErr\.data\?\.isVirtualLock/);

  const scriptWorkflowSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/hooks/useScriptWorkflow.js'),
    'utf8'
  );
  assert.match(scriptWorkflowSrc, /!jobErr\.data\?\.isVirtualLock/);

  const jobRoutesSrc = fs.readFileSync(path.resolve(__dirname, '../routes/jobRoutes.js'), 'utf8');
  assert.match(jobRoutesSrc, /isVirtualLock: Boolean\(err\.isVirtualLock\)/);

  const geminiRouteDir = path.resolve(__dirname, '../../frontend/src/components/dashboard/gemini-route');
  const geminiModalSrc = [
    fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/GeminiRouteModal.jsx'), 'utf8'),
    ...(fs.existsSync(geminiRouteDir)
      ? fs.readdirSync(geminiRouteDir).sort().map((f) => fs.readFileSync(path.join(geminiRouteDir, f), 'utf8'))
      : []),
  ].join('\n');
  assert.doesNotMatch(geminiModalSrc, /resetEpisodeStateApi\(\{[^}]*resetType: 'script'/);
});

test('POST /api/jobs/generate resolves video path from episode metadata or disk fallback, and 1-by-1 runner clears refresh timers', () => {
  const { uploadsDir } = require('../utils/pathUtils');
  const projectsDir = path.join(uploadsDir, 'projects');

  // Test 1: resolveJobVideoPath falls back cleanly to targetEp metadata & canonical episode video dir
  // Find any real existing episode video file without mutating disk state
  let realSeries = null;
  let realEp = null;
  let realMp4 = null;
  if (fs.existsSync(projectsDir)) {
    for (const sName of fs.readdirSync(projectsDir)) {
      const epsDir = path.join(projectsDir, sName, 'episodes');
      if (!fs.existsSync(epsDir)) continue;
      for (const eName of fs.readdirSync(epsDir)) {
        const candidate = path.join(epsDir, eName, 'video', `${eName}_source.mp4`);
        if (fs.existsSync(candidate)) {
          realSeries = sName;
          realEp = eName;
          realMp4 = candidate;
          break;
        }
      }
      if (realMp4) break;
    }
  }
  if (realMp4) {
    const fromTargetEp = jobRoutes.resolveJobVideoPath({
      videoPath: '',
      videoId: '',
      seriesId: realSeries,
      episodeId: realEp,
      targetEp: { video: { videoPath: realMp4 } },
    });
    assert.equal(path.resolve(fromTargetEp), path.resolve(realMp4));

    const fromDiskFallback = jobRoutes.resolveJobVideoPath({
      videoPath: '',
      videoId: '',
      seriesId: realSeries,
      episodeId: realEp,
      targetEp: null,
    });
    assert.equal(path.resolve(fromDiskFallback), path.resolve(realMp4));
  }

  // Test 2: Missing video with nonexistent episode still returns null
  assert.equal(
    jobRoutes.resolveJobVideoPath({
      videoPath: '',
      videoId: '',
      seriesId: '__nonexistent_series_xyz__',
      episodeId: 'ep_99999',
      targetEp: null,
    }),
    null
  );

  // Test 3: DubbingRunnerContext clears refresh timeout timer in all branches (no bogus 10s log spam)
  const runnerCtxSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx'),
    'utf8'
  );
  assert.doesNotMatch(
    runnerCtxSrc,
    /Promise\.race\(\[\s*Promise\.resolve\(refreshOriginEpisode\(currentEp\.id\)\)/,
    'DubbingRunnerContext must use refreshWithTimeout (with clearTimeout) instead of raw Promise.race on currentEp.id'
  );
  assert.match(runnerCtxSrc, /clearTimeout\(timer\)/);

  // Test 4: singleEpisodeRunners retries hydration and forwards signal
  const singleRunnerSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'),
    'utf8'
  );
  assert.match(singleRunnerSrc, /hydrateSingleEpisodeIfNeeded\(ep, initialSeriesId, \{ needVideo: true, signal \}\)/);
  assert.match(singleRunnerSrc, /for \(let attempt = 0; attempt < 2; attempt\+\+\)/);
});

test('POST /api/sync-audio prevents FFmpeg thundering herd and frontend aborts superseded sync requests', () => {
  const syncRouteSrc = fs.readFileSync(
    path.resolve(__dirname, '../routes/audio/audioWaveformAndSyncRoutes.js'),
    'utf8'
  );
  assert.match(syncRouteSrc, /latestSyncSeqByPath/);
  assert.match(syncRouteSrc, /isSuperseded\(\)/);
  // Lock MUST be registered synchronously right after creating syncPromise (persist runs inside syncPromise)
  const syncPromiseIdx = syncRouteSrc.indexOf('const syncPromise = (async () => {');
  const setLockIdx = syncRouteSrc.indexOf('activeSyncJobs.set(fullAudioPath, syncEntry);');
  const persistInsideIdx = syncRouteSrc.indexOf('await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);', syncPromiseIdx);
  assert.ok(syncPromiseIdx > 0 && persistInsideIdx > syncPromiseIdx && setLockIdx > persistInsideIdx);

  const subApiSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/services/api/subtitlesApi.js'),
    'utf8'
  );
  assert.match(subApiSrc, /inFlightSyncControllers/);
  assert.match(subApiSrc, /prevController\.abort\(\)/);
  assert.match(subApiSrc, /superseded:\s*true/);
});
