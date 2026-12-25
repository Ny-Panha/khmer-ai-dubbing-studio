import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLIP_SPEED_PRESETS,
  CLIP_SPEED_STEP,
  stepClipSpeed,
  shouldPreferMasterNarration,
  getEpisodeAudioPlaybackPlan,
  resolveSegmentAudioUrl,
  isAudioUrlForEpisodeScope,
  shouldLoadSegmentAudioUrl,
  resolveSegmentTimelineEndBound,
  buildNextSpokenSegmentStartMap,
  applySegmentSpeedDrafts,
  getSegmentRelativePlaybackRateForSegment,
  resolveRenderedVoiceDuration,
  recomputeSegmentAudioOverrun,
  computeSegmentAudioSyncTarget,
  startSegmentAudioAtOffset,
  getUncachedActiveSegmentKeys,
  shouldUseHtmlAudioFallback,
  isSegmentVoiceSwitching,
  isVideoClipMutedAtTime,
  computeLiveVideoAudioPlan,
} from './audioSyncUtils.js';
import { getSegmentSpeedDraftPreviewKey } from './sliderDraftPreview.js';
import { promoteNonCollidingVoiceClips, resolveVoiceSegmentBounds } from './timelineOps.js';
import { allocateVoiceSegmentRows } from './timelineUtils.js';
import {
  normalizeEffectConfigKey,
  isPreBakedThoughtAudioRef,
  shouldApplyRealtimeInnerThoughtReverb,
  hasValidReusableAudioForDelivery,
  resolveDryAudioFieldsForOutLoud,
} from './voiceCacheUtils.js';
import {
  createInnerThoughtEffectChain,
  AudioBufferLRUCache,
  DEFAULT_MAX_CACHED_BUFFERS,
  DEFAULT_PRELOAD_LOOKAHEAD_SEC,
  DEFAULT_PRELOAD_MAX_CLIPS,
  DEFAULT_MAX_CONCURRENT_DECODES,
  WebAudioScheduler,
  syncMediaElementInnerThoughtEffect,
  disconnectMediaElementInnerThoughtEffect,
} from './webAudioScheduler.js';

test('bounds decoded audio cache and limits preload work', () => {
  assert.equal(DEFAULT_MAX_CACHED_BUFFERS, 40);
  assert.equal(DEFAULT_PRELOAD_LOOKAHEAD_SEC, 15);
  assert.equal(DEFAULT_PRELOAD_MAX_CLIPS, 6);
  assert.equal(DEFAULT_MAX_CONCURRENT_DECODES, 2);

  const cache = new AudioBufferLRUCache();
  assert.equal(cache.maxConcurrent, 2);
  for (let index = 0; index < 45; index++) {
    cache.set(`/clip-${index}.mp3`, { duration: 1 });
  }
  assert.equal(cache.size(), 40);
  assert.equal(cache.has('/clip-0.mp3'), false);
  assert.equal(cache.has('/clip-44.mp3'), true);

  cache.clear();
  assert.equal(cache.size(), 0);

  const scheduler = new WebAudioScheduler();
  scheduler.lruCache.set('/episode-clip.mp3', { duration: 1 });
  scheduler.destroy();
  assert.equal(scheduler.lruCache.size(), 0);
});

test('uses HTML audio for uncached imminent clips and suspended Web Audio contexts', () => {
  const segments = [
    { id: 1, startSec: 1, audioDurationSec: 2, audioUrl: '/uploads/clip-1.mp3' },
    { id: 2, startSec: 4, audioDurationSec: 2, audioUrl: '/uploads/clip-2.mp3' },
    { id: 3, startSec: 1, audioDurationSec: 2, audioUrl: '/uploads/old.mp3', audioOutdated: true },
    { id: 4, startSec: 1, audioDurationSec: 2, audioUrl: '/uploads/switch.mp3', audioOutdated: true, isVoiceSwitching: true, textStatus: 'generating' },
  ];
  assert.deepEqual(
    getUncachedActiveSegmentKeys(segments, 1, { isCached: (url) => url === '/uploads/clip-2.mp3' }),
    ['1', '4']
  );
  assert.equal(shouldUseHtmlAudioFallback({ useWebAudio: true }, 'suspended'), true);
  assert.equal(shouldUseHtmlAudioFallback({ useWebAudio: true }, 'running'), false);
  assert.equal(isSegmentVoiceSwitching(segments[3]), true);
  assert.equal(isSegmentVoiceSwitching({
    isVoiceSwitching: true,
    ttsStatus: 'ready',
    audioOutdated: false,
    audioUrl: '/uploads/ready.mp3',
  }), false);
});

test('retries a transient decode failure after pending work is cancelled', async () => {
  const cache = new AudioBufferLRUCache();
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) throw new TypeError('temporary network failure');
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
  };
  const context = {
    decodeAudioData: async () => ({
      numberOfChannels: 1,
      sampleRate: 1000,
      duration: 0.008,
      getChannelData: () => new Float32Array(8),
    }),
  };
  try {
    assert.equal(await cache.loadAndDecode('/retry.mp3', context), null);
    cache.cancelPending();
    assert.ok(await cache.loadAndDecode('/retry.mp3', context));
    assert.equal(fetchCount, 2);
  } finally {
    cache.clear();
    globalThis.fetch = originalFetch;
  }
});

test('never exceeds the shared concurrent decode limit, including priority loads', async () => {
  const cache = new AudioBufferLRUCache();
  const originalFetch = globalThis.fetch;
  const pendingResponses = [];
  globalThis.fetch = () => new Promise((resolve) => pendingResponses.push(resolve));
  const context = {
    decodeAudioData: async () => ({
      numberOfChannels: 1,
      sampleRate: 1000,
      duration: 0.008,
      getChannelData: () => new Float32Array(8),
    }),
  };
  try {
    const first = cache.loadAndDecode('/first.mp3', context);
    const second = cache.loadAndDecode('/second.mp3', context);
    assert.equal(await cache.loadAndDecode('/priority.mp3', context, { priority: true }), null);
    assert.equal(pendingResponses.length, 2);
    assert.equal(cache.inflight.size, 2);
    pendingResponses.forEach((resolve) => resolve({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    }));
    await Promise.all([first, second]);
  } finally {
    cache.clear();
    globalThis.fetch = originalFetch;
  }
});

function createAudio({ currentTime = 0, ended = false } = {}) {
  const audio = {
    currentTime,
    duration: 4,
    ended,
    paused: true,
    readyState: 1,
    seeking: false,
    playCalls: [],
    play() {
      this.playCalls.push(this.currentTime);
      this.paused = false;
      return Promise.resolve();
    },
  };
  return audio;
}

test('starts a segment at its base offset when replaying an ended clip', async () => {
  const audio = createAudio({ currentTime: 3.9, ended: true });
  const activeItem = { hasEnded: true };

  await startSegmentAudioAtOffset(audio, activeItem, 0.18);

  assert.equal(audio.currentTime, 0.18);
  assert.equal(activeItem.hasEnded, false);
  assert.deepEqual(audio.playCalls, [0.18]);
});

