import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computeSegmentAudioSyncTarget,
  buildNextSpokenSegmentStartMap,
  resolveSegmentAudioUrl,
  isStaleParentAudioFileMetadata,
} from './audioSyncUtils.js';
import {
  WebAudioScheduler,
  syncMediaElementInnerThoughtEffect,
} from './webAudioScheduler.js';
import {
  buildInstantHitSegment,
  buildCommittedVoiceSeg,
} from '../hooks/audio-dubbing/singleClipVoiceHelpers.js';
import {
  buildSingleRegenMergedSegment,
  mergeBatchResultIntoSegment,
} from '../hooks/audio-dubbing/ttsBatchHelpers.js';
import {
  buildSpeakerCommittedSeg,
} from '../hooks/audio-dubbing/speakerVoiceHelpers.js';

function createMockWebAudioContext(state = 'running') {
  const createdNodes = [];
  const ctx = {
    state,
    currentTime: 0,
    destination: { nodeType: 'destination' },
    resume: async () => { ctx.state = 'running'; },
    createGain() {
      const gain = {
        value: 1,
        setValueAtTime(v) { this.value = v; },
        setTargetAtTime(v) { this.value = v; },
        linearRampToValueAtTime(v) { this.value = v; },
        cancelScheduledValues() {},
      };
      const node = {
        nodeType: 'gain',
        gain,
        connections: [],
        connect(dest) { this.connections.push(dest); return dest; },
        disconnect() { this.connections = []; },
      };
      createdNodes.push(node);
      return node;
    },
    createDynamicsCompressor() {
      const node = {
        nodeType: 'compressor',
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 1 },
        attack: { value: 0 },
        release: { value: 0 },
        connections: [],
        connect(dest) { this.connections.push(dest); return dest; },
        disconnect() { this.connections = []; },
      };
      createdNodes.push(node);
      return node;
    },
    createMediaElementSource(el) {
      const node = {
        nodeType: 'mediaElementSource',
        el,
        connections: [],
        connect(dest) { this.connections.push(dest); return dest; },
        disconnect() { this.connections = []; },
      };
      createdNodes.push(node);
      return node;
    },
    createBufferSource() {
      const node = {
        nodeType: 'bufferSource',
        buffer: null,
        playbackRate: { value: 1, setValueAtTime(v) { this.value = v; } },
        startedArgs: null,
        stopped: false,
        onended: null,
        connect() {},
        disconnect() {},
        start(...args) { this.startedArgs = args; },
        stop() { this.stopped = true; },
      };
      createdNodes.push(node);
      return node;
    },
    _createdNodes: createdNodes,
  };
  return ctx;
}

