'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function importFrontend(relPath) {
  return import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

test('1. buildInstantHitSegment sets ttsStatus=ready, preserves audioSignature, and keeps inner_thought delivery', async () => {
  const { buildInstantHitSegment, buildAssignedVoiceFields } = await importFrontend(
    'frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js'
  );
  const { isSegmentAudioOutdated } = await importFrontend(
    'frontend/src/utils/audioSyncUtils.js'
  );

  const sreymomUrl = '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-SreymomNeural_voice_1111aaaa.mp3';
  const pisethUrl = '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3';

  const outdatedThoughtSeg = {
    id: 6,
    startSec: 16.059,
    endSec: 16.975,
    audioStartSec: 16.059,
    audioEndSec: 16.975,
    khmerText: 'សំឡេងអីហ្នឹង?',
    voiceId: 'km-KH-SreymomNeural',
    audioUrl: sreymomUrl,
    audioFile: 'ep_ep_1_seg_6_km-KH-SreymomNeural_voice_1111aaaa.mp3',
    ttsStatus: 'outdated',
    audioOutdated: true,
    voiceMismatch: true,
    deliveryType: 'inner_thought',
    audioEffect: 'inner_thought_reverb',
    effectConfigKey: 'inner_thought_reverb_v2_0.88_0.65_35|75_0.24|0.12',
  };

  const cachedPisethVariant = {
    voiceId: 'km-KH-PisethNeural',
    actualVoiceId: 'km-KH-PisethNeural',
    audioUrl: pisethUrl,
    audioFile: 'ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3',
    audioDurationSec: 0.916,
    audioSignature: 'sig_piseth_dd4bcc6c',
    deliveryType: 'out_loud',
    audioEffect: 'none',
    text: 'សំឡេងអីហ្នឹង?',
    provenanceVerified: true,
  };

  const { assignedFields } = buildAssignedVoiceFields(
    outdatedThoughtSeg,
    'km-KH-PisethNeural',
    1.0,
    sreymomUrl,
    outdatedThoughtSeg.audioFile,
    null
  );

  const instantSeg = buildInstantHitSegment(
    outdatedThoughtSeg,
    assignedFields,
    cachedPisethVariant,
    { 'km-KH-PisethNeural': cachedPisethVariant },
    'km-KH-PisethNeural'
  );

  assert.equal(instantSeg.ttsStatus, 'ready', 'Instant hit must clear stale ttsStatus=outdated');
  assert.equal(instantSeg.audioOutdated, false);
  assert.equal(instantSeg.voiceMismatch, false);
  assert.equal(isSegmentAudioOutdated(instantSeg), false, 'Scheduler must not mute instant-switched clip');
  assert.equal(instantSeg.audioSignature, 'sig_piseth_dd4bcc6c', 'Instant hit must preserve cached audioSignature');
  assert.equal(instantSeg.deliveryType, 'inner_thought', 'Switching voice must preserve inner_thought delivery');
  assert.equal(instantSeg.audioEffect, 'inner_thought_reverb', 'Switching voice must preserve reverb effect');
});

