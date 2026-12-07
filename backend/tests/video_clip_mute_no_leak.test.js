'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { resolveAudioMixPolicy } = require('../services/ffmpeg/ffmpegAudioMixAndDucking');

test('resolveAudioMixPolicy: user-muted dialogue clip (#7) and muted Gap both mute separated Demucs stems', () => {
  const clips = [
    { start: 22.0, end: 25.0, isDialogue: true, isMuted: false },
    { start: 25.0, end: 26.5, isDialogue: true, isMuted: true, userMuted: true },
    { start: 26.5, end: 28.0, isDialogue: false, isMuted: true, userMuted: true },
    // Legacy auto-muted dialogue clip (no userMuted: true) stays ignored on separated stems
    { start: 30.0, end: 32.0, isDialogue: true, isMuted: true },
  ];

  const sepPolicy = resolveAudioMixPolicy({
    bgVolume: 0.4,
    khmerVolume: 1.3,
    isSeparatedStem: true,
    isCustomBgm: false,
    videoClips: clips,
  });

  assert.equal(sepPolicy.effectiveMutedClips.length, 2);
  assert.deepEqual(
    sepPolicy.effectiveMutedClips.map((c) => c.start),
    [25.0, 26.5],
    'Both explicit user-muted dialogue #7 and muted Gap must mute separated Demucs BGM'
  );
});

test('Live Preview & Timeline mute wiring prevents original Chinese video audio leakage', () => {
  const syncSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/components/player/usePlayerAudioSync.js'),
    'utf8'
  );
  const previewSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/components/player/VideoPlayerPreview.jsx'),
    'utf8'
  );
  const clipOpsSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/hooks/useClipOperations.js'),
    'utf8'
  );
  const appSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/App.jsx'),
    'utf8'
  );
  const proxySrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/src/hooks/useProxyPreview.js'),
    'utf8'
  );

  // 1. Manual video clip mute marks userMuted so both Live Preview and FFmpeg/Proxy honor it on dialogue clips
  assert.match(clipOpsSrc, /userMuted:\s*nextMuted/, 'handleToggleMuteVideoClip must record userMuted flag');
  assert.match(proxySrc, /'userMuted'/, 'useProxyPreview clip fingerprint must include userMuted');

  // 2. React <video muted={...}> must never fight externalBgAudioSrc, track mute, or muted clip state
  assert.match(previewSrc, /isVideoClipMutedAtTime\(videoClips,\s*effectiveTimelineTime\)/);
  assert.match(previewSrc, /Boolean\(externalBgAudioSrc\)\s*\|\|\s*isVideoTrackMuted\s*\|\|\s*isClipMutedNow/);

  // 3. Zero-lag mute gating in subscribePlayhead + hard GainNode cut + sync before bg.play()
  assert.match(syncSrc, /gateKey !== lastAudioGateKey/, 'subscribePlayhead must trigger immediate 0ms sync on mute transitions');
  assert.match(syncSrc, /cancelScheduledValues/, 'applyElementGainWithLimiter must hard-cut GainNode with cancelScheduledValues');
  assert.match(syncSrc, /syncLiveDuckingRef\.current\?\.\(playTlNow\)/, 'handlePlay must enforce mute state before starting audio');
  assert.match(syncSrc, /syncLiveDuckingRef\.current\?\.\(seekedTlNow\)/, 'handleSeeked must enforce mute state before starting audio');

  // 4. VIDEO 1 / VOICE 1 Timeline track mute buttons wired from App.jsx -> VideoPlayerPreview
  assert.match(appSrc, /isVideoTrackMuted=\{isVideoTrackMuted\}/);
  assert.match(appSrc, /isVoiceTrackMuted=\{isVoiceTrackMuted\}/);
});

