const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const path = require('path');

const seriesRoutes = require('../routes/seriesRoutes');
const mediaStreamMiddleware = require('../middleware/mediaStream');
const { uploadsDir, sanitizeProjectName } = require('../utils/pathUtils');
const {
  invalidateSeriesListCache,
  closeAllSeriesListWatchers,
} = require('../services/seriesListCache');

async function startTestServer() {
  const app = express();
  app.use('/uploads', mediaStreamMiddleware);
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/series', seriesRoutes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('GET /api/series?summary=1 uses in-memory RAM cache, supports 304 ETag, ?refresh=1, and invalidates on create/delete', async (t) => {
  const { server, baseUrl } = await startTestServer();
  const rawSeriesId = `cache_test_series_${Date.now()}`;
  const cleanSeriesId = sanitizeProjectName(rawSeriesId);
  const seriesDir = path.join(uploadsDir, 'projects', cleanSeriesId);

  t.after(async () => {
    try { await fs.promises.rm(seriesDir, { recursive: true, force: true }); } catch (_) {}
    invalidateSeriesListCache(null);
    closeAllSeriesListWatchers();
    await new Promise((resolve) => server.close(resolve));
  });

  // Start from cold cache
  invalidateSeriesListCache(null);

  // 1. Cold request -> MISS
  const res1 = await fetch(`${baseUrl}/api/series?summary=1`);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('x-series-cache'), 'MISS');
  const etag1 = res1.headers.get('etag');
  assert.ok(etag1, 'ETag header should be present');
  const body1 = await res1.json();
  assert.equal(body1.success, true);
  assert.ok(Array.isArray(body1.series));

  // 2. Warm request -> HIT from RAM
  const res2 = await fetch(`${baseUrl}/api/series?summary=1`);
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('x-series-cache'), 'HIT');
  assert.equal(res2.headers.get('etag'), etag1);

  // 3. Conditional request with matching ETag -> 304 Not Modified
  const res304 = await fetch(`${baseUrl}/api/series?summary=1`, {
    headers: { 'If-None-Match': etag1 },
  });
  assert.equal(res304.status, 304);
  assert.equal(res304.headers.get('x-series-cache'), 'HIT');

  // 4. Force refresh -> MISS
  const resRefresh = await fetch(`${baseUrl}/api/series?summary=1&refresh=1`);
  assert.equal(resRefresh.status, 200);
  assert.equal(resRefresh.headers.get('x-series-cache'), 'MISS');

  // 5. POST /api/series invalidates RAM cache immediately
  const createRes = await fetch(`${baseUrl}/api/series`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      series: {
        id: cleanSeriesId,
        title: 'Cache Test Series',
        episodes: [],
      },
    }),
  });
  assert.equal(createRes.status, 200);

  const afterCreate = await fetch(`${baseUrl}/api/series?summary=1`);
  assert.equal(afterCreate.status, 200);
  assert.equal(afterCreate.headers.get('x-series-cache'), 'MISS');
  const afterCreateBody = await afterCreate.json();
  assert.ok(
    afterCreateBody.series.some((s) => s.id === cleanSeriesId),
    'Newly created series must appear immediately after cache invalidation'
  );

  // 6. DELETE /api/series/:id invalidates RAM cache immediately
  const delRes = await fetch(`${baseUrl}/api/series/${encodeURIComponent(cleanSeriesId)}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);

  const afterDelete = await fetch(`${baseUrl}/api/series?summary=1`);
  assert.equal(afterDelete.status, 200);
  assert.equal(afterDelete.headers.get('x-series-cache'), 'MISS');
  const afterDeleteBody = await afterDelete.json();
  assert.equal(
    afterDeleteBody.series.some((s) => s.id === cleanSeriesId),
    false,
    'Deleted series must not linger in RAM cache'
  );
});

test('Poster/image assets under /uploads return Cache-Control: public, max-age=86400', async (t) => {
  const { server, baseUrl } = await startTestServer();
  const tmpDir = path.join(uploadsDir, 'projects', `_tmp_poster_cache_${Date.now()}`);
  const posterPath = path.join(tmpDir, 'poster.jpg');
  await fs.promises.mkdir(tmpDir, { recursive: true });
  await fs.promises.writeFile(posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  t.after(async () => {
    try { await fs.promises.rm(tmpDir, { recursive: true, force: true }); } catch (_) {}
    closeAllSeriesListWatchers();
    await new Promise((resolve) => server.close(resolve));
  });

  const relUrl = `/uploads/projects/${path.basename(tmpDir)}/poster.jpg`;
  const res = await fetch(`${baseUrl}${relUrl}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=86400');
});
