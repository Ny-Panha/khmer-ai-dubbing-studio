const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const osModule = require('node:os');
const {
  readSeriesMetadataAsync,
  saveSeriesMetadataAsync,
} = require('../services/episodeService');
const {
  getSafeThreads,
  applyBelowNormalPriority,
  buildWorkerEnv,
} = require('../utils/workerProcessUtils');

function makeTempProjectsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'phase3-split-'));
}

function makeSegments(count, episodeId) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${episodeId}-${index}`,
    start: index,
    end: index + 1,
    chinese: `line ${index}`,
    khmer: `បន្ទាត់ ${index}`,
    voiceAudioVariants: [{ path: `audio/${episodeId}-${index}.mp3` }],
  }));
}

test('split storage backs up legacy data and preserves all 55 episodes and 7,726 segments', async () => {
  const projectsDir = makeTempProjectsDir();
  const seriesId = 'phase3_55_episodes';
  const seriesDir = path.join(projectsDir, seriesId);
  fs.mkdirSync(seriesDir, { recursive: true });
  const episodes = Array.from({ length: 55 }, (_, index) => {
    const episodeId = `ep_${index + 1}`;
    return {
      id: episodeId,
      episodeNumber: index + 1,
      title: `Episode ${index + 1}`,
      status: 'translated',
      scriptData: {
        segments: makeSegments(index < 26 ? 141 : 140, episodeId),
        updatedAt: index + 1,
      },
      voiceSettings: { subtitleSize: 44, subtitleStyle: 'outline', subtitleColor: '#ffffff' },
      video: {
        videoId: `videos/${episodeId}.mp4`,
        fileName: `${episodeId}.mp4`,
        videoUrl: `/uploads/${episodeId}.mp4`,
        videoPath: `C:/videos/${episodeId}.mp4`,
        width: 1920,
        height: 1080,
      },
      renderedVideo: {
        outputVideoUrl: `/uploads/rendered/${episodeId}.mp4`,
        outputFilename: `${episodeId}-rendered.mp4`,
        renderedAt: index + 10,
      },
      videoEditSettings: { zoom: 1.2, scope: 'episode', updatedAt: index + 20 },
      videoClips: [{ id: `${episodeId}-clip`, start: 0, end: 1 }],
      speakerRegistry: { [episodeId]: { name: `Speaker ${index + 1}` } },
    };
  });
  const legacySeries = {
    id: seriesId,
    title: 'Phase 3 Test',
    seriesSpeakerMap: { spk_1: { name: 'Speaker 1' } },
    episodes,
  };
  const metaPath = path.join(seriesDir, 'series.json');
  fs.writeFileSync(metaPath, JSON.stringify(legacySeries), 'utf8');
  const originalBytes = fs.readFileSync(metaPath);

  try {
    await saveSeriesMetadataAsync(legacySeries, { projectsDir });

    const backupName = fs.readdirSync(seriesDir).find((name) =>
      name.startsWith('series.json.pre-phase3-backup-')
    );
    assert.ok(backupName, 'creates the pre-migration backup before replacing the manifest');
    assert.deepEqual(fs.readFileSync(path.join(seriesDir, backupName)), originalBytes);

    const manifestBytes = fs.statSync(metaPath).size;
    assert.ok(manifestBytes < 100 * 1024, `manifest is ${manifestBytes} bytes`);

    const restored = await readSeriesMetadataAsync(seriesId, { projectsDir });
    assert.equal(restored.episodes.length, 55);
    assert.equal(
      restored.episodes.reduce((total, episode) => total + episode.scriptData.segments.length, 0),
      7726
    );
    assert.equal(restored.episodes[9].scriptData.segments.length, 141);
    assert.deepEqual(restored.episodes[9].videoClips, episodes[9].videoClips);
    assert.deepEqual(restored.episodes[9].speakerRegistry, episodes[9].speakerRegistry);
    assert.deepEqual(restored.episodes[9].voiceSettings, episodes[9].voiceSettings);
    assert.deepEqual(restored.episodes[9].video, episodes[9].video);
    assert.deepEqual(restored.episodes[9].renderedVideo, episodes[9].renderedVideo);
    assert.deepEqual(restored.episodes[9].videoEditSettings, episodes[9].videoEditSettings);
    assert.deepEqual(restored.seriesSpeakerMap, legacySeries.seriesSpeakerMap);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(metaPath, 'utf8')).episodes[9].scriptData, 'segments'), false);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('split reads retain legacy inline episode payloads when no episode file exists', async () => {
  const projectsDir = makeTempProjectsDir();
  const seriesId = 'phase3_legacy_fallback';
  const episode = {
    id: 'ep_1',
    scriptData: { segments: makeSegments(3, 'ep_1'), updatedAt: 12 },
    videoClips: [{ id: 'clip-1' }],
    speakerRegistry: { spk_1: { name: 'Speaker' } },
  };
  fs.mkdirSync(path.join(projectsDir, seriesId), { recursive: true });
  fs.writeFileSync(
    path.join(projectsDir, seriesId, 'series.json'),
    JSON.stringify({ id: seriesId, episodes: [episode] }),
    'utf8'
  );
  try {
    const loaded = await readSeriesMetadataAsync(seriesId, { projectsDir });
    assert.deepEqual(loaded.episodes[0].scriptData, episode.scriptData);
    assert.deepEqual(loaded.episodes[0].videoClips, episode.videoClips);
    assert.deepEqual(loaded.episodes[0].speakerRegistry, episode.speakerRegistry);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('worker helpers cap CPU threads and safely request below-normal priority', () => {
  const originalCpus = osModule.cpus;
  const originalSetPriority = osModule.setPriority;
  const originalPriority = osModule.constants.priority;
  const requestedPriorities = [];
  osModule.cpus = () => Array.from({ length: 10 }, () => ({}));
  osModule.setPriority = (pid, priority) => requestedPriorities.push({ pid, priority });
  osModule.constants.priority = { ...originalPriority, PRIORITY_BELOW_NORMAL: 10 };
  try {
    assert.equal(getSafeThreads(), 8);
    const env = buildWorkerEnv({ KEEP_EXISTING: 'yes' });
    assert.equal(env.OMP_NUM_THREADS, '8');
    assert.equal(env.MKL_NUM_THREADS, '8');
    assert.equal(env.OPENBLAS_NUM_THREADS, '8');
    assert.equal(env.KEEP_EXISTING, 'yes');
    assert.equal(applyBelowNormalPriority({ pid: 123 }), true);
    assert.deepEqual(requestedPriorities, [{ pid: 123, priority: 10 }]);
    osModule.setPriority = () => { throw new Error('unsupported'); };
    assert.equal(applyBelowNormalPriority({ pid: 456 }), false);
  } finally {
    osModule.cpus = originalCpus;
    osModule.setPriority = originalSetPriority;
    osModule.constants.priority = originalPriority;
  }
});