test('2. checkLocalVoiceVariantHit reuses verified dry _voice_ variant at 0ms for inner_thought without reusing _thought_ for out_loud', async () => {
  const { checkLocalVoiceVariantHit } = await importFrontend(
    'frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js'
  );
  const { isVerifiedVoiceVariantHit } = await importFrontend(
    'frontend/src/utils/voiceCacheUtils.js'
  );

  const dryPisethVariant = {
    voiceId: 'km-KH-PisethNeural',
    actualVoiceId: 'km-KH-PisethNeural',
    audioUrl: '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3',
    audioFile: 'ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3',
    text: 'សំឡេងអីហ្នឹង?',
    speed: 'normal',
    pitch: '+0Hz',
    deliveryType: 'out_loud',
    audioEffect: 'none',
    effectConfigKey: 'clean',
    provenanceVerified: true,
  };

  // Interactive clip voice switch on inner_thought clip hits dry _voice_ variant in 0ms
  assert.equal(
    checkLocalVoiceVariantHit(
      dryPisethVariant,
      'km-KH-PisethNeural',
      {
        currentKhmerText: 'សំឡេងអីហ្នឹង?',
        activeSpeed: 'normal',
        currentDelivery: 'inner_thought',
        currentEffect: 'inner_thought_reverb',
        shouldAutoFit: false,
      },
      { id: 6, pitch: '+0Hz' }
    ),
    true,
    'Dry _voice_ variant must hit at 0ms when clip is in inner_thought mode (real-time WebAudio reverb)'
  );

  // Reverse direction: dry _voice_ variant saved while clip was in inner_thought mode hits out_loud at 0ms
  const dryVariantSavedUnderThought = {
    ...dryPisethVariant,
    deliveryType: 'inner_thought',
    audioEffect: 'inner_thought_reverb',
    effectConfigKey: 'inner_thought_reverb_v2_0.88_0.65_35|75_0.24|0.12',
  };
  assert.equal(
    checkLocalVoiceVariantHit(
      dryVariantSavedUnderThought,
      'km-KH-PisethNeural',
      {
        currentKhmerText: 'សំឡេងអីហ្នឹង?',
        activeSpeed: 'normal',
        currentDelivery: 'out_loud',
        currentEffect: 'none',
        shouldAutoFit: false,
      },
      { id: 6, pitch: '+0Hz' }
    ),
    true,
    'Dry _voice_ file stored under inner_thought metadata must still hit out_loud at 0ms'
  );

  // Safety guard: pre-baked _thought_ file must NEVER be reused for out_loud
  const preBakedThoughtVariant = {
    ...dryVariantSavedUnderThought,
    audioUrl: '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-PisethNeural_thought_9999aaaa.mp3',
    audioFile: 'ep_ep_1_seg_6_km-KH-PisethNeural_thought_9999aaaa.mp3',
  };
  assert.equal(
    checkLocalVoiceVariantHit(
      preBakedThoughtVariant,
      'km-KH-PisethNeural',
      {
        currentKhmerText: 'សំឡេងអីហ្នឹង?',
        activeSpeed: 'normal',
        currentDelivery: 'out_loud',
        currentEffect: 'none',
        shouldAutoFit: false,
      },
      { id: 6, pitch: '+0Hz' }
    ),
    false,
    'Pre-baked _thought_ file must never be reused for out_loud'
  );

  // Default strict mode remains unchanged when allowDryVoiceForRealtimeInnerThought is omitted
  assert.equal(
    isVerifiedVoiceVariantHit(dryPisethVariant, {
      targetVoiceId: 'km-KH-PisethNeural',
      currentText: 'សំឡេងអីហ្នឹង?',
      speed: 'normal',
      deliveryType: 'inner_thought',
      audioEffect: 'inner_thought_reverb',
    }),
    false
  );
});

