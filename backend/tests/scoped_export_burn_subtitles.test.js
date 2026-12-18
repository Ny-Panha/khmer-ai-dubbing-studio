'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  applyScopedVideoEditSettings,
  getInheritedVideoEditSettings,
  createNewEpisode,
  saveSeriesMetadata,
  readEpisodeMetadataAsync,
  syncSeriesMetadataSafely,
} = require('../services/episodeService');
const { toCanonicalVoiceSettings } = require('../models/episodeModel');
const {
  readGlobalVideoEditSettings,
} = require('../services/globalLogoSettingsService');
const { closeAllSeriesListWatchers } = require('../services/seriesListCache');

function createMockLocalStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    key(idx) {
      return Array.from(store.keys())[idx] ?? null;
    },
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(String(k), String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  };
}

let projectStorageMod;
test.before(async () => {
  projectStorageMod = await import(
    pathToFileURL(path.join(__dirname, '../../frontend/src/utils/projectStorage.js')).href
  );
});

test('1. Backend sync & saveEpisodeState never let stale nested exportVideo.burnSubtitles=true revert burnSubtitles=false', async (t) => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'scoped_burn_sync_'));
  const projectsDir = path.join(tmpRoot, 'projects');
  t.after(async () => {
    closeAllSeriesListWatchers();
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  saveSeriesMetadata({
    id: 'series_sync_burn',
    title: 'Sync Burn Test',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        title: 'EP1',
        voiceSettings: {
          burnSubtitles: true,
          subtitleColor: 'white',
          exportVideo: {
            burnSubtitles: true,
            subtitleColor: 'white',
          },
        },
      },
    ],
  }, { projectsDir });

  // Simulate flat UI update arriving with a stale exportVideo snapshot + bgVolume drift key
  await syncSeriesMetadataSafely('series_sync_burn', {
    id: 'series_sync_burn',
    title: 'Sync Burn Test',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        title: 'EP1',
        voiceSettings: {
          burnSubtitles: false,
          subtitleColor: 'yellow',
          bgVolume: 0.4,
          exportVideo: {
            burnSubtitles: true,
            subtitleColor: 'white',
          },
        },
      },
    ],
  }, { projectsDir });

  const reloaded = await readEpisodeMetadataAsync('series_sync_burn', 'ep_1', {
    projectsDir,
    skipDiskHydration: true,
  });
  assert.equal(reloaded.voiceSettings.burnSubtitles, false);
  assert.equal(reloaded.voiceSettings.exportVideo.burnSubtitles, false);
  assert.equal(reloaded.voiceSettings.subtitleColor, 'yellow');
  assert.equal(reloaded.voiceSettings.exportVideo.subtitleColor, 'yellow');
  assert.equal(toCanonicalVoiceSettings(reloaded.voiceSettings).exportVideo.burnSubtitles, false);
});