test('rewinds stale audio when playback starts directly at the segment head', async () => {
  const audio = createAudio({ currentTime: 0.03 });

  await startSegmentAudioAtOffset(audio, null, 0);

  assert.equal(audio.currentTime, 0);
  assert.deepEqual(audio.playCalls, [0]);
});

test('prefers the master narration only while it is present and current', () => {
  assert.equal(shouldPreferMasterNarration({ fullAudioUrl: '/uploads/master.mp3' }), true);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    segments: [{ speedPending: true }],
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    segments: [{ audioOutdated: true }],
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    audioOutdated: true,
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: '/uploads/master.mp3',
    audioBaked: true,
  }), false);
});

test('uses current segment audio instead of a master track when both are available', () => {
  const episode = {
    fullAudioUrl: '/uploads/projects/s1/episodes/ep_1/audio/master.mp3',
    audioGenerated: true,
    seriesId: 's1',
    episodeId: 'ep_1',
    segments: [{
      id: 7,
      khmerText: 'A spoken line',
      ttsStatus: 'ready',
      audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/seg_7.mp3',
    }],
  };

  assert.equal(getEpisodeAudioPlaybackPlan(episode).mode, 'segments');
  assert.equal(shouldPreferMasterNarration(episode), false);
  assert.equal(shouldPreferMasterNarration({
    ...episode,
    segments: [{ id: 7, khmerText: 'A line missing its segment MP3' }],
  }), true);
});

test('exposes all 11 clip speed presets and steps cleanly by ±0.05 without drift', () => {
  assert.deepEqual(
    CLIP_SPEED_PRESETS.map((preset) => preset.val),
    [0.75, 1.0, 1.25, 1.3, 1.35, 1.4, 1.45, 1.5, 1.6, 1.7, 1.8]
  );
  assert.equal(CLIP_SPEED_STEP, 0.05);
  assert.equal(stepClipSpeed(1.06, CLIP_SPEED_STEP), 1.11);
  assert.equal(stepClipSpeed(1.06, -CLIP_SPEED_STEP), 1.01);
  assert.equal(stepClipSpeed(1.35, CLIP_SPEED_STEP), 1.4);
  assert.equal(stepClipSpeed(1.3, -CLIP_SPEED_STEP), 1.25);
  assert.equal(stepClipSpeed(0.52, -CLIP_SPEED_STEP), 0.5);
  assert.equal(stepClipSpeed(1.98, CLIP_SPEED_STEP), 2.0);
});

test('auto-fitted #4 audio keeps the full baked-speed clip while explicit speed changes remain relative', () => {
  const segment = {
    id: 4,
    startSec: 12.5,
    endSec: 13.8,
    audioStartSec: 12.5,
    audioEndSec: 14.75,
    audioDurationSec: 2.2501,
    finalAudioDuration: 2.2501,
    speed: 1,
    appliedSpeed: 1.18,
    audioFileSpeed: 1.18,
    audioUrl: '/uploads/projects/s1/episodes/ep_2/audio/seg_4.mp3',
  };
  const playbackRate = getSegmentRelativePlaybackRateForSegment(segment);
  const target = computeSegmentAudioSyncTarget({
    seg: segment,
    now: 12.5,
    audioDuration: 2.2501,
    detectedLeadSkipSec: 0,
    playbackRate,
  });

  assert.equal(playbackRate, 1);
  assert.equal(target.effectiveSegEnd, 14.75);
  assert.equal(target.segAudioEndLimit, 2.25);
  assert.equal(
    getSegmentRelativePlaybackRateForSegment({ ...segment, userCustomSpeed: true }),
    1 / 1.18
  );
  assert.equal(
    getSegmentRelativePlaybackRateForSegment({ ...segment, speedPending: true }),
    1 / 1.18
  );
});

test('speed drafts resize true rendered extent and update audio timing across supported speeds', () => {
  const segment = {
    id: 'speed-preview',
    audioUrl: '/uploads/audio/speed-preview.mp3',
    audioStartSec: 10,
    startSec: 10,
    endSec: 12,
    audioEndSec: 13.6,
    baseAudioDurationSec: 3.6,
    finalAudioDuration: 3.6,
    audioDurationSec: 3.6,
    speed: 1,
    appliedSpeed: 1,
  };
  const previewKey = getSegmentSpeedDraftPreviewKey(segment, 0);
  for (const speed of [0.75, 1, 1.4, 1.8]) {
    const drafted = applySegmentSpeedDrafts([segment], new Map([[previewKey, speed]]))[0];
    const expectedDuration = Number((3.6 / speed).toFixed(4));
    assert.equal(drafted.finalAudioDuration, expectedDuration, `${speed}x finalAudioDuration`);
    assert.equal(drafted.audioDurationSec, expectedDuration, `${speed}x audioDurationSec`);
    assert.equal(drafted.audioEndSec, Number((10 + expectedDuration).toFixed(3)), `${speed}x audioEndSec`);
    assert.equal(resolveRenderedVoiceDuration(drafted, {
      rawStart: 10,
      rawAudioExtent: 3.6 / speed,
      slotSpan: 2,
      storedSpeed: 1,
      draftSpeed: speed,
    }), 3.6 / speed, `${speed}x rendered extent must not clamp to subtitle slot`);
  }
});

test('live speed drafts immediately update collision state and promote cleared clips', () => {
  const first = {
    id: 'first',
    startSec: 10,
    endSec: 11,
    audioStartSec: 10,
    audioEndSec: 13.6,
    baseAudioDurationSec: 3.6,
    finalAudioDuration: 3.6,
    audioDurationSec: 3.6,
    speed: 1,
    appliedSpeed: 1,
    audioUrl: '/uploads/audio/first.mp3',
  };
  const next = {
    id: 'next',
    startSec: 12.7,
    endSec: 13.7,
    audioStartSec: 12.7,
    audioEndSec: 13.7,
    finalAudioDuration: 1,
    audioDurationSec: 1,
    audioUrl: '/uploads/audio/next.mp3',
    trackRow: 1,
  };
  const previewKey = getSegmentSpeedDraftPreviewKey(first, 0);
  const applySpeed = (speed) => {
    const firstDraft = applySegmentSpeedDrafts([first], new Map([[previewKey, speed]]))[0];
    const draftSegments = [firstDraft, next];
    const firstBounds = resolveVoiceSegmentBounds(firstDraft, 0);
    assert.equal(firstBounds.end > next.audioStartSec, speed === 0.75, `${speed}x collision state`);
    return promoteNonCollidingVoiceClips(draftSegments).segments[1].trackRow;
  };

  assert.equal(applySpeed(0.75), 1, 'slower preview overlaps and moves the next clip to VOICE 2');
  assert.equal(applySpeed(1.4), 0, 'faster preview clears the collision and restores VOICE 1');
  assert.equal(applySpeed(1.8), 0, 'fastest tested preview remains clear on VOICE 1');
});