test('voice-switch, single-regen, speaker-regen, and batch TTS reset stale split audioOffset & update audioFileDurationSec', () => {
  // Real ep_2 #12 shape before voice switch / regen: split right-half with stale offset 1.11s and parent file dur 3.007s
  const splitRightHalf = {
    id: 'seg_1797727499185_b_yhg6',
    khmer: 'សួស្តី',
    audioStartSec: 28.78,
    audioEndSec: 30.62,
    audioDurationSec: 1.84,
    audioFileDurationSec: 3.007,
    originalAudioDuration: 3.007,
    rawAudioDur: 3.007,
    audioOffset: 1.11,
    audioTrimmed: true,
    userTrimmed: true,
    audioTrimStartSec: 1.11,
    audioTrimEndSec: 2.95,
    renderedEnd: 30.62,
    voiceId: 'km-KH-SreymomNeural',
  };

  // 1) buildCommittedVoiceSeg (single-clip voice switch)
  const committed = buildCommittedVoiceSeg({
    targetSeg: splitRightHalf,
    regenerated: {
      audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3',
      audioFile: 'ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3',
      audioPath: 'uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3',
      actualVoiceId: 'km-KH-PisethNeural',
      audioDurationSec: 1.36,
      finalAudioDuration: 1.36,
      ttsStatus: 'ready',
    },
    assignedFields: { voiceId: 'km-KH-PisethNeural', voice: 'km-KH-PisethNeural' },
    existingVariants: {},
    newVoiceId: 'km-KH-PisethNeural',
    activeSpeed: 'normal',
    currentDelivery: 'normal',
    currentEffect: 'none',
    currentKhmerText: 'សួស្តី',
  });
  assert.equal(committed.audioOffset, 0);
  assert.equal(committed.audioFileDurationSec, 1.36);
  assert.equal(committed.originalAudioDuration, 1.36);
  assert.equal(committed.rawAudioDur, 1.36);
  assert.equal(committed.audioTrimmed, false);
  assert.equal(committed.userTrimmed, false);
  assert.equal(committed.audioTrimStartSec, undefined);
  assert.equal(committed.audioTrimEndSec, undefined);
  assert.equal(committed.audioStartSec, 28.78);
  assert.equal(committed.audioEndSec, 30.14);

  // 2) buildInstantHitSegment (cached voice switch)
  const instant = buildInstantHitSegment(
    splitRightHalf,
    { voiceId: 'km-KH-PisethNeural', voice: 'km-KH-PisethNeural' },
    {
      audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3',
      audioFile: 'ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3',
      audioDurationSec: 1.36,
    },
    {},
    'km-KH-PisethNeural'
  );
  assert.equal(instant.audioOffset, 0);
  assert.equal(instant.audioFileDurationSec, 1.36);
  assert.equal(instant.audioTrimmed, false);
  assert.equal(instant.userTrimmed, false);
  assert.equal(instant.audioTrimStartSec, undefined);
  assert.equal(instant.audioTrimEndSec, undefined);
  assert.equal(instant.audioStartSec, 28.78);
  assert.equal(instant.audioEndSec, 30.14);

  // 3) buildSingleRegenMergedSegment (single-segment regen)
  const regened = buildSingleRegenMergedSegment({
    baseSeg: splitRightHalf,
    targetSeg: splitRightHalf,
    currentItem: splitRightHalf,
    updatedSeg: {
      audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_new.mp3',
      audioFile: 'ep_ep_2_seg_12_km-KH-PisethNeural_voice_new.mp3',
      audioDurationSec: 1.36,
      actualVoiceId: 'km-KH-PisethNeural',
    },
    targetVoiceId: 'km-KH-PisethNeural',
    activeSpeed: 'normal',
    overrideSpeed: null,
    textToUse: 'សួស្តី',
  });
  assert.equal(regened.audioOffset, 0);
  assert.equal(regened.audioFileDurationSec, 1.36);
  assert.equal(regened.audioTrimmed, false);
  assert.equal(regened.userTrimmed, false);
  assert.equal(regened.audioTrimStartSec, undefined);
  assert.equal(regened.audioTrimEndSec, undefined);
  assert.equal(regened.audioStartSec, 28.78);
  assert.equal(regened.audioEndSec, 30.14);

  // 4) buildSpeakerCommittedSeg (cast/speaker voice switch)
  const speakerCommitted = buildSpeakerCommittedSeg(
    splitRightHalf,
    {
      audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_cast.mp3',
      audioFile: 'ep_ep_2_seg_12_km-KH-PisethNeural_voice_cast.mp3',
      audioDurationSec: 1.36,
      actualVoiceId: 'km-KH-PisethNeural',
      ttsStatus: 'ready',
    },
    {
      newVoiceId: 'km-KH-PisethNeural',
      returnedSpeakerVoice: 'km-KH-PisethNeural',
      activeSpeed: 'normal',
      appearance: { voiceLabel: 'Piseth', avatar: '👨', badgeColor: '#3b82f6' },
    }
  );
  assert.equal(speakerCommitted.audioOffset, 0);
  assert.equal(speakerCommitted.audioFileDurationSec, 1.36);
  assert.equal(speakerCommitted.audioTrimmed, false);
  assert.equal(speakerCommitted.userTrimmed, false);
  assert.equal(speakerCommitted.audioStartSec, 28.78);
  assert.equal(speakerCommitted.audioEndSec, 30.14);

  // 5) mergeBatchResultIntoSegment (batch TTS)
  const batchMerged = mergeBatchResultIntoSegment(
    splitRightHalf,
    {
      audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_batch.mp3',
      audioFile: 'ep_ep_2_seg_12_km-KH-PisethNeural_voice_batch.mp3',
      audioDurationSec: 1.36,
      actualVoiceId: 'km-KH-PisethNeural',
      ttsStatus: 'ready',
    },
    'km-KH-PisethNeural'
  );
  assert.equal(batchMerged.audioOffset, 0);
  assert.equal(batchMerged.audioFileDurationSec, 1.36);
  assert.equal(batchMerged.audioTrimmed, false);
  assert.equal(batchMerged.userTrimmed, false);
});

