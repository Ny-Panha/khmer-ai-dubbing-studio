const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('Wave 3: dynamicEpisodePool does not stack-overflow when initialConcurrency is NaN/invalid', async () => {
  const url = pathToFileURL(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/dynamicEpisodePool.js')).href;
  const { createDynamicEpisodePool } = await import(url);

  const visited = [];
  const pool = createDynamicEpisodePool({
    items: ['ep_1', 'ep_2'],
    initialConcurrency: 'not-a-number',
    worker: async (item) => {
      visited.push(item);
    },
  });
  assert.equal(pool.getState().limit, 3);
  assert.equal(pool.setConcurrency(NaN), 3);
  await pool.run();
  assert.deepEqual(visited, ['ep_1', 'ep_2']);
});

test('Wave 3: createStepResult preserves extra telemetry properties while keeping canonical flags', async () => {
  const url = pathToFileURL(path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js')).href;
  const { createStepResult, STEP_STATUS } = await import(url);

  const res = createStepResult({
    status: STEP_STATUS.COMPLETED,
    count: 10,
    reviewCount: 2,
    failedCount: 1,
    message: 'Done with warnings',
  });
  assert.equal(res.success, true);
  assert.equal(res.completed, true);
  assert.equal(res.count, 10);
  assert.equal(res.reviewCount, 2);
  assert.equal(res.failedCount, 1);
  assert.equal(res.message, 'Done with warnings');
});

test('Wave 3: projectStorage keeps >250-segment episodes unstripped in memory across saveSeriesList', async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };

  try {
    const url = pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/projectStorage.js')).href;
    const mod = await import(url);
    const bigSegments = Array.from({ length: 280 }, (_, idx) => ({
      id: idx + 1,
      startSec: idx * 2,
      endSec: idx * 2 + 1.8,
      khmerText: `ឃ្លាទី ${idx + 1}`,
      textKh: `ឃ្លាទី ${idx + 1}`,
    }));
    const seriesList = [{
      id: 'series_big_ep',
      title: 'Big Episode Test',
      episodes: [{
        id: 'ep_1',
        episodeNumber: 1,
        status: 'translated',
        scriptData: { segments: bigSegments, totalSegments: bigSegments.length, hasScript: true },
      }],
    }];
    mod.saveSeriesList(seriesList);
    const loaded = mod.loadSeriesList();
    assert.equal(loaded[0].episodes[0].scriptData.segments.length, 280, 'in-memory cachedSeriesList must retain all 280 segments');
  } finally {
    delete globalThis.localStorage;
  }
});

test('Voice batch master-sync cap: runWithGlobalMasterSyncSlot caps 6 simultaneous jobs to 2 concurrent slots', async () => {
  const { runWithGlobalMasterSyncSlot } = require('../routes/audio/ttsBatchPersistence');
  let active = 0;
  let peak = 0;
  const completed = [];

  await Promise.all(
    Array.from({ length: 6 }, (_, idx) =>
      runWithGlobalMasterSyncSlot(async () => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        completed.push(idx);
        return idx;
      })
    )
  );

  assert.equal(completed.length, 6);
  assert.ok(peak <= 2, `Expected max 2 concurrent master-sync FFmpeg jobs, got peak=${peak}`);
  assert.equal(active, 0);
});

test('Voice batch queue anti-stall: singleEpisodeRunners skips redundant /api/sync-audio and sync route shares global slot', () => {
  const runnerSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'),
    'utf8'
  );
  assert.match(runnerSrc, /const backendHandledMasterSync = Boolean\(/);
  assert.match(runnerSrc, /isBatchRun \|\|/);
  assert.match(runnerSrc, /ttsRes\?\.masterSyncPending \|\|/);
  assert.match(runnerSrc, /if \(!backendHandledMasterSync\)/);

  const syncRouteSrc = fs.readFileSync(
    path.resolve(__dirname, '../routes/audio/audioWaveformAndSyncRoutes.js'),
    'utf8'
  );
  assert.match(syncRouteSrc, /runWithGlobalMasterSyncSlot/);
  assert.match(syncRouteSrc, /await runWithGlobalMasterSyncSlot\(async \(\) => \{/);
});