test('Manual clip edits (Voice switch, Video clip mute, Delivery toggle) persist to episode-data.json and survive hydrate/sync/reload', async () => {
  const os = require('node:os');
  const { pathToFileURL } = require('node:url');
  const {
    saveSeriesMetadataAsync,
    readSeriesMetadataAsync,
    readEpisodeMetadataAsync,
    persistEpisodeTimelineOperation,
    syncSeriesMetadataSafely,
  } = require('../services/episodeService');
  const { buildSeriesSummary } = require('../services/episode/episodeSummary');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-clip-edits-'));
  const previousStorage = global.localStorage;
  const previousFetch = global.fetch;

  try {
    const seriesId = 'Persist_Manual_Edits_Series';
    const epId = 'ep_3';
    const initialSegments = [
      {
        id: 1,
        _uid: 'seg-voice-1',
        startSec: 0,
        endSec: 2.5,
        speaker: 'តួប្រុស 1',
        speakerGender: 'MALE',
        voiceGender: 'male',
        gender: 'male',
        voiceId: 'km-KH-PisethNeural',
        khmerVoiceId: 'km-KH-PisethNeural',
        khmerText: 'សួស្តី',
        textKh: 'សួស្តី',
        audioUrl: `/uploads/projects/${seriesId}/episodes/${epId}/audio/seg_1_km-KH-PisethNeural.mp3`,
        audioFile: 'seg_1_km-KH-PisethNeural.mp3',
        ttsStatus: 'ready',
        audioGenerated: true,
        deliveryType: 'out_loud',
        audioEffect: 'none',
      },
      {
        id: 2,
        _uid: 'seg-deliv-2',
        startSec: 2.6,
        endSec: 5.0,
        speaker: 'តួស្រី 1',
        speakerGender: 'FEMALE',
        voiceGender: 'female',
        gender: 'female',
        voiceId: 'km-KH-SreymomNeural',
        khmerVoiceId: 'km-KH-SreymomNeural',
        khmerText: 'តើអ្នកជាអ្នកណា?',
        textKh: 'តើអ្នកជាអ្នកណា?',
        audioUrl: `/uploads/projects/${seriesId}/episodes/${epId}/audio/seg_2_km-KH-SreymomNeural.mp3`,
        audioFile: 'seg_2_km-KH-SreymomNeural.mp3',
        ttsStatus: 'ready',
        audioGenerated: true,
        deliveryType: 'out_loud',
        audioEffect: 'none',
      },
    ];
    const initialClips = [
      { id: 'vc-1', start: 0, end: 2.5, sourceStart: 0, sourceEnd: 2.5, isDialogue: true, isMuted: false },
      { id: 'vc-2', start: 2.5, end: 5.0, sourceStart: 2.5, sourceEnd: 5.0, isDialogue: true, isMuted: false },
    ];

    // Write dummy audio files on disk so hydration checks see valid files
    const epAudioDir = path.join(tmpDir, seriesId, 'episodes', epId, 'audio');
    fs.mkdirSync(epAudioDir, { recursive: true });
    fs.writeFileSync(path.join(epAudioDir, 'seg_1_km-KH-PisethNeural.mp3'), Buffer.from('mp3-1'));
    fs.writeFileSync(path.join(epAudioDir, 'seg_2_km-KH-SreymomNeural.mp3'), Buffer.from('mp3-2'));

    await saveSeriesMetadataAsync({
      id: seriesId,
      title: 'Test Series',
      episodes: [{
        id: epId,
        episodeNumber: 3,
        title: 'EP3',
        status: 'voicing',
        audioGenerated: true,
        fullAudioUrl: `/uploads/projects/${seriesId}/episodes/${epId}/audio/ep_3_narration_khmer.mp3`,
        masterAudioSignature: 'old_sig',
        video: { videoId: 'vid-ep3', videoUrl: `/uploads/projects/${seriesId}/episodes/${epId}/video/v.mp4` },
        scriptData: { hasScript: true, totalSegments: 2, updatedAt: 1000, segments: initialSegments },
        videoClips: initialClips,
        videoClipsUpdatedAt: 1000,
      }],
    }, { projectsDir: tmpDir });

    // 1. Persist Delivery Toggle (ក្នុងចិត្ត / inner_thought) via atomic patch_segment
    const delivRes = await persistEpisodeTimelineOperation({
      projectsDir: tmpDir,
      seriesId,
      episodeId: epId,
      operation: 'patch_segment',
      segmentId: 2,
      segmentUid: 'seg-deliv-2',
      segmentIndex: 1,
      patch: {
        deliveryType: 'inner_thought',
        audioEffect: 'inner_thought_reverb',
        effectConfig: { inGain: 0.78, outGain: 0.85, delays: '70|150|240', decays: '0.42|0.28|0.15' },
        effectConfigKey: 'inner_thought_v2',
        deliveryOverride: true,
      },
    });
    assert.equal(delivRes.success, true);

    // 2. Persist Voice Switch (ប្រុស -> ស្រី) via atomic patch_segment
    const voiceRes = await persistEpisodeTimelineOperation({
      projectsDir: tmpDir,
      seriesId,
      episodeId: epId,
      operation: 'patch_segment',
      segmentId: 1,
      segmentUid: 'seg-voice-1',
      segmentIndex: 0,
      patch: {
        voice: 'km-KH-SreymomNeural',
        voiceId: 'km-KH-SreymomNeural',
        khmerVoiceId: 'km-KH-SreymomNeural',
        voiceOverride: 'km-KH-SreymomNeural',
        userOverridden: true,
        voiceAssignmentSource: 'manual',
        audioOutdated: true,
        textStatus: 'ready',
      },
    });
    assert.equal(voiceRes.success, true);

    // 3. Persist Video Clip Mute (វីដេអូ Muted) via atomic patch_video_clip
    const clipRes = await persistEpisodeTimelineOperation({
      projectsDir: tmpDir,
      seriesId,
      episodeId: epId,
      operation: 'patch_video_clip',
      clipId: 'vc-2',
      patch: { isMuted: true, muted: true, userMuted: true, autoMuted: false },
    });
    assert.equal(clipRes.success, true);

    // 4. Stale / older client /sync must NEVER overwrite any of the 3 persisted edits (nor wipe videoClips with [])
    await syncSeriesMetadataSafely(seriesId, {
      id: seriesId,
      episodes: [{
        id: epId,
        isSummary: true,
        scriptData: { hasScript: true, totalSegments: 2, updatedAt: 1000, segments: initialSegments },
        videoClips: [],
        videoClipsUpdatedAt: 1000,
      }],
    }, { projectsDir: tmpDir });

    // 5. Verify raw episode-data.json on disk + hydrated reload + summary metadata
    const epDataPath = path.join(tmpDir, seriesId, 'episodes', epId, 'episode-data.json');
    const rawDiskEp = JSON.parse(fs.readFileSync(epDataPath, 'utf8'));
    assert.equal(rawDiskEp.fullAudioUrl, null, 'stale baked master narration URL must be cleared');
    assert.equal(rawDiskEp.masterAudioSignature, null, 'stale masterAudioSignature must be cleared');

    const hydratedEp = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpDir });
    const [seg1, seg2] = hydratedEp.scriptData.segments;
    assert.equal(seg1.khmerVoiceId, 'km-KH-SreymomNeural');
    assert.equal(seg1.voiceOverride, 'km-KH-SreymomNeural');
    assert.equal(seg1.userOverridden, true);
    assert.equal(seg1.voiceAssignmentSource, 'manual');
    assert.equal(seg2.deliveryType, 'inner_thought');
    assert.equal(seg2.audioEffect, 'inner_thought_reverb');
    assert.equal(seg2.deliveryOverride, true);
    assert.equal(hydratedEp.videoClips[1].isMuted, true);
    assert.equal(hydratedEp.videoClips[1].muted, true);
    assert.equal(hydratedEp.videoClips[1].userMuted, true);

    const seriesMeta = await readSeriesMetadataAsync(seriesId, { projectsDir: tmpDir });
    const summary = buildSeriesSummary(seriesMeta);
    assert.ok(summary.episodes[0].videoClipsUpdatedAt >= clipRes.videoClipsUpdatedAt);

    // 6. Frontend storage & reload test: localStorage keeps overrides + applySpeakerVoiceToSegments never reverts voice
    const lsMap = new Map();
    global.localStorage = {
      get length() { return lsMap.size; },
      getItem(k) { return lsMap.has(k) ? lsMap.get(k) : null; },
      setItem(k, v) { lsMap.set(k, String(v)); },
      removeItem(k) { lsMap.delete(k); },
      key(i) { return [...lsMap.keys()][i] ?? null; },
    };
    const storageMod = await import(pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/projectStorage.js')).href);
    const speakerMod = await import(pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/speakerUtils.js')).href);

    storageMod.setActiveSeriesId(seriesId);
    storageMod.setActiveEpisodeId(epId);
    storageMod.saveSeriesList([{
      id: seriesId,
      title: 'Test Series',
      episodes: [hydratedEp],
    }]);

    const { episode: reloadedLocalEp } = storageMod.loadActiveSeriesAndEpisode();
    assert.equal(reloadedLocalEp.videoClips.length, 2, 'active episode in localStorage must preserve videoClips');
    assert.equal(reloadedLocalEp.videoClips[1].isMuted, true);
    assert.equal(reloadedLocalEp.videoClips[1].userMuted, true);

    const reg = speakerMod.buildSpeakerRegistry(reloadedLocalEp.scriptData.segments, {
      'spk_តួប្រុស_1': { speakerId: 'spk_តួប្រុស_1', voiceId: 'km-KH-PisethNeural', userOverridden: false },
    });
    const appliedSegs = speakerMod.applySpeakerVoiceToSegments(reloadedLocalEp.scriptData.segments, reg);
    assert.equal(appliedSegs[0].voiceId, 'km-KH-SreymomNeural', 'applySpeakerVoiceToSegments must not revert manual clip voice after trimSegmentForStorage');
    assert.equal(appliedSegs[0].userOverridden, true);
    assert.equal(appliedSegs[1].deliveryType, 'inner_thought');
    assert.equal(appliedSegs[1].deliveryOverride, true);

    // 7. Pending crash-recovery queue preserves independent clip + segment keys and flushes cleanly onto disk
    storageMod.recordPendingTimelinePersist({
      seriesId,
      episodeId: epId,
      pendingKey: `${seriesId}:${epId}:clip:vc-1`,
      operation: 'patch_video_clip',
      clipId: 'vc-1',
      patch: { isMuted: true, muted: true, userMuted: true, autoMuted: false },
      updatedAt: Date.now() + 10,
    });
    storageMod.recordPendingTimelinePersist({
      seriesId,
      episodeId: epId,
      pendingKey: `${seriesId}:${epId}:seg:seg-deliv-2`,
      operation: 'patch_segment',
      segmentId: 2,
      segmentUid: 'seg-deliv-2',
      patch: { deliveryType: 'out_loud', audioEffect: 'none', deliveryOverride: true },
      updatedAt: Date.now() + 20,
    });

    global.fetch = async (url, init = {}) => {
      assert.equal(init.method, 'PATCH');
      assert.ok(url.includes('/timeline'));
      const body = JSON.parse(init.body);
      const opResult = await persistEpisodeTimelineOperation({
        projectsDir: tmpDir,
        seriesId,
        episodeId: epId,
        ...body,
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(opResult) };
    };

    const flushRes = await storageMod.flushAllPendingTimelinePersists();
    assert.equal(flushRes.length, 2);
    assert.ok(flushRes.every((r) => r.success), 'both independent clip & segment pending writes must flush cleanly');

    const afterFlushEp = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpDir });
    assert.equal(afterFlushEp.videoClips[0].isMuted, true);
    assert.equal(afterFlushEp.videoClips[1].isMuted, true);
    assert.equal(afterFlushEp.scriptData.segments[1].deliveryType, 'out_loud');
  } finally {
    if (previousFetch === undefined) delete global.fetch;
    else global.fetch = previousFetch;
    if (previousStorage === undefined) delete global.localStorage;
    else global.localStorage = previousStorage;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