test('self-heals stale audioOffset when audioFileDurationSec > realLoadedAudioDur + 0.25 (ep_2 #12) without breaking valid splits', () => {
  // Corrupted ep_2 #12 on disk: stale audioOffset 1.11 & audioFileDurationSec 3.007, actual MP3 is 1.36s
  const corruptedSeg12 = {
    id: 'seg_1797727499185_b_yhg6',
    audioStartSec: 28.78,
    audioEndSec: 30.62,
    audioDurationSec: 1.84,
    audioFileDurationSec: 3.007,
    audioOffset: 1.11,
    audioTrimmed: true,
    userTrimmed: true,
    audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3',
  };

  assert.equal(isStaleParentAudioFileMetadata(corruptedSeg12, 1.36), true);
  const healed = computeSegmentAudioSyncTarget({
    seg: corruptedSeg12,
    now: 28.78,
    audioDuration: 1.36,
    lookaheadSec: 0.05,
  });
  assert.equal(healed.segAudioOffset, 0, 'stale offset must self-heal to 0');
  assert.equal(healed.baseStartOffset, 0, 'baseStartOffset must be 0');
  assert.equal(healed.expectedOffset, 0, 'must start playing from 0.0s');
  assert.equal(healed.trueAudioDuration, 1.36);
  assert.equal(healed.effectiveSegEnd, 30.14, 'must play full 1.36s from 28.78 to 30.14');
  assert.equal(healed.inRange, true);

  // Valid un-regenerated split: audioFileDurationSec (3.007) matches realLoadedAudioDur (3.007)
  assert.equal(isStaleParentAudioFileMetadata(corruptedSeg12, 3.007), false);
  const validSplit = computeSegmentAudioSyncTarget({
    seg: corruptedSeg12,
    now: 28.78,
    audioDuration: 3.007,
    lookaheadSec: 0.05,
  });
  assert.equal(validSplit.segAudioOffset, 1.11, 'valid split must keep audioOffset=1.11');
  assert.equal(validSplit.baseStartOffset, 1.11);
  assert.equal(validSplit.expectedOffset, 1.11);
  assert.equal(validSplit.isTrimmed, true);

  // WebAudioScheduler also self-heals corrupted #12 buffer (1.36s) to offset 0 while preserving valid split (3.007s)
  const ctx = createMockWebAudioContext('running');
  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 8 });
  scheduler.ctx = ctx;
  scheduler.masterGain = ctx.createGain();
  scheduler.masterGain.connect(ctx.destination);
  scheduler.isSupported = () => true;
  scheduler.lruCache.set(corruptedSeg12.audioUrl, { duration: 1.36 }, 0);

  scheduler.syncAtTimelineTime({
    timelineNow: 28.78,
    playbackRate: 1.0,
    segments: [corruptedSeg12],
    seriesId: 'RiBenGaoXiao',
    episodeId: 'ep_2',
    khmerVolume: 1.5,
    isKhmerMuted: false,
    lookaheadSec: 2.0,
  });
  const scheduledHealed = scheduler.scheduledNodes.get('seg_1797727499185_b_yhg6');
  assert.ok(scheduledHealed, '#12 must be scheduled');
  assert.equal(scheduledHealed.sourceNode.startedArgs[1], 0, 'WebAudioScheduler must start healed #12 at offset 0');
  assert.ok(Math.abs(scheduledHealed.sourceNode.startedArgs[2] - 1.36) <= 0.02, 'WebAudioScheduler must play full 1.36s');
});

test('resolveSegmentAudioUrl does not reject valid audioUrl due to stale sibling rawAudioPath/audioPath', () => {
  const seg = {
    id: 12,
    voiceId: 'km-KH-PisethNeural',
    audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3',
    rawAudioPath: 'E:\\khmer_ai_dubbing_studio\\backend\\uploads\\projects\\OtherSeries\\episodes\\ep_1\\audio\\stale_raw.mp3',
    audioPath: 'E:\\khmer_ai_dubbing_studio\\backend\\uploads\\projects\\OtherSeries\\episodes\\ep_1\\audio\\stale_path.mp3',
  };
  assert.equal(
    resolveSegmentAudioUrl(seg, 'RiBenGaoXiao', 'ep_2'),
    '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3'
  );

  // Chosen URL belonging to another episode is still rejected
  const crossEpisodeSeg = {
    id: 12,
    audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_1/audio/ep_ep_1_seg_12_km-KH-PisethNeural.mp3',
  };
  assert.equal(resolveSegmentAudioUrl(crossEpisodeSeg, 'RiBenGaoXiao', 'ep_2'), null);
});

