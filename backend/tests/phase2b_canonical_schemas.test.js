const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const {
  isSegmentMuted,
  isSegmentSkipTts,
  getSegmentStartSec,
  getSegmentEndSec,
  getSegmentChineseText,
  getSegmentKhmerText,
  normalizeSegmentSpeed,
  normalizeSegment,
  toCanonicalSegment,
} = require('../models/segmentModel');

const {
  getCanonicalBgVolume,
  getCanonicalKhmerVolume,
  normalizeVoiceSettings,
  toCanonicalVoiceSettings,
  toCanonicalEpisode,
} = require('../models/episodeModel');

const episodeService = require('../services/episodeService');

async function loadFrontendSchemas() {
  const url = pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/canonicalSchemas.js')).href;
  return import(url);
}

test('Phase 2B: Legacy Segment aliases normalize to canonical fields without data loss (backend & frontend parity)', async () => {
  const fe = await loadFrontendSchemas();

  const legacySeg = {
    segmentId: 'seg_42',
    startSeconds: 12.5,
    endTime: '00:16.250',
    originalChineseText: '你好，师兄！',
    khmer_dialogue: 'សួស្តី សិស្សច្បង!',
    speakerName: 'Lin Feng',
    khmerVoiceId: 'km-KH-SreymomNeural',
    speakerGender: 'FEMALE',
    speed: 'normal',
    appliedSpeed: 1.18,
    rawAudioDurationSec: 3.54,
    audioDurationSec: 3.0,
    audioFile: 'projects/my_drama/episodes/ep_1/audio/seg_42.mp3',
    isMuted: true,
    skipTTS: true,
    keepOriginal: true,
    trackRow: 1,
    sourceCueId: 'cue_42',
    deliveryType: 'inner_thought',
    userShifted: true,
  };

  for (const [label, api] of [['backend', { normalizeSegment, toCanonicalSegment, isSegmentMuted, isSegmentSkipTts, getSegmentStartSec, getSegmentEndSec, getSegmentKhmerText, getSegmentChineseText }], ['frontend', fe]]) {
    assert.equal(api.isSegmentMuted(legacySeg), true, `${label}: isSegmentMuted`);
    assert.equal(api.isSegmentSkipTts(legacySeg), true, `${label}: isSegmentSkipTts`);
    assert.equal(api.getSegmentStartSec(legacySeg), 12.5, `${label}: getSegmentStartSec`);
    assert.equal(api.getSegmentEndSec(legacySeg), 16.25, `${label}: getSegmentEndSec`);
    assert.equal(api.getSegmentChineseText(legacySeg), '你好，师兄！', `${label}: getSegmentChineseText`);
    assert.equal(api.getSegmentKhmerText(legacySeg), 'សួស្តី សិស្សច្បង!', `${label}: getSegmentKhmerText`);

    const norm = api.normalizeSegment(legacySeg, 0);
    assert.equal(norm.id, 'seg_42', `${label}: id`);
    assert.equal(norm.startSec, 12.5, `${label}: startSec`);
    assert.equal(norm.endSec, 16.25, `${label}: endSec`);
    assert.equal(norm.textZh, '你好，师兄！', `${label}: textZh`);
    assert.equal(norm.textKh, 'សួស្តី សិស្សច្បង!', `${label}: textKh`);
    assert.equal(norm.speaker, 'Lin Feng', `${label}: speaker`);
    assert.equal(norm.voiceId, 'km-KH-SreymomNeural', `${label}: voiceId`);
    assert.equal(norm.gender, 'female', `${label}: gender`);
    assert.equal(norm.speed, 1.18, `${label}: speed preserves baked auto-fit speed when speed="normal"`);
    assert.equal(norm.baseAudioDurationSec, 3.54, `${label}: baseAudioDurationSec`);
    assert.equal(norm.finalAudioDuration, 3.0, `${label}: finalAudioDuration`);
    assert.equal(norm.audioPath, legacySeg.audioFile, `${label}: audioPath`);
    assert.equal(norm.audioUrl, '/uploads/projects/my_drama/episodes/ep_1/audio/seg_42.mp3', `${label}: audioUrl`);
    assert.equal(norm.muted, true, `${label}: muted`);
    assert.equal(norm.skipTts, true, `${label}: skipTts`);
    assert.equal(norm.keepOriginal, true, `${label}: keepOriginal`);
    assert.equal(norm.trackRow, 1, `${label}: trackRow`);
    // Drifted legacy boolean keys removed
    assert.equal('isMuted' in norm, false, `${label}: isMuted stripped`);
    assert.equal('skipTTS' in norm, false, `${label}: skipTTS stripped`);
    // Non-canonical metadata preserved without data loss
    assert.equal(norm.sourceCueId, 'cue_42', `${label}: preserves sourceCueId`);
    assert.equal(norm.deliveryType, 'inner_thought', `${label}: preserves deliveryType`);
    assert.equal(norm.userShifted, true, `${label}: preserves userShifted`);

    // Strict canonical projection
    const strict = api.toCanonicalSegment(legacySeg, 0);
    assert.deepEqual(Object.keys(strict).sort(), [
      'audioOutdated', 'audioPath', 'audioUrl', 'baseAudioDurationSec',
      'endSec', 'finalAudioDuration', 'gender', 'id', 'keepOriginal', 'muted', 'skipTts',
      'speaker', 'speed', 'startSec', 'textKh', 'textZh', 'trackRow', 'voiceId',
    ], `${label}: strict canonical keys`);
  }

  // Speed keyword normalization
  assert.equal(normalizeSegmentSpeed('slow'), 0.85);
  assert.equal(normalizeSegmentSpeed('fast'), 1.2);
  assert.equal(normalizeSegmentSpeed('normal'), 1.0);
  assert.equal(normalizeSegmentSpeed(1.36), 1.36);
});

