'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const seriesRoutes = require('../routes/seriesRoutes');
const systemRoutes = require('../routes/systemRoutes');
const { uploadsDir } = require('../utils/pathUtils');

const ROOT = path.resolve(__dirname, '..', '..');

async function startTestApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/series', seriesRoutes);
  app.use('/api', systemRoutes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('HomeDashboard Import Folder & Anti-Freeze Stability', () => {
  it('breaks the infinite mount-sync loop between HomeDashboard and useSeriesManager', () => {
    const homeSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/components/layout/HomeDashboard.jsx'),
      'utf8'
    );
    const managerSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/hooks/useSeriesManager.js'),
      'utf8'
    );

    assert.ok(
      managerSrc.includes('const fetchAllSeriesFromServer = useCallback(async (explicitList = null) => {'),
      'fetchAllSeriesFromServer must be memoized with useCallback to avoid recreating prop every render'
    );
    assert.ok(
      homeSrc.includes('onRefreshAllSeriesRef.current') && !homeSrc.includes('[onRefreshAllSeries, onRefreshSeries]'),
      'HomeDashboard mount sync effect must use refs with [] deps so it runs strictly once on mount'
    );
    assert.ok(
      homeSrc.includes('split(/[\\\\/]/)'),
      'HomeDashboard handleUploadVideoFolder must split webkitRelativePath on both / and \\'
    );
    assert.ok(
      homeSrc.includes("method: 'DELETE'"),
      'HomeDashboard must clean up empty created folder when import fails before uploading any episode'
    );
  });

  it('aligns all folder-supported video extensions across HomeDashboard, mediaApi, and systemRoutes', () => {
    const homeSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/components/layout/HomeDashboard.jsx'),
      'utf8'
    );
    const mediaApiSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/services/api/mediaApi.js'),
      'utf8'
    );
    const systemSrc = fs.readFileSync(
      path.join(ROOT, 'backend/routes/systemRoutes.js'),
      'utf8'
    );

    for (const ext of ['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v', '.ts', '.flv', '.wmv']) {
      assert.ok(homeSrc.includes(ext), `HomeDashboard.jsx must support ${ext}`);
      assert.ok(mediaApiSrc.includes(ext), `mediaApi.js must support ${ext}`);
      assert.ok(systemSrc.includes(ext), `systemRoutes.js must support ${ext}`);
    }
  });

  it('completes full Import Folder API flow (create series -> episode -> upload .m4v/.mp4 -> sync -> delete cleanup)', async () => {
    const { server, baseUrl } = await startTestApp();
    const seriesTitle = `Test Import Folder ${Date.now()}`;
    let createdSeriesId = null;

    try {
      // 1. POST /api/series
      const createRes = await fetch(`${baseUrl}/api/series`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          series: {
            title: seriesTitle,
            createdAt: Date.now(),
            episodes: [],
            glossary: { characters: [], terms: [] },
            cast: [],
          },
        }),
      });
      const createData = await createRes.json();
      assert.equal(createRes.status, 200);
      assert.equal(createData.success, true);
      createdSeriesId = createData.series.id;
      const encId = encodeURIComponent(createdSeriesId);

      // 2. POST /api/series/:id/episodes + POST /api/upload for .mp4 and .m4v
      const uploadedEpisodes = [];
      const files = [
        { name: 'ep1.mp4', type: 'video/mp4' },
        { name: 'ep2.m4v', type: '' },
      ];
      for (let i = 0; i < files.length; i++) {
        const epNum = i + 1;
        const epTitle = `ភាគទី ${epNum} (EP${epNum})`;
        const epRes = await fetch(`${baseUrl}/api/series/${encId}/episodes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ customTitle: epTitle, requestedNumber: epNum }),
        });
        const epData = await epRes.json();
        assert.equal(epRes.status, 200);
        assert.equal(epData.success, true);

        const form = new FormData();
        form.append('video', new Blob([Buffer.from('dummy-video-data')], { type: files[i].type }), files[i].name);
        form.append('originalFilename', files[i].name);
        form.append('displayTitle', epTitle);
        form.append('seriesId', createdSeriesId);
        form.append('episodeId', epData.episode.id);
        form.append('projectName', createdSeriesId);

        const upRes = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form });
        const upData = await upRes.json();
        assert.equal(upRes.status, 200, `upload failed for ${files[i].name}: ${upData.error || ''}`);
        assert.equal(upData.success, true);
        assert.ok(upData.videoUrl && upData.videoPath);
        assert.equal(fs.existsSync(upData.videoPath), true);

        uploadedEpisodes.push({
          ...epData.episode,
          video: {
            videoId: upData.videoId,
            videoUrl: upData.videoUrl,
            videoPath: upData.videoPath,
            fileName: files[i].name,
            originalFilename: files[i].name,
            displayTitle: epTitle,
          },
          videoFile: upData.videoId,
          duration: 0,
          status: 'uploaded',
        });
      }

      // 3. POST /api/series/:id/sync
      const syncRes = await fetch(`${baseUrl}/api/series/${encId}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          series: {
            ...createData.series,
            id: createdSeriesId,
            title: seriesTitle,
            episodes: uploadedEpisodes,
          },
        }),
      });
      const syncData = await syncRes.json();
      assert.equal(syncRes.status, 200);
      assert.equal(syncData.success, true);
      assert.equal(syncData.series.episodes.length, 2);

      // 4. DELETE cleanup
      const delRes = await fetch(`${baseUrl}/api/series/${encId}`, { method: 'DELETE' });
      const delData = await delRes.json();
      assert.equal(delRes.status, 200);
      assert.equal(delData.success, true);
      createdSeriesId = null;
    } finally {
      if (createdSeriesId) {
        const leftover = path.join(uploadsDir, 'projects', createdSeriesId);
        fs.rmSync(leftover, { recursive: true, force: true });
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