test('live speed drafts immediately stagger and unstagger adjacent voice clips', () => {
  const first = {
    id: 'first-row',
    audioStartSec: 10,
    startSec: 10,
    endSec: 11,
    baseAudioDurationSec: 3.6,
    finalAudioDuration: 3.6,
    audioDurationSec: 3.6,
    speed: 1,
    appliedSpeed: 1,
    audioUrl: '/uploads/audio/first-row.mp3',
  };
  const next = {
    id: 'next-row',
    audioStartSec: 12.7,
    startSec: 12.7,
    endSec: 13.7,
    finalAudioDuration: 1,
    audioDurationSec: 1,
    audioUrl: '/uploads/audio/next-row.mp3',
  };
  const previewKey = getSegmentSpeedDraftPreviewKey(first, 0);
  const getRowsAtSpeed = (speed) => {
    const draftedFirst = applySegmentSpeedDrafts([first], new Map([[previewKey, speed]]))[0];
    return allocateVoiceSegmentRows([draftedFirst, next]);
  };

  assert.deepEqual(getRowsAtSpeed(0.75), [0, 1], 'slowing the first clip introduces a VOICE 2 collision');
  assert.deepEqual(getRowsAtSpeed(1.4), [0, 0], 'speeding up the first clip clears collision and returns to VOICE 1');
});

test('audio overrun follows the next chronological spoken segment on the matching lane', () => {
  const segment = { audioStartSec: 20, audioEndSec: 22.8, trackRow: 0, audioUrl: '/20.mp3' };
  const shiftedOtherLane = {
    audioStartSec: 22,
    audioEndSec: 23,
    trackRow: 1,
    userShifted: true,
    audioUrl: '/22.mp3',
  };
  const sameLaneNext = { audioStartSec: 23.2, trackRow: 0, audioUrl: '/23.mp3' };
  const segments = [segment, shiftedOtherLane, sameLaneNext];

  assert.equal(recomputeSegmentAudioOverrun(segment, segments, 0), false);
  assert.equal(recomputeSegmentAudioOverrun({ ...segment, audioEndSec: 23.5 }, segments, 0), true);
  assert.equal(recomputeSegmentAudioOverrun(segment, [segment], 0), false);
});

test('mutes both raw video and Clean Demucs BGM across muted #7 dialogue clip and Gap (00:25–00:28)', () => {
  const videoClips = [
    { id: 'c6', start: 22.0, end: 25.0, name: '#6 តួប្រុស 1', isDialogue: true, isMuted: false },
    { id: 'c7', start: 25.0, end: 26.5, name: '#7 តួប្រុស 1', isDialogue: true, isMuted: true, userMuted: true },
    { id: 'gap7', start: 26.5, end: 28.0, name: 'Gap', isDialogue: false, isMuted: true, userMuted: true },
    { id: 'c8', start: 28.0, end: 31.0, name: '#8 តួស្រី 1', isDialogue: true, isMuted: false },
  ];

  // Unmuted #6 at 23.0s allows audio
  assert.equal(isVideoClipMutedAtTime(videoClips, 23.0), false);
  const planBefore = computeLiveVideoAudioPlan({
    time: 23.0,
    videoClips,
    duckVal: 0.4,
    isSpeaking: true,
    hasSpeakingIntervals: true,
    isDemucsActive: false,
  });
  assert.equal(planBefore.videoMuted, false);
  assert.equal(planBefore.videoGain, 0.4);

  // Muted #7 (25.5s), exact #7->Gap boundary (26.5s), and Gap (27.0s) MUST mute raw video AND Clean BGM
  for (const t of [24.98, 25.0, 25.5, 26.5, 27.0, 27.99]) {
    const rawPlan = computeLiveVideoAudioPlan({
      time: t,
      videoClips,
      duckVal: 0.4,
      isSpeaking: t < 26.5,
      hasSpeakingIntervals: true,
      isDemucsActive: false,
    });
    assert.equal(rawPlan.videoMuted, true, `raw video must stay muted at t=${t}`);
    assert.equal(rawPlan.videoGain, 0, `raw video gain must be 0 at t=${t}`);

    const demucsPlan = computeLiveVideoAudioPlan({
      time: t,
      videoClips,
      duckVal: 0.4,
      isSpeaking: t < 26.5,
      hasSpeakingIntervals: true,
      isDemucsActive: true,
    });
    assert.equal(demucsPlan.videoMuted, true, `raw video must stay muted under Demucs at t=${t}`);
    assert.equal(demucsPlan.bgMuted, true, `Demucs BGM must also mute on user-muted #7/Gap at t=${t}`);
    assert.equal(demucsPlan.bgGain, 0, `Demucs BGM gain must be 0 at t=${t}`);
  }

  // Legacy already-saved muted dialogue clip (isMuted:true, isDialogue:true, without autoMuted:true) also mutes Live Preview BGM
  const legacyMutedClips = [
    { id: 'c7_old', start: 25.0, end: 26.5, name: '#7 តួប្រុស 1', isDialogue: true, isMuted: true },
  ];
  const legacyDemucsPlan = computeLiveVideoAudioPlan({
    time: 25.8,
    videoClips: legacyMutedClips,
    duckVal: 0.35,
    isSpeaking: true,
    hasSpeakingIntervals: true,
    isDemucsActive: true,
  });
  assert.equal(legacyDemucsPlan.videoMuted, true);
  assert.equal(legacyDemucsPlan.bgMuted, true);

  // Explicit VIDEO 1 track header mute silences both unmuted raw video and Demucs BGM everywhere
  const trackMutedPlan = computeLiveVideoAudioPlan({
    time: 29.0,
    videoClips,
    duckVal: 0.5,
    isSpeaking: false,
    hasSpeakingIntervals: true,
    isDemucsActive: false,
    isVideoTrackMuted: true,
  });
  assert.equal(trackMutedPlan.videoMuted, true);
  assert.equal(trackMutedPlan.videoGain, 0);

  const trackMutedDemucsPlan = computeLiveVideoAudioPlan({
    time: 29.0,
    videoClips,
    duckVal: 0.5,
    isSpeaking: false,
    hasSpeakingIntervals: true,
    isDemucsActive: true,
    isVideoTrackMuted: true,
  });
  assert.equal(trackMutedDemucsPlan.videoMuted, true);
  assert.equal(trackMutedDemucsPlan.bgMuted, true);

  // Leaving Gap at 28.2s unmutes cleanly and flips gateKey so RAF sync reacts immediately
  const planAfter = computeLiveVideoAudioPlan({
    time: 28.2,
    videoClips,
    duckVal: 0.4,
    isSpeaking: true,
    hasSpeakingIntervals: true,
    isDemucsActive: false,
  });
  assert.equal(planAfter.videoMuted, false);
  assert.equal(planAfter.videoGain, 0.4);
  assert.notEqual(
    planAfter.gateKey,
    computeLiveVideoAudioPlan({ time: 27.0, videoClips, duckVal: 0.4, isSpeaking: true, hasSpeakingIntervals: true, isDemucsActive: false }).gateKey
  );
});