test('3. WebAudioScheduler hotSwapSegmentAudio aliases immutable variants at 0ms, preserves warm cache on keepIfAlreadyLoaded, and preloads uncached fallback clips', async () => {
  const { WebAudioScheduler } = await importFrontend('frontend/src/utils/webAudioScheduler.js');
  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 16 });

  const sreymomUrl = '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-SreymomNeural_voice_1111aaaa.mp3?t=100';
  const pisethOldUrl = '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3?t=50';
  const pisethNewUrl = '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3?t=200';

  const pisethBuffer = { duration: 0.916, numberOfChannels: 1, sampleRate: 24000 };
  const sreymomBuffer = { duration: 0.95, numberOfChannels: 1, sampleRate: 24000 };
  scheduler.lruCache.set(sreymomUrl, sreymomBuffer, 0.02);
  scheduler.lruCache.set(pisethOldUrl, pisethBuffer, 0.01);

  // Instant voice switch Sreymom -> Piseth (?t=200) must alias already-decoded immutable Piseth buffer in 0ms
  // and keep Sreymom warm so switching back is also 0ms.
  scheduler.hotSwapSegmentAudio({
    segmentId: 6,
    oldAudioUrl: sreymomUrl,
    newAudioUrl: pisethNewUrl,
    instantCacheHit: true,
  });

  assert.equal(scheduler.lruCache.has(pisethNewUrl), true, 'New cache-busted immutable URL must be aliased immediately in 0ms');
  assert.equal(scheduler.lruCache.get(pisethNewUrl).buffer, pisethBuffer);
  assert.equal(scheduler.lruCache.has(sreymomUrl), true, 'Previous voice variant must stay warm in LRU cache on cross-variant instant switch');

  // Follow-up scriptData source-change watcher with keepIfAlreadyLoaded must NOT evict pisethNewUrl
  scheduler.hotSwapSegmentAudio({
    segmentId: '6',
    oldAudioUrl: sreymomUrl,
    newAudioUrl: pisethNewUrl,
    keepIfAlreadyLoaded: true,
  });
  assert.equal(scheduler.lruCache.has(pisethNewUrl), true, 'keepIfAlreadyLoaded must preserve already-decoded newAudioUrl');

  // Origin-agnostic eviction: evicting relative path must evict full http://127.0.0.1:5000 URL too
  const fullOriginUrl = 'http://127.0.0.1:5000/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_9_km-KH-PisethNeural_voice_12345678.mp3?t=1';
  scheduler.lruCache.set(fullOriginUrl, pisethBuffer, 0);
  scheduler.lruCache.evictByUrl('/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_9_km-KH-PisethNeural_voice_12345678.mp3?t=1');
  assert.equal(scheduler.lruCache.has(fullOriginUrl), false, 'evictByUrl must match regardless of origin prefix');

  // Uncached fallback clip in syncAtTimelineTime must still trigger priority loadAndDecode
  const decodedCalls = [];
  const fakeCtx = {
    state: 'running',
    currentTime: 10,
    destination: {},
    createGain: () => ({ gain: { value: 1, setValueAtTime() {}, setTargetAtTime() {} }, connect() {}, disconnect() {} }),
  };
  scheduler.ctx = fakeCtx;
  scheduler.masterGain = fakeCtx.createGain();
  scheduler.lruCache.loadAndDecode = (url, _ctx, opts) => {
    decodedCalls.push({ url, priority: Boolean(opts?.priority) });
    const pending = Promise.resolve(null);
    scheduler.lruCache.inflight.set(url, pending);
    return pending;
  };

  scheduler.syncAtTimelineTime({
    timelineNow: 16.2,
    playbackRate: 1.0,
    segments: [{
      id: 7,
      audioStartSec: 16.0,
      audioEndSec: 17.1,
      audioDurationSec: 1.1,
      voiceId: 'km-KH-PisethNeural',
      audioUrl: '/uploads/projects/FanChaXiaoHua/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-PisethNeural_voice_1d28935a.mp3?t=999',
      ttsStatus: 'ready',
    }],
    seriesId: 'FanChaXiaoHua',
    episodeId: 'ep_1',
    htmlAudioOnlyKeys: ['7'],
    preloadFallbackKeys: ['7'],
    khmerVolume: 1.0,
    isKhmerMuted: false,
  });

  assert.equal(decodedCalls.length, 1, 'Uncached fallback clip must trigger one priority WebAudio decode (deduped against preloadUpcoming)');
  assert.equal(decodedCalls[0].priority, true);
});