test('2. Backend applyScopedVideoEditSettings persists burnSubtitles & export settings across folder, episode, global & new episodes', async (t) => {
  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'scoped_burn_be_'));
  const projectsDir = path.join(tmpRoot, 'projects');
  const globalVePath = path.join(tmpRoot, 'cache', 'global_video_edit_settings.json');
  t.after(async () => {
    closeAllSeriesListWatchers();
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  saveSeriesMetadata({
    id: 'series_a',
    title: 'Series A',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        title: 'EP1',
        status: 'completed',
        renderedVideo: { videoUrl: '/uploads/ep1.mp4', renderedAt: 1000, youtubeTransform: { enableMirrorFlip: false, zoomScale: 1.0 } },
        voiceSettings: {
          burnSubtitles: true,
          subtitleStyle: 'banner',
          exportVideo: { burnSubtitles: true, subtitleStyle: 'banner' },
        },
      },
      {
        id: 'ep_2',
        episodeNumber: 2,
        title: 'EP2',
        status: 'voicing',
        voiceSettings: {
          burnSubtitles: true,
        },
      },
    ],
  }, { projectsDir });

  saveSeriesMetadata({
    id: 'series_b',
    title: 'Series B',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        title: 'EP1',
        voiceSettings: { burnSubtitles: true },
      },
    ],
  }, { projectsDir });

  // Folder scope: turning burnSubtitles OFF applies to series_a folder default + all episodes in series_a, NOT series_b
  await applyScopedVideoEditSettings('series_a', 'ep_1', {
    enableMirrorFlip: false,
    zoomScale: 1.0,
    enableColorGrade: false,
    youtubeSafeAudio: false,
    burnSubtitles: false,
    subtitleStyle: 'cinema',
    enableSponsor: false,
    enableVideoAds: false,
  }, { scope: 'folder', projectsDir, videoEditStoragePath: globalVePath });

  const ep1 = await readEpisodeMetadataAsync('series_a', 'ep_1', { projectsDir, skipDiskHydration: true });
  const ep2 = await readEpisodeMetadataAsync('series_a', 'ep_2', { projectsDir, skipDiskHydration: true });
  const seriesBEp1 = await readEpisodeMetadataAsync('series_b', 'ep_1', { projectsDir, skipDiskHydration: true });
  assert.equal(ep1.voiceSettings.burnSubtitles, false);
  assert.equal(ep1.voiceSettings.exportVideo.burnSubtitles, false);
  assert.equal(ep1.videoEditSettings.burnSubtitles, false);
  assert.equal(ep1.renderedVideo, null, 'Changing burnSubtitles must invalidate stale renderedVideo');
  assert.equal(ep2.voiceSettings.burnSubtitles, false);
  assert.equal(ep2.videoEditSettings.burnSubtitles, false);
  assert.equal(seriesBEp1.voiceSettings.burnSubtitles, true, 'Folder scope must not mutate other project folders');

  // Subsequent YouTube-only edit on folder must NOT wipe burnSubtitles=false
  await applyScopedVideoEditSettings('series_a', 'ep_1', {
    enableMirrorFlip: true,
  }, { scope: 'folder', projectsDir, videoEditStoragePath: globalVePath });

  const ep2AfterYt = await readEpisodeMetadataAsync('series_a', 'ep_2', { projectsDir, skipDiskHydration: true });
  assert.equal(ep2AfterYt.videoEditSettings.enableMirrorFlip, true);
  assert.equal(ep2AfterYt.videoEditSettings.burnSubtitles, false);
  assert.equal(ep2AfterYt.voiceSettings.burnSubtitles, false);

  // New episode created in series_a must inherit burnSubtitles=false
  const newEpA = await createNewEpisode('series_a', { projectsDir, videoEditStoragePath: globalVePath });
  assert.equal(newEpA.videoEditSettings.burnSubtitles, false);
  assert.equal(newEpA.voiceSettings.burnSubtitles, false);

  // Episode scope on series_b ep_1 must NOT change global or other episodes
  await applyScopedVideoEditSettings('series_b', 'ep_1', {
    burnSubtitles: false,
  }, { scope: 'episode', projectsDir, videoEditStoragePath: globalVePath });
  const seriesBEp1After = await readEpisodeMetadataAsync('series_b', 'ep_1', { projectsDir, skipDiskHydration: true });
  assert.equal(seriesBEp1After.voiceSettings.burnSubtitles, false);
  assert.equal(readGlobalVideoEditSettings(globalVePath).initialized, false);

  // Global scope updates global store, all folders, and future series inheritance
  await applyScopedVideoEditSettings('series_a', 'ep_1', {
    burnSubtitles: false,
    subtitleColor: 'yellow',
  }, { scope: 'global', projectsDir, videoEditStoragePath: globalVePath });

  const globalRec = readGlobalVideoEditSettings(globalVePath);
  assert.equal(globalRec.initialized, true);
  assert.equal(globalRec.settings.burnSubtitles, false);
  assert.equal(globalRec.settings.subtitleColor, 'yellow');

  const inheritedMissingSeries = getInheritedVideoEditSettings('non_existent_new_series', null, {
    projectsDir,
    videoEditStoragePath: globalVePath,
  });
  assert.equal(inheritedMissingSeries.burnSubtitles, false);
});