test('enforces strict seriesId + episodeId isolation in playback plans and master fallback', () => {
  const seriesAUrl = '/uploads/projects/series_A/episodes/ep_1/audio/ep_1_narration_khmer.mp3';
  const encodedSeriesAUrl = '/uploads/projects/%E4%B8%83%E9%9B%B6/episodes/ep_1/audio/ep_1_narration_khmer.mp3';

  assert.equal(isAudioUrlForEpisodeScope(seriesAUrl, 'series_A', 'ep_1'), true);
  assert.equal(isAudioUrlForEpisodeScope(seriesAUrl, 'series_B', 'ep_1'), false);
  assert.equal(isAudioUrlForEpisodeScope(seriesAUrl, 'series_A', 'ep_2'), false);
  assert.equal(isAudioUrlForEpisodeScope(encodedSeriesAUrl, '七零', 'ep_1'), true);
  assert.equal(isAudioUrlForEpisodeScope(encodedSeriesAUrl, 'other_series', 'ep_1'), false);

  assert.equal(
    shouldPreferMasterNarration({
      fullAudioUrl: seriesAUrl,
      seriesId: 'series_B',
      episodeId: 'ep_1',
    }),
    false
  );
  assert.equal(
    shouldPreferMasterNarration({
      fullAudioUrl: seriesAUrl,
      seriesId: 'series_A',
      episodeId: 'ep_1',
    }),
    true
  );

  const crossSeg = {
    id: 1,
    khmerText: 'សួស្តី',
    audioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_1_voice.mp3',
  };
  assert.equal(resolveSegmentAudioUrl(crossSeg, 'series_B', 'ep_1'), null);

  const staleVoiceUrlSegment = {
    id: 7,
    voiceId: 'km-KH-SreymomNeural',
    audioUrl: '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-PisethNeural_voice_old.mp3',
    audioPath: String.raw`E:\khmer_ai_dubbing_studio\backend\uploads\projects\series_A\episodes\ep_1\audio\ep_ep_1_seg_7_km-KH-SreymomNeural_voice_current.mp3`,
  };
  assert.equal(
    resolveSegmentAudioUrl(staleVoiceUrlSegment, 'series_A', 'ep_1'),
    '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-SreymomNeural_voice_current.mp3'
  );

  const plan = getEpisodeAudioPlaybackPlan({
    fullAudioUrl: seriesAUrl,
    audioGenerated: true,
    segments: [crossSeg],
    seriesId: 'series_B',
    episodeId: 'ep_1',
  });
  assert.equal(plan.mode, 'silent');
  assert.deepEqual(plan.segmentAudioUrls, []);
});

test('recovers a stale active URL from the verified current voice variant and blocks terminal URL retries', () => {
  const staleUrl = '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-PisethNeural_voice_old.mp3';
  const currentUrl = '/uploads/projects/series_A/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-SreymomNeural_voice_current.mp3';
  const segment = {
    id: 7,
    voiceId: 'km-KH-PisethNeural',
    audioUrl: staleUrl,
    audioPath: String.raw`E:\khmer_ai_dubbing_studio\backend\uploads\projects\series_A\episodes\ep_1\audio\ep_ep_1_seg_7_km-KH-PisethNeural_voice_old.mp3`,
    audioFileName: 'ep_ep_1_seg_7_km-KH-SreymomNeural_voice_current.mp3',
    audioFileMissing: true,
    voiceAudioVariants: {
      'km-KH-SreymomNeural': {
        voiceId: 'km-KH-SreymomNeural',
        audioUrl: currentUrl,
        audioFile: 'ep_ep_1_seg_7_km-KH-SreymomNeural_voice_current.mp3',
        provenanceVerified: true,
      },
    },
  };

  assert.equal(resolveSegmentAudioUrl(segment, 'series_A', 'ep_1'), currentUrl);
  const plan = getEpisodeAudioPlaybackPlan({
    segments: [segment],
    audioGenerated: true,
    seriesId: 'series_A',
    episodeId: 'ep_1',
  });
  assert.equal(plan.mode, 'segments');
  assert.deepEqual(plan.segmentAudioUrls.map(({ url }) => url), [currentUrl]);

  const failedUrls = new Set([staleUrl]);
  assert.equal(shouldLoadSegmentAudioUrl(staleUrl, failedUrls), false);
  assert.equal(shouldLoadSegmentAudioUrl(currentUrl, failedUrls), true);
  failedUrls.add(currentUrl);
  assert.equal(shouldLoadSegmentAudioUrl(currentUrl, failedUrls), false);
});

test('inner_thought delivery resolution prefers processed audio over dry rawAudioPath and upgrades legacy reverb key', () => {
  const segWithoutUrl = {
    id: 10,
    deliveryType: 'inner_thought',
    audioPath: '/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_10_km-KH-SreymomNeural_thought_abc.mp3',
    audioFile: 'ep_ep_1_seg_10_km-KH-SreymomNeural_thought_abc.mp3',
    rawAudioPath: '/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_10_km-KH-SreymomNeural_base1x_dry.mp3',
    rawAudioFile: 'ep_ep_1_seg_10_km-KH-SreymomNeural_base1x_dry.mp3',
  };
  assert.equal(
    resolveSegmentAudioUrl(segWithoutUrl, 's1', 'ep_1'),
    '/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_10_km-KH-SreymomNeural_thought_abc.mp3'
  );

  const defaultKey = normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb', null);
  const legacyKey = normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb', {
    inGain: 0.85,
    outGain: 0.75,
    delays: '40|90',
    decays: '0.3|0.15',
  });
  const customKey = normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb', {
    inGain: 0.7,
    outGain: 0.9,
    delays: '90|180',
    decays: '0.5|0.3',
  });
  assert.equal(defaultKey, 'inner_thought_reverb_v2_0.88_0.65_35|75_0.24|0.12');
  assert.equal(legacyKey, defaultKey);
  assert.equal(
    normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb', {
      inGain: 0.78,
      outGain: 0.85,
      delays: '70|150|240',
      decays: '0.42|0.28|0.15',
    }),
    defaultKey
  );
  assert.notEqual(customKey, defaultKey);
  assert.equal(normalizeEffectConfigKey('out_loud', 'none', null), 'clean');
  assert.equal(shouldApplyRealtimeInnerThoughtReverb({
    deliveryType: 'inner_thought',
    audioEffect: 'inner_thought_reverb',
    effectConfigKey: 'inner_thought_reverb_0.78_0.85_70|150|240_0.42|0.28|0.15',
    audioUrl: '/uploads/clip_thought_old.mp3',
  }), true, 'Legacy thought files must get live reverb until their effect version is verified');
  assert.equal(shouldApplyRealtimeInnerThoughtReverb({
    deliveryType: 'inner_thought',
    audioEffect: 'inner_thought_reverb',
    effectConfigKey: defaultKey,
    audioUrl: '/uploads/clip_thought_v2.mp3',
  }), false, 'Current-version thought files must not receive double reverb');
});