test('4. waveformCache hits persisted peaks across origin/query/signature changes and decodes switched clip during playback', async (t) => {
  const {
    decodedPeaks,
    getCachedWaveformPeaks,
    ensureSingleSegmentWaveformPeaks,
    loadEpisodeWaveformPeaks,
  } = await importFrontend('frontend/src/utils/waveformCache.js');

  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let fetchAttempts = 0;
  globalThis.window = {
    __timelineIsPlaying: true,
    OfflineAudioContext: class {
      async decodeAudioData() {
        return {
          numberOfChannels: 1,
          length: 4,
          getChannelData: () => new Float32Array([0.2, 0.6, 0.4, 0.8]),
        };
      }
    },
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });

  const persistedKey = JSON.stringify([
    'wf_origin_test',
    'ep_1',
    'http://localhost:5000/uploads/projects/wf_origin_test/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3?t=111',
    'old_sig_abc',
  ]);
  const freshSegUrl = '/uploads/projects/wf_origin_test/episodes/ep_1/audio/ep_ep_1_seg_6_km-KH-PisethNeural_voice_dd4bcc6c.mp3?t=999';
  const uncachedSegUrl = '/uploads/projects/wf_origin_test/episodes/ep_1/audio/ep_ep_1_seg_7_km-KH-PisethNeural_voice_1d28935a.mp3?t=555';

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/waveform-peaks') && opts.method !== 'POST') {
      return { ok: true, json: async () => ({ peaks: { [persistedKey]: [10, 45, 32, 18] } }) };
    }
    if (opts.method === 'POST') return { ok: true };
    fetchAttempts += 1;
    if (fetchAttempts === 1) {
      throw new TypeError('Failed to fetch');
    }
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  };

  await loadEpisodeWaveformPeaks('wf_origin_test', 'ep_1');
  const instantHitPeaks = getCachedWaveformPeaks('wf_origin_test', 'ep_1', {
    id: 6,
    voiceId: 'km-KH-PisethNeural',
    audioUrl: freshSegUrl,
    audioSignature: null,
  });
  assert.deepEqual(
    instantHitPeaks,
    [10, 45, 32, 18],
    'Content-hashed segment must hit persisted waveform peaks even when origin, ?t=, and audioSignature differ'
  );

  // Even while __timelineIsPlaying is true, a single switched clip must decode immediately (with 1 transient retry)
  let readyCount = 0;
  const decoded = await ensureSingleSegmentWaveformPeaks({
    seriesId: 'wf_origin_test',
    episodeId: 'ep_1',
    segment: {
      id: 7,
      voiceId: 'km-KH-PisethNeural',
      audioUrl: uncachedSegUrl,
    },
    onReady: () => { readyCount += 1; },
  });
  assert.deepEqual(decoded, [20, 60, 40, 80]);
  assert.equal(readyCount, 1);
  assert.equal(fetchAttempts, 2, 'Should recover cleanly via single transient retry');
  assert.ok(decodedPeaks.size > 0);
});

test('5. Static URL-consistency guards across mediaUrls, hot-swap dispatchers, and preloaders', () => {
  const mediaUrlsSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/utils/mediaUrls.js'), 'utf8');
  const voiceSwitchSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js'), 'utf8');
  const deliverySrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/hooks/audio-dubbing/useDeliveryToggle.js'), 'utf8');
  const regenSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js'), 'utf8');
  const helpersSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js'), 'utf8');
  const playerSyncSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/player/usePlayerAudioSync.js'), 'utf8');
  const schedulerSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/utils/webAudioScheduler.js'), 'utf8');
  const canvasSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8');

  assert.ok(mediaUrlsSrc.includes("DEFAULT_DEV_BACKEND_URL = 'http://127.0.0.1:5000'"), 'mediaUrls must default to IPv4 127.0.0.1:5000');
  assert.ok(voiceSwitchSrc.includes('newAudioUrl: resolveMediaUrl(seg.audioUrl)'), 'Voice switch hot-swap must resolve media URL');
  assert.ok(deliverySrc.includes('newAudioUrl: resolveMediaUrl(committedSeg.audioUrl)'), 'Delivery toggle hot-swap must resolve media URL');
  assert.ok(regenSrc.includes('newAudioUrl: resolveMediaUrl(merged.audioUrl)'), 'Single-segment regen hot-swap must resolve media URL');
  assert.ok(helpersSrc.includes('fetch(resolveMediaUrl(cachedVariant.audioUrl)'), 'Cached variant HEAD probe must resolve media URL');
  assert.ok(playerSyncSrc.includes('preloadFallbackKeys: uncachedFallbackKeys'), 'WebAudio fallback must pass preloadFallbackKeys');
  assert.ok(schedulerSrc.includes('const resolved = resolveMediaUrl(raw);'), 'preloadSegmentVariants must resolve media URLs');
  assert.ok(canvasSrc.includes('getCachedWaveformPeaks(seriesId, episodeId, seg)'), 'TimelineTracksCanvas must use getCachedWaveformPeaks');
  assert.ok(canvasSrc.includes('ensureSingleSegmentWaveformPeaks('), 'TimelineTracksCanvas must decode switched clips on segment-audio-updated');
  assert.ok(canvasSrc.includes('url: resolveMediaUrl(activeBgmAudioUrl)'), 'BGM peaks probe must resolve media URL directly to backend');
  assert.ok(voiceSwitchSrc.includes('voiceMismatch: Boolean(seg.voiceMismatch)'), 'Voice-switch persist patch must clear stale voiceMismatch');
});