test('overlapping #10 -> #11 -> #12 schedule in timeline order without skip/repeat/doubling', () => {
  const seg10 = {
    id: 'seg_10',
    audioStartSec: 25.5,
    audioEndSec: 27.3,
    audioDurationSec: 1.8,
    audioFileDurationSec: 1.8,
    audioOffset: 0,
    audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_10_km-KH-PisethNeural.mp3',
  };
  // #11 is 1.668s long starting at 27.519 (would end at 29.187, overlapping #12 at 28.78)
  const seg11 = {
    id: 'seg_11',
    audioStartSec: 27.519,
    audioEndSec: 29.187,
    audioDurationSec: 1.668,
    audioFileDurationSec: 1.668,
    audioOffset: 0,
    audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_11_km-KH-SreymomNeural.mp3',
  };
  // #12 starts at 28.78 (1.36s long)
  const seg12 = {
    id: 'seg_12',
    audioStartSec: 28.78,
    audioEndSec: 30.14,
    audioDurationSec: 1.36,
    audioFileDurationSec: 1.36,
    audioOffset: 0,
    audioUrl: '/uploads/projects/RiBenGaoXiao/episodes/ep_2/audio/ep_ep_2_seg_12_km-KH-PisethNeural.mp3',
  };
  const segments = [seg10, seg11, seg12];
  const nextStarts = buildNextSpokenSegmentStartMap(segments);
  assert.equal(nextStarts.get(seg10), 27.519);
  assert.equal(nextStarts.get(seg11), 28.78);
  assert.equal(nextStarts.get(seg12), undefined);

  const ctx = createMockWebAudioContext('running');
  const scheduler = new WebAudioScheduler({ maxCachedBuffers: 8 });
  scheduler.ctx = ctx;
  scheduler.masterGain = ctx.createGain();
  scheduler.masterGain.connect(ctx.destination);
  scheduler.isSupported = () => true;
  scheduler.lruCache.set(seg10.audioUrl, { duration: 1.8 }, 0);
  scheduler.lruCache.set(seg11.audioUrl, { duration: 1.668 }, 0);
  scheduler.lruCache.set(seg12.audioUrl, { duration: 1.36 }, 0);

  const seenBySourceNode = new Set();
  const startedKeys = [];
  for (const t of [25.5, 26.5, 27.55, 28.2, 28.8, 29.5]) {
    ctx.currentTime = t - 25.5;
    scheduler.syncAtTimelineTime({
      timelineNow: t,
      playbackRate: 1.0,
      segments,
      seriesId: 'RiBenGaoXiao',
      episodeId: 'ep_2',
      khmerVolume: 1.5,
      isKhmerMuted: false,
      lookaheadSec: 1.5,
    });
    for (const [k, item] of scheduler.scheduledNodes.entries()) {
      if (!seenBySourceNode.has(item.sourceNode)) {
        seenBySourceNode.add(item.sourceNode);
        startedKeys.push(k);
      }
    }
  }

  assert.deepEqual(startedKeys, ['seg_10', 'seg_11', 'seg_12'], 'each clip must trigger exactly once in timeline order');
  assert.equal(ctx._createdNodes.filter((n) => n.nodeType === 'bufferSource').length, 3, 'no repeat/doubling BufferSource nodes');
});

test('HTMLAudio khmerVolume boost (>1.0) routes through Web Audio GainNode ONLY when AudioContext is running and never mutes when suspended', () => {
  const el = { muted: false, volume: 1.0 };
  const stateMap = new WeakMap();

  // Suspended context: must NOT capture element via createMediaElementSource (returns false so native volume=1.0 plays)
  const suspendedCtx = createMockWebAudioContext('suspended');
  const routedSuspended = syncMediaElementInnerThoughtEffect(el, {
    ctx: suspendedCtx,
    stateMap,
    enableReverb: false,
    targetVolume: 1.5,
    muted: false,
    onlyWhenRunning: true,
  });
  assert.equal(routedSuspended, false);
  assert.equal(stateMap.has(el), false);
  assert.equal(el.muted, false);

  // Running context: wraps element, applies 1.5x gain + limiter, keeps el.volume=1.0
  const runningCtx = createMockWebAudioContext('running');
  const routedRunning = syncMediaElementInnerThoughtEffect(el, {
    ctx: runningCtx,
    stateMap,
    enableReverb: false,
    targetVolume: 1.5,
    muted: false,
    onlyWhenRunning: true,
  });
  assert.equal(routedRunning, true);
  assert.equal(stateMap.has(el), true);
  assert.equal(stateMap.get(el).routeGain.gain.value, 1.5);
  assert.ok(stateMap.get(el).limiter, 'clean boost path should attach peak limiter');
  assert.equal(el.volume, 1.0);
  assert.equal(el.muted, false);
});

test('usePlayerAudioSync.js allows segment sync at readyState >= 2 and wires HTMLAudio khmerVolume boost', () => {
  const src = fs.readFileSync(new URL('../components/player/usePlayerAudioSync.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!v \|\| v\.paused \|\| v\.seeking \|\| v\.readyState < 2\)/);
  assert.match(src, /if \(v\.seeking \|\| v\.readyState < 2\)/);
  assert.match(src, /const needsBoost = !muted && Number\(targetVolume\) > 1\.001;/);
});