test('Phase 2B: short English answers override stale skipped-vocalization metadata', async () => {
  const fe = await loadFrontendSchemas();
  const staleAnswer = {
    originalChineseText: 'Yeah.',
    khmerText: 'បាទ',
    skipTTS: true,
    keepOriginal: true,
    ttsStatus: 'skipped_non_speech',
    translationStatus: 'skipped_non_speech',
    status: 'skipped_non_speech',
  };

  for (const [label, api] of [['backend', { normalizeSegment, isSegmentSkipTts }], ['frontend', fe]]) {
    const normalized = api.normalizeSegment(staleAnswer, 0);
    assert.equal(api.isSegmentSkipTts(staleAnswer), false, `${label}: answer remains voice-eligible`);
    assert.equal(normalized.skipTts, false, `${label}: skipTts cleared`);
    assert.equal(normalized.keepOriginal, false, `${label}: keepOriginal cleared`);
    assert.equal(normalized.ttsStatus, 'pending', `${label}: TTS returns to pending`);
    assert.equal(normalized.translationStatus, 'translated', `${label}: translation status restored`);
    assert.equal(normalized.status, 'translated', `${label}: segment status restored`);
  }
});

test('Phase 2B: VoiceSettings normalizes flat legacy keys into 4 canonical groups with unified bgVolume/khmerVolume', async () => {
  const fe = await loadFrontendSchemas();

  const legacyFlat = {
    duckingVolume: 0.35,
    khmerVolume: 1.45,
    voiceId: 'km-KH-SreymomNeural',
    speed: 'fast',
    zoom: 1.08,
    enableMirrorFlip: true,
    enableDemucs: false,
    separationPreset: 'studio',
    enableCustomBgm: true,
    bgmPath: 'bgm/theme.mp3',
  };

  for (const [label, api] of [['backend', { normalizeVoiceSettings, toCanonicalVoiceSettings, getCanonicalBgVolume, getCanonicalKhmerVolume }], ['frontend', fe]]) {
    assert.equal(api.getCanonicalBgVolume({}), 0.15, `${label}: missing bgVolume defaults to 15%`);
    assert.equal(api.normalizeVoiceSettings({}).audioMix.bgVolume, 0.15, `${label}: normalized missing bgVolume defaults to 15%`);
    assert.equal(api.getCanonicalBgVolume({ bgDuckVolume: 0.22 }), 0.22, `${label}: bgDuckVolume fallback`);
    assert.equal(api.getCanonicalBgVolume({ duckingVolume: 0.35 }), 0.35, `${label}: duckingVolume fallback`);
    assert.equal(api.getCanonicalBgVolume({ audioMix: { bgVolume: 0.28 }, duckingVolume: 0.9 }), 0.28, `${label}: audioMix.bgVolume priority`);
    assert.equal(api.getCanonicalKhmerVolume({ audioMix: { khmerVolume: 1.55 } }), 1.55, `${label}: khmerVolume`);

    const grouped = api.toCanonicalVoiceSettings(legacyFlat);
    assert.deepEqual(Object.keys(grouped).sort(), ['audioMix', 'cleanBgm', 'exportVideo', 'ttsDefaults'], `${label}: 4 groups`);
    assert.equal(grouped.audioMix.bgVolume, 0.35, `${label}: audioMix.bgVolume`);
    assert.equal(grouped.audioMix.khmerVolume, 1.45, `${label}: audioMix.khmerVolume`);
    assert.equal(grouped.audioMix.customBgmPath, 'bgm/theme.mp3', `${label}: customBgmPath from bgmPath`);
    assert.equal(grouped.ttsDefaults.voiceId, 'km-KH-SreymomNeural', `${label}: ttsDefaults.voiceId`);
    assert.equal(grouped.ttsDefaults.speed, 1.2, `${label}: ttsDefaults.speed`);
    assert.equal(grouped.exportVideo.zoomScale, 1.08, `${label}: exportVideo.zoomScale from zoom`);
    assert.equal(grouped.exportVideo.enableMirrorFlip, true, `${label}: exportVideo.enableMirrorFlip`);
    assert.equal(grouped.cleanBgm.enabled, false, `${label}: cleanBgm.enabled`);
    assert.equal(grouped.cleanBgm.preset, 'studio', `${label}: cleanBgm.preset`);

    // Compat mode preserves flat aliases synchronized with canonical groups
    const compat = api.normalizeVoiceSettings(legacyFlat, { preserveFlatLegacy: true });
    assert.equal(compat.bgVolume, 0.35, `${label}: compat bgVolume`);
    assert.equal(compat.duckingVolume, 0.35, `${label}: compat duckingVolume synced`);
    assert.equal(compat.audioMix.bgVolume, 0.35, `${label}: compat audioMix.bgVolume`);
  }
});

