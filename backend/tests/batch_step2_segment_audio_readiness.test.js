const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  computeEpisodeSegmentAudioState,
  isLegacyLeakyTurboStem,
  buildEpisodeSummary,
  buildEpisodeManifest,
} = require('../services/episode/episodeSummary');
const { applySafeDiskHydration } = require('../services/episode/episodeHydration');
const { persistEpisodeTimelineOperation } = require('../services/episode/episodeTimelineOps');
const { saveSeriesMetadata, getSeriesMetadata } = require('../services/episodeService');

function makeSpokenSeg(id, overrides = {}) {
  return {
    id,
    segmentId: id,
    _uid: `uid_${id}`,
    startSec: (id - 1) * 2,
    endSec: id * 2,
    originalChineseText: `第${id}句台词`,
    khmerText: `ឃ្លាសន្ទនាទី ${id}`,
    voiceId: 'km-KH-SreymomNeural',
    audioUrl: `/uploads/projects/test_step2/episodes/ep_1/audio/seg_${id}.mp3`,
    audioPath: `seg_${id}.mp3`,
    ttsStatus: 'ready',
    audioGenerated: true,
    audioOutdated: false,
    ...overrides,
  };
}

test('Clearing fullAudioUrl after Studio edits (inner_thought, voice switch, video/segment mute) keeps Step 2 ready (0 missing)', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2-studio-edits-'));
  const seriesId = 'test_step2';
  const epAudioDir = path.join(projectsDir, seriesId, 'episodes', 'ep_1', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });
  for (let i = 1; i <= 3; i++) {
    fs.writeFileSync(path.join(epAudioDir, `seg_${i}.mp3`), Buffer.from('ID3fake'));
  }

  try {
    saveSeriesMetadata({
      id: seriesId,
      title: 'Step 2 Studio Edit Test',
      episodes: [
        {
          id: 'ep_1',
          episodeNumber: 1,
          title: 'EP1',
          status: 'voicing',
          audioGenerated: true,
          hasAudio: true,
          audioOutdated: false,
          isAudioOutdated: false,
          fullAudioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/ep_1_narration_khmer.mp3`,
          fullAudioPath: path.join(epAudioDir, 'ep_1_narration_khmer.mp3'),
          masterAudioSignature: 'sig_old_master',
          videoClips: [{ id: 'clip_1', startSec: 0, endSec: 6, isMuted: false, muted: false }],
          scriptData: {
            mode: 'dialogue',
            hasScript: true,
            totalSegments: 4,
            segments: [
              makeSpokenSeg(1),
              makeSpokenSeg(2),
              makeSpokenSeg(3),
              {
                id: 4,
                segmentId: 4,
                startSec: 6,
                endSec: 7,
                originalChineseText: '咳咳',
                khmerText: 'សំឡេងក្អក',
                skipTTS: true,
                ttsStatus: 'skipped_non_speech',
                audioUrl: null,
              },
            ],
          },
        },
      ],
    }, { projectsDir });

    // 1. Toggle inner_thought (ក្នុងចិត្ត) via patch_segment
    await persistEpisodeTimelineOperation({
      seriesId,
      episodeId: 'ep_1',
      operation: 'patch_segment',
      segmentId: 1,
      patch: { deliveryType: 'inner_thought', audioEffect: 'inner_thought_reverb' },
      projectsDir,
    });

    // 2. Switch voice on seg 2 with valid cached audioUrl
    await persistEpisodeTimelineOperation({
      seriesId,
      episodeId: 'ep_1',
      operation: 'patch_segment',
      segmentId: 2,
      patch: {
        voiceId: 'km-KH-PisethNeural',
        voiceOverride: 'km-KH-PisethNeural',
        audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_2.mp3?t=2`,
        ttsStatus: 'ready',
        audioOutdated: false,
      },
      projectsDir,
    });

    // 3. Mute segment 3 and mute video clip 1
    await persistEpisodeTimelineOperation({
      seriesId,
      episodeId: 'ep_1',
      operation: 'patch_segment',
      segmentId: 3,
      patch: { muted: true, isMuted: true },
      projectsDir,
    });
    await persistEpisodeTimelineOperation({
      seriesId,
      episodeId: 'ep_1',
      operation: 'patch_video_clip',
      clipId: 'clip_1',
      patch: { isMuted: true, muted: true },
      projectsDir,
    });

    const loaded = getSeriesMetadata(seriesId, { forceDisk: true, projectsDir });
    const ep = loaded.episodes[0];
    assert.equal(ep.fullAudioUrl, null, 'Master narration URL cleared after Studio edits');
    assert.equal(ep.masterAudioSignature, null, 'Master signature cleared after Studio edits');
    assert.equal(ep.audioGenerated, true, 'Episode audioGenerated stays true from per-segment truth');
    assert.equal(ep.hasAudio, true, 'Episode hasAudio stays true from per-segment truth');
    assert.equal(ep.audioOutdated, false, 'Episode audioOutdated stays false when all spoken segments have valid audio');
    assert.equal(ep.isAudioOutdated, false);

    const summary = buildEpisodeSummary(ep);
    const manifest = buildEpisodeManifest(ep);
    assert.equal(summary.summaryStats.ar, 1);
    assert.equal(summary.summaryStats.vr, 3);
    assert.equal(summary.summaryStats.sc, 3);
    assert.equal(summary.summaryStats.vm, 0);
    assert.equal(summary.audioOutdated, undefined);
    assert.equal(manifest.audioOutdated, false);
    assert.equal(manifest.audioGenerated, true);

    const helpers = await import('../../frontend/src/components/dashboard/geminiRouteHelpers.js');
    const stageSel = await import('../../frontend/src/features/gemini-route/utils/batchStageSelection.js');
    const selectors = await import('../../frontend/src/features/gemini-route/utils/geminiRouteSelectors.js');

    // Both summary and full episode must report Step 2 done & 0 missing
    for (const candidate of [summary, manifest, ep, { ...ep, audioOutdated: true }]) {
      assert.equal(helpers.checkEpisodeHasAudioReady(candidate), true);
      assert.equal(helpers.getEpisodeMissingAudioCount(candidate), 0);
      assert.equal(stageSel.isEpisodeDoneForBatchStage(candidate, 'tts'), true);
      assert.equal(selectors.selectUnAudioEpisodes([candidate]).length, 0);
    }
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('Hydration heals stale episode-level isAudioOutdated=true when all spoken segments already have valid audio', () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2-hydrate-heal-'));
  const seriesId = 'test_step2';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', 'ep_1', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });
  fs.writeFileSync(path.join(epAudioDir, 'seg_1.mp3'), Buffer.from('ID3fake'));
  fs.writeFileSync(path.join(epAudioDir, 'seg_2.mp3'), Buffer.from('ID3fake'));

  try {
    const ep = {
      id: 'ep_1',
      episodeNumber: 1,
      status: 'translated',
      audioGenerated: false,
      hasAudio: false,
      audioOutdated: true,
      isAudioOutdated: true,
      fullAudioUrl: null,
      fullAudioPath: null,
      masterAudioSignature: null,
      scriptData: {
        hasScript: true,
        totalSegments: 2,
        segments: [
          makeSpokenSeg(1, { audioPath: path.join(epAudioDir, 'seg_1.mp3') }),
          makeSpokenSeg(2, { audioPath: path.join(epAudioDir, 'seg_2.mp3') }),
        ],
      },
    };

    const mutated = applySafeDiskHydration(ep, seriesId, seriesDir, projectsDir);
    assert.equal(mutated, true);
    assert.equal(ep.audioGenerated, true);
    assert.equal(ep.hasAudio, true);
    assert.equal(ep.status, 'voicing');
    assert.equal(ep.fullAudioUrl, null);

    const summary = buildEpisodeSummary(ep);
    assert.equal(summary.summaryStats.ar, 1);
    assert.equal(summary.summaryStats.vm, 0);
    assert.equal(summary.audioOutdated, undefined);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('Segments genuinely missing audioUrl or marked seg.audioOutdated=true are accurately counted as missing', async () => {
  const epWithGaps = {
    id: 'ep_9',
    episodeNumber: 9,
    audioGenerated: true,
    hasAudio: true,
    fullAudioUrl: null,
    scriptData: {
      hasScript: true,
      totalSegments: 5,
      segments: [
        makeSpokenSeg(1),
        makeSpokenSeg(2, { audioUrl: null, audioPath: null, audioFile: null, ttsStatus: 'pending' }),
        makeSpokenSeg(3, { audioOutdated: true, ttsStatus: 'outdated' }),
        {
          id: 4,
          segmentId: 4,
          originalChineseText: '哈哈哈',
          khmerText: 'សំឡេងសើច',
          skipTTS: true,
          ttsStatus: 'skipped_non_speech',
          audioUrl: null,
        },
        {
          id: 5,
          segmentId: 5,
          originalChineseText: '',
          khmerText: '',
          ttsStatus: 'empty_text',
          audioUrl: null,
        },
      ],
    },
  };

  const state = computeEpisodeSegmentAudioState(epWithGaps);
  assert.equal(state.totalSpokenCount, 3);
  assert.equal(state.voiceReadyCount, 1);
  assert.equal(state.missingAudioCount, 2);
  assert.equal(state.outdatedSegmentCount, 1);
  assert.equal(state.allSpokenReady, false);
  assert.equal(state.hasAudioOutdated, true);

  const summary = buildEpisodeSummary(epWithGaps);
  assert.equal(summary.summaryStats.ar, 0);
  assert.equal(summary.summaryStats.vr, 1);
  assert.equal(summary.summaryStats.sc, 3);
  assert.equal(summary.summaryStats.vm, 2);
  assert.equal(summary.audioOutdated, true);

  const helpers = await import('../../frontend/src/components/dashboard/geminiRouteHelpers.js');
  const stageSel = await import('../../frontend/src/features/gemini-route/utils/batchStageSelection.js');

  assert.equal(helpers.checkEpisodeHasAudioReady(epWithGaps), false);
  assert.equal(helpers.getEpisodeMissingAudioCount(epWithGaps), 2);
  assert.equal(helpers.checkEpisodeHasAudioReady(summary), false);
  assert.equal(helpers.getEpisodeMissingAudioCount(summary), 2);
  assert.equal(stageSel.isEpisodeDoneForBatchStage(summary, 'tts'), false);
});

test('Legacy v3_subtitle_hybrid Demucs Turbo stems are flagged pending while v5_subtitle_hybrid_vocal_guard stays ready', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'demucs-v3-vs-v5-'));
  const legacyDir = path.join(tmpDir, 'legacy_v3');
  const cleanDir = path.join(tmpDir, 'clean_v5');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(cleanDir, { recursive: true });

  const legacyWav = path.join(legacyDir, 'no_vocals.wav');
  const cleanWav = path.join(cleanDir, 'no_vocals.wav');
  fs.writeFileSync(legacyWav, Buffer.alloc(128));
  fs.writeFileSync(cleanWav, Buffer.alloc(128));
  fs.writeFileSync(path.join(legacyDir, 'provenance.json'), JSON.stringify({
    separationPreset: 'turbo',
    cacheModelKey: 'htdemucs_voc_ft_clean_v4',
    audioProcessingVersion: 'v3_subtitle_hybrid',
  }));
  fs.writeFileSync(path.join(cleanDir, 'provenance.json'), JSON.stringify({
    separationPreset: 'turbo',
    cacheModelKey: 'htdemucs_subtitle_hybrid_v3',
    audioProcessingVersion: 'v5_subtitle_hybrid_vocal_guard',
  }));

  try {
    assert.equal(isLegacyLeakyTurboStem(legacyWav), true);
    assert.equal(isLegacyLeakyTurboStem(cleanWav), false);

    const legacyEp = {
      id: 'ep_8',
      episodeNumber: 8,
      isDemucsDone: true,
      hasDemucs: true,
      separationPreset: 'turbo',
      cleanBgmPath: legacyWav,
      bgmAudioUrl: legacyWav,
      separationArtifacts: {
        turbo: { cleanBgmPath: legacyWav, bgmAudioUrl: legacyWav },
      },
      scriptData: { segments: [makeSpokenSeg(1)] },
    };
    const cleanEp = {
      ...legacyEp,
      id: 'ep_7',
      episodeNumber: 7,
      cleanBgmPath: cleanWav,
      bgmAudioUrl: cleanWav,
      separationArtifacts: {
        turbo: { cleanBgmPath: cleanWav, bgmAudioUrl: cleanWav },
      },
    };

    const legacySummary = buildEpisodeSummary(legacyEp);
    const legacyManifest = buildEpisodeManifest(legacyEp);
    const cleanSummary = buildEpisodeSummary(cleanEp);
    const cleanManifest = buildEpisodeManifest(cleanEp);

    assert.equal(legacySummary.isDemucsDone, false);
    assert.equal(legacyManifest.isDemucsDone, false);
    assert.deepEqual(legacyManifest.separationPresetsReady, []);

    assert.equal(cleanSummary.isDemucsDone, true);
    assert.equal(cleanManifest.isDemucsDone, true);
    assert.deepEqual(cleanManifest.separationPresetsReady, ['turbo']);

    const helpers = await import('../../frontend/src/components/dashboard/geminiRouteHelpers.js');
    assert.equal(helpers.checkEpisodeHasDemucsReady(legacyManifest, null, null, 'turbo'), false);
    assert.equal(helpers.checkEpisodeHasDemucsReady(cleanManifest, null, null, 'turbo'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Left sidebar (computeBatchSidebarStats) and top filter bar (computeUnifiedStageSummary) match 100% when ar=1 with audioOutdated=true and no fullAudioUrl', async () => {
  const stageSel = await import('../../frontend/src/features/gemini-route/utils/batchStageSelection.js');
  const selectors = await import('../../frontend/src/features/gemini-route/utils/geminiRouteSelectors.js');

  const episodes = [
    // 1. Clean voiced + demucs episode
    {
      id: 'ep_1',
      episodeNumber: 1,
      isSummary: true,
      audioGenerated: true,
      hasAudio: true,
      audioOutdated: false,
      fullAudioUrl: null,
      isDemucsDone: true,
      hasDemucs: true,
      separationPreset: 'turbo',
      separationPresetsReady: ['turbo'],
      summaryStats: { n: 38, tb: 0, vb: 0, b: 0, av: 1, ar: 1, vr: 38, sc: 38, vm: 0, af: 1, cm: 0, ocr: 0, mc: 8, fc: 30 },
    },
    // 2. Voiced + demucs episode with stale episode-level audioOutdated=true / isAudioOutdated=true (no fullAudioUrl)
    {
      id: 'ep_8',
      episodeNumber: 8,
      isSummary: true,
      audioGenerated: true,
      hasAudio: true,
      audioOutdated: true,
      isAudioOutdated: true,
      fullAudioUrl: null,
      isDemucsDone: true,
      hasDemucs: true,
      separationPreset: 'turbo',
      separationPresetsReady: ['turbo'],
      summaryStats: { n: 17, tb: 0, vb: 0, b: 0, av: 1, ar: 1, vr: 17, sc: 17, vm: 0, af: 1, cm: 0, ocr: 0, mc: 7, fc: 10 },
    },
    // 3. Genuinely unvoiced episode (ar=0, vm=5)
    {
      id: 'ep_9',
      episodeNumber: 9,
      isSummary: true,
      audioGenerated: false,
      hasAudio: false,
      audioOutdated: true,
      fullAudioUrl: null,
      isDemucsDone: true,
      hasDemucs: true,
      separationPreset: 'turbo',
      separationPresetsReady: ['turbo'],
      summaryStats: { n: 28, tb: 0, vb: 5, b: 5, av: 1, ar: 0, vr: 23, sc: 28, vm: 5, af: 0, cm: 0, ocr: 0, mc: 10, fc: 18 },
    },
  ];

  const ctx = { separationPreset: 'turbo' };
  const sidebarStats = stageSel.computeBatchSidebarStats(episodes, ctx);
  const topVoice = stageSel.computeUnifiedStageSummary(episodes, 'tts', ctx);
  const topAll = stageSel.computeUnifiedStageSummary(episodes, 'all', ctx);
  const selectorVoiceCount = selectors.selectCompletedAudioCount(episodes);

  assert.equal(sidebarStats.voicedCount, 2);
  assert.equal(topVoice.done, 2);
  assert.equal(topVoice.todo, 1);
  assert.equal(selectorVoiceCount, 2);
  assert.equal(sidebarStats.voicedCount, topVoice.done);

  assert.equal(sidebarStats.allDoneCount, 2);
  assert.equal(topAll.done, 2);
  assert.equal(sidebarStats.allDoneCount, topAll.done);

  // Structural guard: HomeDashboard & DubbingStepCardsBar & useDubbingFeature must use unified checkEpisodeHasAudioReady without redundant !ep.audioOutdated
  const homeSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/layout/HomeDashboard.jsx'), 'utf8');
  assert.doesNotMatch(homeSrc, /checkEpisodeHasAudioReady\([^)]*\)\s*&&\s*!ep\??\.audioOutdated/);
  assert.match(homeSrc, /\^_\?tmp_/);
  const seriesRoutesSrc = fs.readFileSync(path.resolve(__dirname, '../routes/seriesRoutes.js'), 'utf8');
  assert.match(seriesRoutesSrc, /\^_\?tmp_/);
});

test('Hydration heals stale episode-level isAudioOutdated=true and preserves matching master narration MP3 + .sig', () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step2-hydrate-master-sig-'));
  const seriesId = 'test_step2_sig';
  const seriesDir = path.join(projectsDir, seriesId);
  const epAudioDir = path.join(seriesDir, 'episodes', 'ep_32', 'audio');
  fs.mkdirSync(epAudioDir, { recursive: true });
  const seg1Path = path.join(epAudioDir, 'seg_1.mp3');
  const seg2Path = path.join(epAudioDir, 'seg_2.mp3');
  fs.writeFileSync(seg1Path, Buffer.from('ID3fake1'));
  fs.writeFileSync(seg2Path, Buffer.from('ID3fake2'));

  const { computeMasterAudioSignature } = require('../services/ttsService');
  const segments = [
    makeSpokenSeg(1, { audioPath: seg1Path, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_32/audio/seg_1.mp3`, audioFile: 'seg_1.mp3' }),
    makeSpokenSeg(2, { audioPath: seg2Path, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_32/audio/seg_2.mp3`, audioFile: 'seg_2.mp3' }),
  ];
  const masterPath = path.join(epAudioDir, 'ep_32_narration_khmer.mp3');
  fs.writeFileSync(masterPath, Buffer.alloc(1500, 1));
  fs.writeFileSync(`${masterPath}.sig`, computeMasterAudioSignature(segments), 'utf8');

  try {
    const ep = {
      id: 'ep_32',
      episodeNumber: 32,
      status: 'voicing',
      audioGenerated: true,
      hasAudio: true,
      audioOutdated: false,
      isAudioOutdated: true,
      fullAudioUrl: null,
      fullAudioPath: null,
      masterAudioSignature: null,
      scriptData: {
        hasScript: true,
        totalSegments: 2,
        segments,
      },
    };

    const mutated = applySafeDiskHydration(ep, seriesId, seriesDir, projectsDir);
    assert.equal(mutated, true);
    assert.equal(ep.audioOutdated, false);
    assert.equal(ep.isAudioOutdated, false);
    assert.equal(ep.fullAudioUrl, `/uploads/projects/${seriesId}/episodes/ep_32/audio/ep_32_narration_khmer.mp3`);
    assert.equal(ep.fullAudioPath, masterPath);

    // Mismatched .sig with isAudioOutdated=true MUST still stay rejected
    fs.writeFileSync(`${masterPath}.sig`, 'stale_wrong_sig', 'utf8');
    ep.isAudioOutdated = true;
    ep.fullAudioUrl = `/uploads/projects/${seriesId}/episodes/ep_32/audio/ep_32_narration_khmer.mp3`;
    ep.fullAudioPath = masterPath;
    const mutatedMismatch = applySafeDiskHydration(ep, seriesId, seriesDir, projectsDir);
    assert.equal(mutatedMismatch, true);
    assert.equal(ep.fullAudioUrl, null);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test('Batch TTS persistence clears both audioOutdated and isAudioOutdated on clean completion', () => {
  const persistenceSrc = fs.readFileSync(
    path.resolve(__dirname, '../routes/audio/ttsBatchPersistence.js'),
    'utf8'
  );
  assert.match(persistenceSrc, /targetEp\.audioOutdated\s*=\s*hasAnyFailures;\s*\r?\n\s*targetEp\.isAudioOutdated\s*=\s*hasAnyFailures;/);
  assert.match(persistenceSrc, /targetEp\.audioOutdated\s*=\s*nextAudioOutdated;\s*\r?\n\s*targetEp\.isAudioOutdated\s*=\s*nextAudioOutdated;/);

  const singleRunnerSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/features/dubbing-runner/singleEpisodeRunners.js'),
    'utf8'
  );
  assert.match(singleRunnerSrc, /audioOutdated:\s*failedCount\s*>\s*0,\s*\r?\n\s*isAudioOutdated:\s*failedCount\s*>\s*0,/);
});