function createMockWebAudioContext() {
  const createdNodes = [];
  const makeParam = (initVal = 0) => ({
    value: initVal,
    setValueAtTime(val) { this.value = val; },
    setTargetAtTime(val) { this.value = val; },
    cancelScheduledValues() {},
    setValueCurveAtTime() {},
  });
  const makeNode = (kind, extra = {}) => {
    const node = {
      kind,
      connections: [],
      disconnected: false,
      connect(target) {
        this.connections.push(target);
        return target;
      },
      disconnect() {
        this.disconnected = true;
        this.connections = [];
      },
      ...extra,
    };
    createdNodes.push(node);
    return node;
  };
  const ctx = {
    state: 'running',
    currentTime: 0,
    destination: makeNode('destination'),
    createdNodes,
    createGain() {
      return makeNode('gain', { gain: makeParam(1.0) });
    },
    createBiquadFilter() {
      return makeNode('biquadFilter', { type: 'lowpass', frequency: makeParam(350) });
    },
    createDelay() {
      return makeNode('delay', { delayTime: makeParam(0) });
    },
    createDynamicsCompressor() {
      return makeNode('compressor', {
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        attack: makeParam(0.003),
        release: makeParam(0.25),
      });
    },
    createBufferSource() {
      return makeNode('bufferSource', {
        buffer: null,
        playbackRate: makeParam(1.0),
        startedArgs: null,
        stopped: false,
        start(...args) { this.startedArgs = args; },
        stop() { this.stopped = true; },
      });
    },
    createMediaElementSource(el) {
      return makeNode('mediaElementSource', { el });
    },
    resume() { return Promise.resolve(); },
    close() { this.state = 'closed'; return Promise.resolve(); },
  };
  return ctx;
}

test('0ms dry delivery detection prevents double-reverb on _thought_ files and reuses existing audio', () => {
  assert.equal(isPreBakedThoughtAudioRef('/uploads/ep1/seg_1_thought_abc.mp3?t=123'), true);
  assert.equal(isPreBakedThoughtAudioRef('/uploads/ep1/seg_1_km-KH-PisethNeural.mp3?t=123'), false);

  assert.equal(
    shouldApplyRealtimeInnerThoughtReverb({
      deliveryType: 'inner_thought',
      audioUrl: '/uploads/ep1/seg_1_km-KH-PisethNeural.mp3',
    }),
    true
  );
  assert.equal(
    shouldApplyRealtimeInnerThoughtReverb({
      deliveryType: 'out_loud',
      audioEffect: 'inner_thought_reverb',
      audioUrl: '/uploads/ep1/seg_1_km-KH-PisethNeural.mp3',
    }),
    true
  );
  assert.equal(
    shouldApplyRealtimeInnerThoughtReverb({
      deliveryType: 'out_loud',
      audioEffect: 'none',
      audioUrl: '/uploads/ep1/seg_1_km-KH-PisethNeural.mp3',
    }),
    false
  );
  // Only current-version _thought_ files are trusted as already effected.
  assert.equal(
    shouldApplyRealtimeInnerThoughtReverb({
      deliveryType: 'inner_thought',
      audioEffect: 'inner_thought_reverb',
      effectConfigKey: normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb'),
      audioUrl: '/uploads/ep1/seg_1_km-KH-PisethNeural_thought_abc.mp3?t=99',
    }),
    false
  );

  // Reusable audio detection covers audioUrl, rawAudioPath, voiceAudioVariants
  assert.equal(
    hasValidReusableAudioForDelivery(
      {
        id: 1,
        khmerVoiceId: 'km-KH-PisethNeural',
        audioUrl: '/uploads/ep1/seg_1_km-KH-PisethNeural.mp3',
        ttsStatus: 'ready',
      },
      { activeVoiceId: 'km-KH-PisethNeural', currentKhmerText: 'សួស្តី' }
    ),
    true
  );
  assert.equal(
    hasValidReusableAudioForDelivery(
      {
        id: 2,
        khmerVoiceId: 'km-KH-PisethNeural',
        audioUrl: null,
        rawAudioPath: 'uploads/projects/s1/episodes/ep1/audio/seg_2_km-KH-PisethNeural_base1x.mp3',
      },
      { activeVoiceId: 'km-KH-PisethNeural', currentKhmerText: 'សួស្តី' }
    ),
    true
  );
  assert.equal(
    hasValidReusableAudioForDelivery(
      { id: 3, khmerVoiceId: 'km-KH-PisethNeural', audioUrl: null },
      { activeVoiceId: 'km-KH-PisethNeural', currentKhmerText: 'គ្មានសំឡេង' }
    ),
    false
  );
  assert.equal(
    hasValidReusableAudioForDelivery(
      {
        id: 4,
        khmerVoiceId: 'km-KH-PisethNeural',
        audioUrl: '/uploads/ep1/seg_4.mp3',
        audioOutdated: true,
      },
      { activeVoiceId: 'km-KH-PisethNeural', currentKhmerText: 'កែប្រែថ្មី' }
    ),
    false
  );

  // Toggling from legacy pre-baked _thought_ back to out_loud resolves dry rawAudioPath with 1x speed
  const resolvedDry = resolveDryAudioFieldsForOutLoud(
    {
      id: 5,
      khmerVoiceId: 'km-KH-PisethNeural',
      deliveryType: 'inner_thought',
      audioUrl: '/uploads/ep1/seg_5_km-KH-PisethNeural_thought_111.mp3',
      audioPath: 'uploads/projects/s1/episodes/ep1/audio/seg_5_km-KH-PisethNeural_thought_111.mp3',
      rawAudioPath: 'uploads/projects/s1/episodes/ep1/audio/seg_5_km-KH-PisethNeural_base1x.mp3',
      rawAudioFile: 'seg_5_km-KH-PisethNeural_base1x.mp3',
      rawDurationSec: 2.2,
    },
    {
      activeVoiceId: 'km-KH-PisethNeural',
      currentKhmerText: 'សួស្តី',
      resolveAudioUrl: (ref) => `/${ref}`,
    }
  );
  assert.equal(resolvedDry?.sourceKind, 'raw_audio_1x');
  assert.equal(resolvedDry?.audioFileSpeed, 1);
  assert.equal(isPreBakedThoughtAudioRef(resolvedDry?.audioUrl), false);
});