test('Phase 2B: Legacy series.json read/write round-trip through episodeService normalizes without data loss', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phase2b_schema_rt_'));
  const projectsDir = path.join(tempRoot, 'projects');
  const seriesId = 'legacy_drama_series';
  const seriesDir = path.join(projectsDir, seriesId);
  fs.mkdirSync(seriesDir, { recursive: true });

  const legacySeriesPayload = {
    id: seriesId,
    title: 'Legacy Drama',
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        displayTitle: 'ភាគទី 1: ដើមដំបូង',
        sourceVideoPath: 'projects/legacy_drama_series/episodes/ep_1/video/ep_1_source.mp4',
        video: { videoUrl: '/uploads/projects/legacy_drama_series/episodes/ep_1/video/ep_1_source.mp4' },
        masterAudioUrl: '/uploads/projects/legacy_drama_series/episodes/ep_1/audio/ep_1_narration_khmer.mp3',
        cleanBgAudioUrl: '/uploads/cache/demucs/no_vocals.wav',
        noVocalsPath: 'cache/demucs/no_vocals.wav',
        audioGenerated: true,
        audioOutdated: false,
        voiceSettings: {
          duckingVolume: 0.32,
          khmerVolume: 1.35,
          voiceId: 'km-KH-PisethNeural',
          enableDemucs: true,
        },
        scriptData: {
          segments: [
            {
              id: 1,
              startTime: '00:01.500',
              endSeconds: 4.25,
              original: '快跑！',
              khmer: 'រត់ឱ្យលឿន!',
              speakerName: 'Hero',
              voice: 'km-KH-PisethNeural',
              speakerGender: 'MALE',
              audioFile: 'ep_1_seg_1.mp3',
              isMuted: true,
              skipTTS: false,
              customMetaKeep: 'preserved_ok',
            },
            {
              id: 2,
              startSec: 5.0,
              endSec: 6.5,
              originalChineseText: '咳咳',
              khmerTranslatedText: 'សំឡេងក្អក',
              skipTTS: true,
              ttsStatus: 'skipped_non_speech',
            },
          ],
        },
      },
    ],
  };

  fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify(legacySeriesPayload), 'utf8');

  try {
    // 1. Read legacy series.json via sync & async boundaries
    const readSync = episodeService.getSeriesMetadata(seriesId, { projectsDir, skipHydration: true });
    assert.ok(readSync && readSync.episodes.length === 1);
    const epSync = readSync.episodes[0];
    assert.equal(epSync.videoUrl, '/uploads/projects/legacy_drama_series/episodes/ep_1/video/ep_1_source.mp4');
    assert.equal(epSync.videoPath, 'projects/legacy_drama_series/episodes/ep_1/video/ep_1_source.mp4');
    assert.equal(epSync.fullAudioUrl, '/uploads/projects/legacy_drama_series/episodes/ep_1/audio/ep_1_narration_khmer.mp3');
    assert.equal(epSync.bgmAudioUrl, '/uploads/cache/demucs/no_vocals.wav');
    assert.equal(epSync.cleanBgmPath, 'cache/demucs/no_vocals.wav');
    assert.equal(epSync.isDemucsDone, true);
    assert.equal(epSync.voiceSettings.audioMix.bgVolume, 0.32);
    assert.equal(epSync.voiceSettings.bgVolume, 0.32);

    const [seg1, seg2] = epSync.scriptData.segments;
    assert.equal(seg1.startSec, 1.5);
    assert.equal(seg1.endSec, 4.25);
    assert.equal(seg1.textZh, '快跑！');
    assert.equal(seg1.textKh, 'រត់ឱ្យលឿន!');
    assert.equal(seg1.muted, true);
    assert.equal('isMuted' in seg1, false);
    assert.equal(seg1.skipTts, false);
    assert.equal('skipTTS' in seg1, false);
    assert.equal(seg1.customMetaKeep, 'preserved_ok');
    assert.equal(seg2.skipTts, true);
    assert.equal('skipTTS' in seg2, false);

    // 2. Write back via saveSeriesMetadataAsync and verify canonical episode-data.json on disk
    await episodeService.saveSeriesMetadataAsync(readSync, { projectsDir });
    const epDataPath = path.join(seriesDir, 'episodes', 'ep_1', 'episode-data.json');
    assert.ok(fs.existsSync(epDataPath), 'Split-storage episode-data.json must be written');
    const persistedEpData = JSON.parse(fs.readFileSync(epDataPath, 'utf8'));
    assert.equal(persistedEpData.segments, undefined, 'Must not double-serialize segments outside scriptData.segments');
    assert.equal(persistedEpData.scriptData.segments[0].textKh, 'រត់ឱ្យលឿន!');
    assert.equal(persistedEpData.scriptData.segments[0].muted, true);
    assert.equal('isMuted' in persistedEpData.scriptData.segments[0], false);
    assert.equal(persistedEpData.scriptData.segments[1].skipTts, true);
    assert.equal('skipTTS' in persistedEpData.scriptData.segments[1], false);
    assert.equal(persistedEpData.voiceSettings.audioMix.bgVolume, 0.32);

    // 3. Re-read via async boundary & verify strict canonical Episode projection
    const readAsync = await episodeService.readSeriesMetadataAsync(seriesId, { projectsDir, skipDiskHydration: true });
    const strictEp = toCanonicalEpisode(readAsync.episodes[0]);
    assert.equal(strictEp.id, 'ep_1');
    assert.equal(strictEp.isDemucsDone, true);
    assert.equal(strictEp.segments.length, 2);
    assert.equal(strictEp.segments[0].textKh, 'រត់ឱ្យលឿន!');
    assert.equal(strictEp.segments[1].skipTts, true);

    const fe = await loadFrontendSchemas();
    const feStrictEp = fe.toCanonicalEpisode(readAsync.episodes[0]);
    assert.deepEqual(feStrictEp, strictEp, 'Frontend and backend strict Episode projections must match 100%');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Audio Mix: sticky voice settings keep bgVolume/duckingVolume synced across episodes and batch export uses one volume', async () => {
  const storageUrl = pathToFileURL(path.join(__dirname, '../../frontend/src/utils/projectStorage.js')).href;
  const { resolveStickyVoiceSettings, STICKY_CUSTOMIZE_SETTING_KEYS } = await import(storageUrl);
  assert.ok(STICKY_CUSTOMIZE_SETTING_KEYS.includes('bgVolume'), 'bgVolume must be sticky across episode switches');
  assert.ok(STICKY_CUSTOMIZE_SETTING_KEYS.includes('duckingVolume'), 'duckingVolume must be sticky across episode switches');
  assert.ok(STICKY_CUSTOMIZE_SETTING_KEYS.includes('khmerVolume'), 'khmerVolume must be sticky across episode switches');

  const switched = resolveStickyVoiceSettings({
    prevSettings: { bgVolume: 0.4, duckingVolume: 0.4, khmerVolume: 1.0 },
    savedGlobalSettings: { duckingVolume: 0.15, khmerVolume: 1.5 },
    episodeVoiceSettings: { bgVolume: 0.4, duckingVolume: 0.4, khmerVolume: 1.0 },
  });
  assert.equal(switched.bgVolume, 0.15);
  assert.equal(switched.duckingVolume, 0.15);
  assert.equal(switched.khmerVolume, 1.5);

  const { resolveExplicitBatchEpisodeBgVolume } = require('../services/batchExportService');
  assert.equal(resolveExplicitBatchEpisodeBgVolume(null, 0.15), 0.15, 'Batch export uses batch bgVolume even when episodes have stale settings');
  assert.equal(resolveExplicitBatchEpisodeBgVolume({ bgVolume: 0.25 }, 0.15), 0.25, 'Explicit API episode override still applies when provided');
});