test('3. Frontend projectStorage applies burnSubtitles across folder/global, preserves on episode switch/create, and isolates episode/folder scopes', () => {
  const prevStorage = globalThis.localStorage;
  try {
    globalThis.localStorage = createMockLocalStorage();

    const seriesA = {
      id: 'series_a',
      title: 'BingShanJiaoShou',
      episodes: [
        {
          id: 'ep_1',
          episodeNumber: 1,
          title: 'EP1',
          voiceSettings: {
            burnSubtitles: true,
            exportVideo: { burnSubtitles: true },
          },
        },
        {
          id: 'ep_2',
          episodeNumber: 2,
          title: 'EP2',
          voiceSettings: {
            burnSubtitles: true,
          },
        },
      ],
    };
    const seriesB = {
      id: 'series_b',
      title: 'Untouched Folder',
      episodes: [
        {
          id: 'ep_1',
          episodeNumber: 1,
          title: 'EP1',
          voiceSettings: null,
        },
      ],
    };
    projectStorageMod.saveSeriesList([seriesA, seriesB]);

    // 1. Copy / apply burnSubtitles=false to All Episodes in Folder (series_a)
    const afterFolderApply = projectStorageMod.applyVideoEditSettingsToSeriesList(
      projectStorageMod.loadSeriesList(),
      {
        scope: 'folder',
        seriesId: 'series_a',
        episodeId: 'ep_1',
        settings: {
          burnSubtitles: false,
          enableMirrorFlip: false,
          zoomScale: 1.0,
          enableColorGrade: false,
          youtubeSafeAudio: false,
        },
        updatedAt: 2000,
      }
    );
    projectStorageMod.saveSeriesList(afterFolderApply);

    const nextSeriesA = afterFolderApply.find((s) => s.id === 'series_a');
    assert.equal(nextSeriesA.videoEditSettings.burnSubtitles, false);
    assert.equal(nextSeriesA.episodes[0].voiceSettings.burnSubtitles, false);
    assert.equal(nextSeriesA.episodes[0].voiceSettings.exportVideo, undefined);
    assert.equal(nextSeriesA.episodes[1].voiceSettings.burnSubtitles, false);

    // 2. Switching to ep_2 resolves burnSubtitles=false
    const ep2ResolvedVe = projectStorageMod.resolveEffectiveVideoEditSettings({
      episode: nextSeriesA.episodes[1],
      series: nextSeriesA,
    });
    assert.equal(ep2ResolvedVe.burnSubtitles, false);
    const ep2WorkspaceSettings = projectStorageMod.resolveStickyVoiceSettings({
      prevSettings: { ...projectStorageMod.DEFAULT_VOICE_SETTINGS, burnSubtitles: true },
      savedGlobalSettings: projectStorageMod.DEFAULT_VOICE_SETTINGS,
      episodeVoiceSettings: nextSeriesA.episodes[1].voiceSettings,
      resolvedVideoEditSettings: ep2ResolvedVe,
    });
    assert.equal(ep2WorkspaceSettings.burnSubtitles, false);

    // 3. Creating a brand-new episode in series_a inherits burnSubtitles=false
    const newEp = projectStorageMod.addNewEpisodeToSeries('series_a');
    assert.equal(newEp.videoEditSettings.burnSubtitles, false);
    assert.equal(newEp.voiceSettings.burnSubtitles, false);

    // 4. Switching to untouched Folder B must NOT leak series_a's folder setting
    const untouchedSeriesB = projectStorageMod.loadSeriesList().find((s) => s.id === 'series_b');
    const seriesBVe = projectStorageMod.resolveEffectiveVideoEditSettings({
      episode: untouchedSeriesB.episodes[0],
      series: untouchedSeriesB,
    });
    const seriesBSettings = projectStorageMod.resolveStickyVoiceSettings({
      prevSettings: ep2WorkspaceSettings,
      savedGlobalSettings: projectStorageMod.DEFAULT_VOICE_SETTINGS,
      episodeVoiceSettings: untouchedSeriesB.episodes[0].voiceSettings,
      resolvedVideoEditSettings: seriesBVe,
    });
    assert.equal(seriesBSettings.burnSubtitles, true, 'Folder A burnSubtitles=false must not leak into untouched Folder B');

    // 5. Current Episode Only scope on series_b ep_1 does NOT bleed to new ep_2 in series_b
    const afterEpOnly = projectStorageMod.applyVideoEditSettingsToSeriesList(
      projectStorageMod.loadSeriesList(),
      {
        scope: 'episode',
        seriesId: 'series_b',
        episodeId: 'ep_1',
        settings: { burnSubtitles: false },
        updatedAt: 3000,
      }
    );
    projectStorageMod.saveSeriesList(afterEpOnly);
    const seriesBEp2 = projectStorageMod.addNewEpisodeToSeries('series_b');
    const updatedSeriesB = projectStorageMod.loadSeriesList().find((s) => s.id === 'series_b');
    const seriesBEp2Ve = projectStorageMod.resolveEffectiveVideoEditSettings({
      episode: seriesBEp2,
      series: updatedSeriesB,
    });
    const seriesBEp2Settings = projectStorageMod.resolveStickyVoiceSettings({
      prevSettings: { ...projectStorageMod.DEFAULT_VOICE_SETTINGS, burnSubtitles: false },
      savedGlobalSettings: projectStorageMod.DEFAULT_VOICE_SETTINGS,
      episodeVoiceSettings: seriesBEp2.voiceSettings,
      resolvedVideoEditSettings: seriesBEp2Ve,
    });
    assert.equal(seriesBEp2Settings.burnSubtitles, true, 'Episode-only override must not bleed into new episode');
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

test('4. UI & API wiring audit: Copy Settings passes scope object and strips stale derived voice groups', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const exportPanelSrc = fs.readFileSync(path.join(repoRoot, 'frontend/src/components/voice/ExportSettingsPanel.jsx'), 'utf8');
  const voiceSettingsSrc = fs.readFileSync(path.join(repoRoot, 'frontend/src/components/voice/VoiceSettings.jsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(repoRoot, 'frontend/src/App.jsx'), 'utf8');

  assert.match(exportPanelSrc, /onApplyVideoEditSettings\(\{\s*scope:\s*videoEditScope,\s*settings\s*\}\)/);
  assert.match(voiceSettingsSrc, /stripDerivedVoiceSettingGroups\(/);
  assert.match(appSrc, /SCOPED_EXPORT_SETTING_KEYS/);
  assert.match(appSrc, /extractScopedExportSettings/);
});

test('5. Backend & Frontend extractScopedExportSettings parse explicit boolean strings without turning "false" into true', () => {
  const { extractScopedExportSettings: backendExtract } = require('../services/globalLogoSettingsService');
  const beRes = backendExtract({
    burnSubtitles: 'false',
    enableSponsor: '0',
    enableVideoAds: 'no',
    verticalStyle: 'crop',
  });
  assert.equal(beRes.burnSubtitles, false);
  assert.equal(beRes.enableSponsor, false);
  assert.equal(beRes.enableVideoAds, false);
  assert.equal(beRes.verticalStyle, 'crop');

  const feRes = projectStorageMod.extractScopedExportSettings({
    burnSubtitles: 'false',
    enableSponsor: '0',
    enableVideoAds: 'off',
  });
  assert.equal(feRes.burnSubtitles, false);
  assert.equal(feRes.enableSponsor, false);
  assert.equal(feRes.enableVideoAds, false);
});