test('WebAudioScheduler routes dry inner_thought through 220Hz-5400Hz + 35/75ms reverb and hot-swaps 0ms', () => {
  const ctx = createMockWebAudioContext();
  const chain = createInnerThoughtEffectChain(ctx, ctx.destination, null);
  assert.ok(chain, 'createInnerThoughtEffectChain should build real-time filter/delay chain');
  assert.equal(chain.highpass.type, 'highpass');
  assert.equal(chain.highpass.frequency.value, 220);
  assert.equal(chain.lowpass.type, 'lowpass');
  assert.equal(chain.lowpass.frequency.value, 5400);
  assert.equal(chain.dryGain.gain.value, 0.88);
  assert.equal(chain.wetMasterGain.gain.value, 0.65);
  assert.deepEqual(
    chain.delayNodes.map((d) => Math.round(d.delayTime.value * 1000)),
    [35, 75]
  );
  assert.deepEqual(
    chain.tapGains.map((g) => g.gain.value),
    [0.24, 0.12]
  );

  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 8 });
  scheduler.ctx = ctx;
  scheduler.masterGain = ctx.createGain();
  scheduler.masterGain.connect(ctx.destination);
  const dryUrl = '/uploads/ep1/seg_10.mp3';
  const thoughtUrl = '/uploads/ep1/seg_11_thought_abc.mp3';
  const buffer = { duration: 3.0 };
  scheduler.lruCache.set(dryUrl, buffer, 0);
  scheduler.lruCache.set(thoughtUrl, buffer, 0);

  // Schedule dry segment initially as out_loud -> connects direct to masterGain without effectChain
  const okLoud = scheduler.scheduleDecodedSegmentNode({
    ctx,
    audioBuffer: buffer,
    segKey: '10',
    segId: 10,
    segStart: 0,
    playbackEnd: 3.0,
    effectiveSegEnd: 3.0,
    baseOffset: 0,
    timelineNow: 0.5,
    effectiveRate: 1.0,
    segmentRate: 1.0,
    segmentPlaybackRate: 1.0,
    crossfadePlan: { fadeIn: null, fadeOut: null },
    crossfadeSig: 'none',
    targetVol: 1.0,
    playbackSignature: 'sig1',
    rawUrl: dryUrl,
    useRealtimeReverb: false,
    effectSignature: 'clean',
  });
  assert.equal(okLoud, true);
  const item10 = scheduler.scheduledNodes.get('10');
  assert.equal(item10.useRealtimeReverb, false);
  assert.equal(item10.gainNode.connections[0], scheduler.masterGain);

  // 0ms toggle to inner_thought on the SAME dry file while playing -> must NOT evict cache or stop sourceNode
  scheduler.hotSwapSegmentAudio({
    segmentId: 10,
    oldAudioUrl: dryUrl,
    newAudioUrl: dryUrl,
    deliveryOnly: true,
    audioFileUnchanged: true,
    deliveryType: 'inner_thought',
    audioEffect: 'inner_thought_reverb',
  });
  assert.equal(scheduler.lruCache.has(dryUrl), true, 'Decoded buffer must remain cached on 0ms delivery toggle');
  assert.equal(item10.sourceNode.stopped, false, 'Playing clip must not be stopped/restarted on 0ms toggle');
  assert.equal(item10.useRealtimeReverb, true, 'Live GainNode must re-route into Web Audio reverb chain');
  assert.ok(item10.effectChain);
  assert.equal(item10.gainNode.connections[0], item10.effectChain.input);

  // 0ms toggle back to out_loud -> disconnects effectChain and returns directly to masterGain
  scheduler.hotSwapSegmentAudio({
    segmentId: 10,
    oldAudioUrl: dryUrl,
    newAudioUrl: dryUrl,
    deliveryOnly: true,
    audioFileUnchanged: true,
    deliveryType: 'out_loud',
    audioEffect: 'none',
  });
  assert.equal(item10.useRealtimeReverb, false);
  assert.equal(item10.effectChain, null);
  assert.equal(item10.gainNode.connections[0], scheduler.masterGain);

  // Current-version pre-baked thought audio must not receive Web Audio reverb twice.
  const segPreBaked = {
    id: 11,
    deliveryType: 'inner_thought',
    audioEffect: 'inner_thought_reverb',
    effectConfigKey: normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb'),
    audioUrl: thoughtUrl,
  };
  assert.equal(shouldApplyRealtimeInnerThoughtReverb(segPreBaked, thoughtUrl), false);

  // HTMLAudio pool helper routes once without double createMediaElementSource and cleans up
  const mockAudioEl = { volume: 1, muted: false };
  const elMap = new WeakMap();
  assert.equal(syncMediaElementInnerThoughtEffect(mockAudioEl, { ctx, stateMap: elMap, enableReverb: true }), true);
  const firstState = elMap.get(mockAudioEl);
  assert.ok(firstState?.effectChain);
  assert.equal(syncMediaElementInnerThoughtEffect(mockAudioEl, { ctx, stateMap: elMap, enableReverb: false }), true);
  assert.equal(firstState.effectChain, null);
  assert.equal(firstState.connectedDirect, true);
  disconnectMediaElementInnerThoughtEffect(mockAudioEl, elMap);
  assert.equal(elMap.has(mockAudioEl), false);
});

test('timeline bound clamp stops playback and scales waveform 1:1 when MP3 exceeds #6 endSec before a Gap', () => {
  const seg6 = {
    id: 6,
    startSec: 15.8,
    endSec: 17.2,
    audioStartSec: 15.8,
    audioEndSec: 17.2,
    finalAudioDuration: 2.2,
    audioDurationSec: 2.2,
    audioTrimmed: false,
    userTrimmed: false,
    speed: 1.0,
    appliedSpeed: 1.0,
    audioFileSpeed: 1.0,
    audioUrl: '/uploads/projects/s1/episodes/ep1/audio/seg_6.mp3',
  };
  const seg6NoAudioEnd = {
    ...seg6,
    audioEndSec: undefined,
  };

  assert.equal(resolveSegmentTimelineEndBound(seg6, 15.8), 17.2);
  assert.equal(resolveSegmentTimelineEndBound(seg6NoAudioEnd, 15.8), 17.2);

  // Inside block (t=17.0) -> audible and end-limit clamped at 1.4s
  const targetInside = computeSegmentAudioSyncTarget({
    seg: seg6NoAudioEnd,
    now: 17.0,
    audioDuration: 2.2,
    detectedLeadSkipSec: 0,
    lookaheadSec: 0.035,
    playbackRate: 1.0,
  });
  assert.equal(targetInside.effectiveSegEnd, 17.2);
  assert.equal(targetInside.isEndClamped, true);
  assert.equal(targetInside.segAudioEndLimit, 1.4);
  assert.equal(targetInside.inRange, true);

  // Inside trailing Gap (t=17.21..18.0) -> must be out of range (zero leak past visual block)
  const targetInGap = computeSegmentAudioSyncTarget({
    seg: seg6NoAudioEnd,
    now: 17.21,
    audioDuration: 2.2,
    detectedLeadSkipSec: 0,
    lookaheadSec: 0.035,
    playbackRate: 1.0,
  });
  assert.equal(targetInGap.inRange, false);

  // WebAudioScheduler clamps sourceNode.start duration to 1.4s + adds 15ms tail fade-out and stops cleanly by Gap
  const ctx = createMockWebAudioContext();
  ctx.currentTime = 0;
  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 8 });
  scheduler.ctx = ctx;
  scheduler.masterGain = ctx.createGain();
  scheduler.masterGain.connect(ctx.destination);
  scheduler.isSupported = () => true;
  scheduler.lruCache.set(seg6NoAudioEnd.audioUrl, { duration: 2.2 }, 0);

  scheduler.syncAtTimelineTime({
    timelineNow: 15.9,
    playbackRate: 1.0,
    segments: [seg6NoAudioEnd],
    seriesId: 's1',
    episodeId: 'ep1',
    khmerVolume: 1.0,
    isKhmerMuted: false,
    lookaheadSec: 2.2,
  });

  const item6 = scheduler.scheduledNodes.get('6');
  assert.ok(item6, 'Clip #6 should be scheduled at t=15.9');
  assert.equal(item6.segEnd, 17.2, 'WebAudio clip end must stop strictly at visual box right edge 17.2');
  assert.ok(Math.abs(item6.sourceNode.startedArgs[2] - 1.3) <= 0.02, 'BufferSource remaining duration must clamp to 17.2 (1.3s remaining from 15.9), never 2.1s');
  assert.equal(item6.gainNode.connections[0], scheduler.masterGain);

  // Entering the Gap at t=17.22 removes any scheduled node cleanly
  scheduler.syncAtTimelineTime({
    timelineNow: 17.22,
    playbackRate: 1.0,
    segments: [seg6NoAudioEnd],
    seriesId: 's1',
    episodeId: 'ep1',
    khmerVolume: 1.0,
    isKhmerMuted: false,
    lookaheadSec: 2.2,
  });
  assert.equal(scheduler.scheduledNodes.has('6'), false, 'No WebAudio node may stay active inside Gap 17.2..18.0');
  assert.equal(item6.sourceNode.stopped, true);
});

test('EP3 regression: #5 (4.5s MP3) clamps at #6 nextStart 15.8s, not stale endSec 15.7s', () => {
  const seg5 = {
    id: 5,
    startSec: 12.7,
    endSec: 15.7,
    audioStartSec: 12.7,
    audioEndSec: 17.2, // Stale un-clamped audioEndSec from 4.5s TTS output
    finalAudioDuration: 4.5,
    audioDurationSec: 4.5,
    audioTrimmed: false,
    userTrimmed: false,
    speed: 1.0,
    appliedSpeed: 1.0,
    audioFileSpeed: 1.0,
    audioUrl: '/uploads/projects/s1/episodes/ep_3/audio/seg_5.mp3',
  };
  const seg6 = {
    id: 6,
    startSec: 15.8,
    endSec: 17.2,
    audioStartSec: 15.8,
    audioEndSec: 17.2,
    finalAudioDuration: 1.4,
    audioDurationSec: 1.4,
    audioTrimmed: false,
    userTrimmed: false,
    speed: 1.0,
    appliedSpeed: 1.0,
    audioFileSpeed: 1.0,
    audioUrl: '/uploads/projects/s1/episodes/ep_3/audio/seg_6.mp3',
  };
  const segments = [seg5, seg6];
  const nextStarts = buildNextSpokenSegmentStartMap(segments);
  const seg5NextStart = nextStarts.get(seg5) ?? null;
  assert.equal(seg5NextStart, 15.8);
  assert.equal(resolveSegmentTimelineEndBound(seg5, 12.7, seg5NextStart), 15.8);
  assert.equal(resolveSegmentTimelineEndBound({ ...seg5, endSec: 14.0 }, 12.7, seg5NextStart), 15.8);

  // At t=15.85 (inside #6): #5 MUST be out of range (zero overlap) and #6 MUST be active at full volume
  const target5At6 = computeSegmentAudioSyncTarget({
    seg: seg5,
    now: 15.85,
    audioDuration: 4.5,
    detectedLeadSkipSec: 0,
    playbackRate: 1.0,
    nextSpokenSegStart: seg5NextStart,
  });
  const target6At6 = computeSegmentAudioSyncTarget({
    seg: seg6,
    now: 15.85,
    audioDuration: 1.4,
    detectedLeadSkipSec: 0,
    playbackRate: 1.0,
    nextSpokenSegStart: nextStarts.get(seg6) ?? null,
  });
  assert.equal(target5At6.effectiveSegEnd, 15.8);
  assert.equal(target5At6.inRange, false, '#5 must not stay in range inside #6 (15.8-17.2)');
  assert.equal(target6At6.inRange, true, '#6 must be in range at t=15.85');

  // WebAudioScheduler clamps #5 to #6's start at 15.8s and starts #6 cleanly without overlap
  const ctx = createMockWebAudioContext();
  ctx.currentTime = 0;
  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 8 });
  scheduler.ctx = ctx;
  scheduler.masterGain = ctx.createGain();
  scheduler.masterGain.connect(ctx.destination);
  scheduler.isSupported = () => true;
  scheduler.lruCache.set(seg5.audioUrl, { duration: 4.5 }, 0);
  scheduler.lruCache.set(seg6.audioUrl, { duration: 1.4 }, 0);

  scheduler.syncAtTimelineTime({
    timelineNow: 14.0,
    playbackRate: 1.0,
    segments,
    seriesId: 's1',
    episodeId: 'ep_3',
    khmerVolume: 1.0,
    isKhmerMuted: false,
    lookaheadSec: 2.5,
  });

  const item5 = scheduler.scheduledNodes.get('5');
  const item6 = scheduler.scheduledNodes.get('6');
  assert.ok(item5, '#5 should be scheduled at t=14.0');
  assert.ok(item6, '#6 should be lookahead-scheduled at t=15.8');
  assert.equal(item5.segEnd, 15.8, '#5 must clamp to #6 nextStart 15.8s, not the stale endSec');
  assert.ok(Math.abs(item5.sourceNode.startedArgs[2] - 1.8) <= 0.02, '#5 BufferSource remaining duration from 14.0 must stop at 15.8s (1.8s)');
  assert.equal(item6.segStart, 15.8);
  assert.equal(item6.segEnd, 17.2);

  // At t=15.72 (before #5/#6 boundary), #5 remains scheduled; after the boundary it is evicted
  scheduler.syncAtTimelineTime({
    timelineNow: 15.72,
    playbackRate: 1.0,
    segments,
    seriesId: 's1',
    episodeId: 'ep_3',
    khmerVolume: 1.0,
    isKhmerMuted: false,
    lookaheadSec: 2.5,
  });
  assert.equal(scheduler.scheduledNodes.has('5'), true, '#5 may play up to #6 start but not past it');
  assert.equal(scheduler.scheduledNodes.has('6'), true, '#6 must remain scheduled to play audibly at 15.8-17.2s');
  scheduler.syncAtTimelineTime({
    timelineNow: 15.82,
    playbackRate: 1.0,
    segments,
    seriesId: 's1',
    episodeId: 'ep_3',
    khmerVolume: 1.0,
    isKhmerMuted: false,
    lookaheadSec: 2.5,
  });
  assert.equal(scheduler.scheduledNodes.has('5'), false, '#5 must be evicted after nextStart 15.8s');
  assert.equal(item5.sourceNode.stopped, true);

  // Stale master narration from before clamp/boundary rules is never preferred over per-segment playback
  const ep3Master = '/uploads/projects/s1/episodes/ep_3/audio/ep_3_narration_khmer.mp3';
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: ep3Master,
    isAudioOutdated: true,
    segments,
    seriesId: 's1',
    episodeId: 'ep_3',
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: ep3Master,
    masterAudioSignature: null,
    segments,
    seriesId: 's1',
    episodeId: 'ep_3',
  }), false);
  assert.equal(shouldPreferMasterNarration({
    fullAudioUrl: ep3Master,
    masterAudioSignature: 'old_pre_clamp_sig',
    expectedMasterSignature: 'new_clamped_sig',
    segments,
    seriesId: 's1',
    episodeId: 'ep_3',
  }), false);
  assert.equal(getEpisodeAudioPlaybackPlan({
    fullAudioUrl: ep3Master,
    isAudioOutdated: true,
    segments,
    seriesId: 's1',
    episodeId: 'ep_3',
  }).mode, 'segments');
});

test('preview preserves explicit measured Auto-Fit rates near 1x and compensates baked speed', () => {
  const fitted = { autoFitStatus: 'fit', speed: 1.004, appliedSpeed: 1.004, audioFileSpeed: 1 };
  assert.equal(getSegmentRelativePlaybackRateForSegment(fitted), 1.004);
  assert.equal(getSegmentRelativePlaybackRateForSegment({ ...fitted, speed: 1, audioFileSpeed: 1.25 }), 0.8);
});

test('legacy review statuses and blocked-only records cannot play through clip or master fallback', () => {
  const ready = { id: 1, audioUrl: '/uploads/ready.mp3', autoFitStatus: 'fit' };
  const segments = [ready, { id: 2, autoFitStatus: 'too_long' }, { id: 3, autoFitStatus: 'review' },
    { id: 4, slotPlacementBlocked: true }].map(s => ({ audioUrl: '/uploads/held.mp3', ttsStatus: 'ready', ...s }));
  const plan = getEpisodeAudioPlaybackPlan({ segments, fullAudioUrl: '/uploads/old.mp3?slotVerified=1' });
  assert.equal(plan.mode, 'segments');
  assert.deepEqual(plan.segmentAudioUrls.map(entry => entry.segment.id), [1]);
  assert.deepEqual(plan.reviewCueIds, [2, 3, 4]);
  for (const held of segments.slice(1)) assert.equal(resolveSegmentAudioUrl(held), null);
});

test('single review/blocked cue (EP4 #16 regression) does not silence ready segment clips and still blocks master fallback', () => {
  const segments = [
    {
      id: 1,
      startSec: 1.6,
      endSec: 2.94,
      audioStartSec: 1.6,
      audioEndSec: 2.886,
      audioDurationSec: 1.286,
      finalAudioDuration: 1.286,
      ttsStatus: 'ready',
      autoFitStatus: 'fit',
      audioOutdated: false,
      audioUrl: '/uploads/projects/SS2/episodes/ep_4/audio/seg_1.mp3',
    },
    {
      id: 2,
      startSec: 4.53,
      endSec: 6.05,
      audioStartSec: 4.53,
      audioEndSec: 5.634,
      audioDurationSec: 1.104,
      finalAudioDuration: 1.104,
      ttsStatus: 'ready',
      autoFitStatus: 'fit',
      audioOutdated: false,
      audioUrl: '/uploads/projects/SS2/episodes/ep_4/audio/seg_2.mp3',
    },
    {
      id: 16,
      startSec: 35.0,
      endSec: 35.8,
      khmerText: 'អញយាយអើយ!',
      ttsStatus: 'error',
      autoFitStatus: 'review',
      audioOutdated: true,
      slotPlacementBlocked: true,
      audioUrl: null,
    },
  ];
  const plan = getEpisodeAudioPlaybackPlan({
    seriesId: 'SS2',
    episodeId: 'ep_4',
    segments,
    fullAudioUrl: '/uploads/projects/SS2/episodes/ep_4/audio/ep_4_narration_khmer.mp3?slotVerified=1',
    audioGenerated: true,
    audioOutdated: false,
  });
  assert.equal(plan.mode, 'segments');
  assert.deepEqual(plan.reviewCueIds, [16]);
  assert.deepEqual(
    plan.segmentAudioUrls.map((entry) => entry.segment.id),
    [1, 2],
    'ready clips play cleanly while blocked/review #16 stays excluded'
  );
  assert.equal(
    shouldPreferMasterNarration({
      seriesId: 'SS2',
      episodeId: 'ep_4',
      segments,
      fullAudioUrl: '/uploads/projects/SS2/episodes/ep_4/audio/ep_4_narration_khmer.mp3?slotVerified=1',
      audioGenerated: true,
      audioOutdated: false,
    }),
    false,
    'review cues must still prevent falling back to unverified master narration'
  );
});

test('timeline audio lifecycle keeps shared AudioContext open across remounts and resumes it on Play click', async () => {
  const fs = await import('node:fs');
  const syncSrc = fs.readFileSync(new URL('../components/player/usePlayerAudioSync.js', import.meta.url), 'utf8');
  const schedSrc = fs.readFileSync(new URL('./webAudioScheduler.js', import.meta.url), 'utf8');
  const previewSrc = fs.readFileSync(new URL('../components/player/VideoPlayerPreview.jsx', import.meta.url), 'utf8');
  const headersSrc = fs.readFileSync(new URL('../components/timeline/TimelineTrackHeaders.jsx', import.meta.url), 'utf8');

  assert.equal(syncSrc.includes('closeSharedAudioContext'), false, 'usePlayerAudioSync unmount must not close sharedAudioContext');
  assert.ok(syncSrc.includes('sharedMediaElementSources'), 'caches MediaElementAudioSourceNode per element to avoid InvalidStateError');
  assert.ok(/const unlockAudioContext = useCallback\(\(\) => \{[\s\S]*?getSharedAudioContext\(\)/.test(syncSrc), 'unlockAudioContext must obtain and resume shared AudioContext on Play click');
  assert.equal(/if \(context && context === sharedAudioContext\)/.test(schedSrc), false, 'WebAudioScheduler.destroy must not close sharedAudioContext');
  assert.ok(previewSrc.includes('!isSegmentSkipTts(s)'), 'outdatedSegmentCount must ignore skipped non-speech cues');
  assert.ok(headersSrc.includes('bgVolume: nextBgVol') && headersSrc.includes('duckingVolume: nextBgVol'), 'Clean BGM mute toggle must sync both bgVolume and duckingVolume');
});
