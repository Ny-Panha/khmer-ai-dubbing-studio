const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { planRanges, renderProxy } = require('../services/proxyPreviewRenderer');
const {
  FFMPEG_PATH,
  getMediaInfo,
  renderDubbedVideoWithDucking,
  resolveSpeechIntervals,
} = require('../services/ffmpegService');
const proxyService = require('../services/proxyPreviewService');
const { uploadsDir } = require('../utils/pathUtils');

test('requests coalesce, replace pending edits, and recover from a missing cached file', async t => {
  const root = fs.mkdtempSync(path.join(uploadsDir, 'projects', 'proxy-test-'));
  const series = path.basename(root), episode = 'ep_1', dir = path.join(root, 'episodes', episode);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'video'), { recursive: true });
  const source = path.join(dir, 'video', 'source.mp4');
  execFileSync(FFMPEG_PATH, ['-loglevel', 'error', '-f','lavfi','-i','color=red:s=80x60:d=0.5',
    '-c:v','libx264', source], { windowsHide: true });
  const videoUrl = '/uploads/' + path.relative(uploadsDir, source).split(path.sep).join('/');
  fs.writeFileSync(path.join(root, 'series.json'), JSON.stringify({id:series,episodes:[{
    id: episode, sourceVideoPath: source, video:{videoUrl,videoPath:source}, duration:.5,
  }]}));
  const snapshot = {videoUrl, segments:[], clips:[], settings:{aspectRatio:'16:9'}};
  const first = proxyService.request(series, episode, snapshot);
  assert.equal(first.state, 'queued');
  assert.deepEqual(proxyService.request(series, episode, snapshot), first);
  const edited = { ...snapshot, settings:{aspectRatio:'9:16'} };
  const next = proxyService.request(series, episode, edited);
  assert.notEqual(next.revision, first.revision);
  assert.equal(proxyService.status(series, episode, first.revision).state, 'superseded');
  let result;
  for (let n=0; n<150; n++) {
    result = proxyService.status(series, episode, next.revision);
    if (result.state === 'fresh' || result.state === 'error') break;
    await new Promise(resolve => setTimeout(resolve,100));
  }
  assert.equal(result.state, 'fresh', result.error);
  assert.ok(result.bytes > 0 && result.duration > 0 && result.renderSeconds > 0);
  assert.equal(fs.readdirSync(dir).filter(f => f.endsWith('.mp4')).length,1);
  assert.equal(proxyService.request(series, episode, edited).state,'fresh');
  const laterEdit = { ...edited, settings: { aspectRatio: '1:1' } };
  const deferred = proxyService.request(series, episode, laterEdit);
  assert.equal(deferred.state, 'queued');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(proxyService.status(series, episode, deferred.revision).state, 'queued',
    'a new edit after a fresh render must remain debounced instead of rendering immediately');
  for (let n = 0; n < 100; n++) {
    result = proxyService.status(series, episode, deferred.revision);
    if (result.state === 'fresh' || result.state === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(result.state, 'fresh', result.error);
  fs.unlinkSync(path.join(dir, path.basename(result.url)));
  assert.equal(proxyService.status(series, episode, deferred.revision).state, 'stale');
});

test('adjacent Gap footage coalesces, repeated source and timeline holes keep their positions', () => {
  assert.deepEqual(planRanges([{start:0, end:2, sourceStart:4, sourceEnd:5}], 8),
    [{start:0,end:1,source:4}, {start:1,end:2,source:null}]);
  assert.deepEqual(planRanges([
    { start: 0, end: 1, sourceStart: 3 }, { name: 'Gap', start: 1, end: 2, sourceStart: 4 },
    { start: 3, end: 4, sourceStart: 3 },
  ], 10), [{ start: 0, end: 2, source: 3 }, { start: 2, end: 3, source: null }, { start: 3, end: 4, source: 3 }]);
});

test('speech gate pads subtitle intervals and merges close dialogue lines', () => {
  assert.deepEqual(
    resolveSpeechIntervals([
      { startSeconds: 1, endSeconds: 2 },
      { startSeconds: 2.4, endSeconds: 3 },
      { startSeconds: 4, endSeconds: 5 },
    ]),
    [{ start: 0.88, end: 3.12 }, { start: 3.88, end: 5.12 }]
  );
});

test('proxy encodes reordered source, black holes and positioned voice over Clean BGM at portrait resolution', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = args => execFileSync(FFMPEG_PATH, ['-loglevel', 'error', '-nostdin', '-y', ...args], { windowsHide: true });
  const source = path.join(dir, 'colors.mp4'), stem = path.join(dir, 'clean.wav'), voice = path.join(dir, 'voice.mp3');
  run(['-f','lavfi','-i','color=red:s=160x90:r=30:d=1','-f','lavfi','-i','color=blue:s=160x90:r=30:d=1',
    '-f','lavfi','-i','sine=frequency=180:duration=2','-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map','[v]','-map','2:a','-c:v','libx264','-c:a','aac',source]);
  run(['-f','lavfi','-i','anullsrc','-t','2',stem]);
  run(['-f','lavfi','-i','sine=frequency=880:duration=0.3',voice]);
  const clips = [{ start: 0, end: 0.5, sourceStart: 1 }, { start: 1, end: 1.5, sourceStart: 0 }];
  const measured = await renderProxy({ source, stem, clips, voices: [{ audioPath: voice, audioStartSec: 1, audioDurationSec: 0.3 }],
    settings: { aspectRatio: '9:16', verticalStyle: 'crop' } }, dir, 'test');
  const file = path.join(dir, 'preview.mp4'), meta = await getMediaInfo(file);
  assert.ok(Math.abs(measured.duration - 1.5) < .06);
  assert.deepEqual(meta.streams.map(s => s.codec_name), ['h264','aac']);
  assert.deepEqual([meta.streams[0].width,meta.streams[0].height], [480,854]);
  function pixel(time) {
    return [...run(['-ss',String(time),'-i',file,'-an','-frames:v','1','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-'])];
  }
  assert.ok(pixel(.2)[2] > 200);
  assert.ok(Math.max(...pixel(.75)) < 12);
  assert.ok(pixel(1.2)[0] > 200);
  function peak(time) {
    const samples = run(['-ss',String(time),'-i',file,'-vn','-t','0.1','-ac','1','-f','s16le','-']);
    let peak = 0;
    for(let i=0;i<samples.length;i+=2) peak=Math.max(peak,Math.abs(samples.readInt16LE(i)));
    return peak;
  }
  function toneAmplitude(time, frequency) {
    const samples = run(['-ss',String(time),'-i',file,'-vn','-t','0.1','-ac','1','-ar','44100','-f','s16le','-']);
    const count = Math.floor(samples.length / 2);
    if (!count) return 0;
    const omega = 2 * Math.PI * frequency / 44100;
    const coefficient = 2 * Math.cos(omega);
    let previous = 0, previous2 = 0;
    for (let i = 0; i + 1 < samples.length; i += 2) {
      const current = samples.readInt16LE(i) + coefficient * previous - previous2;
      previous2 = previous;
      previous = current;
    }
    return Math.sqrt(Math.max(0, previous ** 2 + previous2 ** 2 - coefficient * previous * previous2)) / count;
  }
  assert.ok(peak(.2) < 30, 'the clean stem replaces original audio throughout the proxy');
  assert.ok(peak(1.1) > 500, 'Khmer bus starts at the edited timeline position');
  // A silent narration sample isolates the gain applied to the original tone.
  run(['-f','lavfi','-i','anullsrc','-t','0.4',voice]);
  await renderProxy({ source, stem:null, clips:[], voices:[{audioPath:voice,audioStartSec:1,audioDurationSec:.4}],
    settings:{aspectRatio:'16:9',duckingVolume:.15} }, dir, 'test-original');
  const gapTone = toneAmplitude(.3, 180), dialogueTone = toneAmplitude(1.15, 180);
  assert.ok(gapTone > dialogueTone * 1.2,
    `original dialogue ducks inside the narration window (${gapTone} gap tone, ${dialogueTone} dialogue tone)`);
  await assert.rejects(
    renderProxy({ source, stem: null, clips: [], voices: [], settings: { aspectRatio: '16:9' } },
      dir, 'cancelled', null, () => true),
    error => error.code === 'PROXY_SUPERSEDED'
  );
});

test('Clean BGM stem stays consistent across speech and non-speech in Proxy and Export', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-voice-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = args => execFileSync(FFMPEG_PATH, ['-loglevel', 'error', '-nostdin', '-y', ...args], { windowsHide: true });
  const source = path.join(dir, 'source.mp4');
  const stem = path.join(dir, 'clean.wav');
  const voice = path.join(dir, 'voice.wav');
  run([
    '-f', 'lavfi', '-i', 'color=black:s=160x90:r=30:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=180:sample_rate=44100:duration=1,volume=0.25',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '44100', source,
  ]);
  run(['-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=1,volume=0.25',
    '-c:a', 'pcm_s16le', stem]);
  run(['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=1', '-c:a', 'pcm_s16le', voice]);

  const measureBandRms = (file, frequency, time) => {
    const samples = run([
      '-ss', String(time), '-i', file, '-t', '0.1', '-vn', '-ac', '1', '-ar', '44100', '-f', 's16le', '-',
    ]);
    const sampleCount = Math.floor(samples.length / 2);
    if (sampleCount === 0) return 0;
    const omega = (2 * Math.PI * frequency) / 44100;
    const coefficient = 2 * Math.cos(omega);
    let previous = 0;
    let previous2 = 0;
    for (let i = 0; i + 1 < samples.length; i += 2) {
      const current = samples.readInt16LE(i) + coefficient * previous - previous2;
      previous2 = previous;
      previous = current;
    }
    const power = previous * previous + previous2 * previous2 - coefficient * previous * previous2;
    return Math.sqrt(Math.max(0, power)) / sampleCount;
  };
  const speechSegment = {
    audioPath: voice,
    audioStartSec: 0.4,
    audioDurationSec: 0.2,
    startSeconds: 0.4,
    duration: 0.2,
  };
  const assertCleanStemAudio = file => {
    const originalGap = measureBandRms(file, 180, 0.1);
    const originalSpeech = measureBandRms(file, 180, 0.5);
    const stemGap = measureBandRms(file, 660, 0.1);
    const stemSpeech = measureBandRms(file, 660, 0.5);
    assert.ok(originalGap < 150 && originalSpeech < 150,
      `Original soundtrack must not leak (${originalGap} outside speech, ${originalSpeech} during speech)`);
    assert.ok(stemGap > 100 && stemSpeech > 100,
      `Clean BGM must remain audible throughout (${stemGap} outside speech, ${stemSpeech} during speech)`);
  };

  const proxyDir = path.join(dir, 'proxy');
  fs.mkdirSync(proxyDir);
  await renderProxy({
    source,
    stem,
    clips: [],
    voices: [speechSegment],
    settings: { aspectRatio: '16:9', enableDemucs: true, separationPreset: 'studio', duckingVolume: 1 },
  }, proxyDir, 'voice-gate-proxy');
  assertCleanStemAudio(path.join(proxyDir, 'preview.mp4'));

  const exportPath = path.join(dir, 'export.mp4');
  await renderDubbedVideoWithDucking({
    inputVideoPath: source,
    masterAudioPath: voice,
    outputVideoPath: exportPath,
    expectedDurationSec: 1,
    bgVolume: 1,
    burnSubtitles: false,
    segments: [speechSegment],
    enableDemucs: true,
    separationPreset: 'studio',
    separatedBgAudioPath: stem,
  });
  assertCleanStemAudio(exportPath);

  const silentSource = path.join(dir, 'silent-source.mp4');
  run(['-f', 'lavfi', '-i', 'color=black:s=160x90:r=30:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silentSource]);
  const silentProxyDir = path.join(dir, 'silent-proxy');
  fs.mkdirSync(silentProxyDir);
  await renderProxy({
    source: silentSource,
    stem,
    clips: [],
    voices: [speechSegment],
    settings: { aspectRatio: '16:9', enableDemucs: true, separationPreset: 'studio', duckingVolume: 1 },
  }, silentProxyDir, 'voice-gate-silent-proxy');
  const silentProxy = path.join(silentProxyDir, 'preview.mp4');
  assert.ok(measureBandRms(silentProxy, 180, 0.5) < 20, 'source silence stays silent during dialogue');
  assert.ok(measureBandRms(silentProxy, 660, 0.5) > 100, 'Demucs stem remains audible with no source audio track');

  const silentExport = path.join(dir, 'silent-export.mp4');
  await renderDubbedVideoWithDucking({
    inputVideoPath: silentSource,
    masterAudioPath: voice,
    outputVideoPath: silentExport,
    expectedDurationSec: 1,
    bgVolume: 1,
    burnSubtitles: false,
    segments: [speechSegment],
    enableDemucs: true,
    separationPreset: 'studio',
    separatedBgAudioPath: stem,
  });
  assert.ok(measureBandRms(silentExport, 180, 0.5) < 20, 'export source silence stays silent during dialogue');
  assert.ok(measureBandRms(silentExport, 660, 0.5) > 100, 'export Demucs stem works with no source audio track');
});

test('immediate enqueue on open, progress reporting, and debounce stability on identical snapshots', async t => {
  const root = fs.mkdtempSync(path.join(uploadsDir, 'projects', 'proxy-imm-'));
  const series = path.basename(root), episode = 'ep_1', dir = path.join(root, 'episodes', episode);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'video'), { recursive: true });
  const source = path.join(dir, 'video', 'source.mp4');
  execFileSync(FFMPEG_PATH, ['-loglevel', 'error', '-f','lavfi','-i','color=green:s=80x60:d=0.3',
    '-c:v','libx264', source], { windowsHide: true });
  const videoUrl = '/uploads/' + path.relative(uploadsDir, source).split(path.sep).join('/');
  fs.writeFileSync(path.join(root, 'series.json'), JSON.stringify({id:series,episodes:[{
    id: episode, sourceVideoPath: source, video:{videoUrl,videoPath:source}, duration:.3,
  }]}));

  const snapshot = { videoUrl, segments:[], clips:[], settings:{aspectRatio:'16:9'}, immediate: true };
  const first = proxyService.request(series, episode, snapshot);
  assert.equal(first.state, 'queued');

  // Immediate mode must enqueue immediately (delay = 0), transitions to rendering without waiting 5s
  let sawRenderingOrFresh = false;
  let result;
  for (let n = 0; n < 40; n++) {
    result = proxyService.status(series, episode, first.revision);
    if (result.state === 'rendering' || result.state === 'fresh') {
      sawRenderingOrFresh = true;
      break;
    }
    await new Promise(res => setTimeout(res, 50));
  }
  assert.ok(sawRenderingOrFresh, 'Job should enter rendering/fresh immediately without 5s idle wait');

  // Identical snapshot request must NOT reset running/queued job
  const second = proxyService.request(series, episode, snapshot);
  assert.equal(second.revision, first.revision);

  // Wait for finish
  for (let n = 0; n < 60; n++) {
    result = proxyService.status(series, episode, first.revision);
    if (result.state === 'fresh') break;
    await new Promise(res => setTimeout(res, 100));
  }
  assert.equal(result.state, 'fresh');
  assert.ok(result.bytes > 0);
});

test('proxy and export apply the expected 200% gain behavior for each BGM preset', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-proxy-bgm-gain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = args => execFileSync(FFMPEG_PATH, ['-loglevel', 'error', '-nostdin', '-y', ...args], { windowsHide: true });
  const source = path.join(dir, 'source.mp4');
  const stem = path.join(dir, 'clean.wav');
  const voice = path.join(dir, 'voice.wav');
  run([
    '-f', 'lavfi', '-i', 'color=black:s=160x90:r=30:d=1',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=1',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source,
  ]);
  run(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1,volume=0.1', '-c:a', 'pcm_s16le', stem]);
  run(['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=0.1', '-c:a', 'pcm_s16le', voice]);

  const measureToneAmplitude = (file, time, frequency = 440) => {
    const samples = run(['-ss', String(time), '-i', file, '-t', '0.2', '-vn', '-ac', '1', '-ar', '44100', '-f', 's16le', '-']);
    const sampleCount = Math.floor(samples.length / 2);
    if (sampleCount === 0) return 0;
    const omega = (2 * Math.PI * frequency) / 44100;
    const coefficient = 2 * Math.cos(omega);
    let previous = 0, previous2 = 0;
    for (let i = 0; i + 1 < samples.length; i += 2) {
      const current = samples.readInt16LE(i) + coefficient * previous - previous2;
      previous2 = previous;
      previous = current;
    }
    return Math.sqrt(Math.max(0, previous * previous + previous2 * previous2 -
      coefficient * previous * previous2)) / sampleCount;
  };
  const scenarios = [
    {
      label: 'separated',
      proxySettings: { enableDemucs: true, separationPreset: 'studio' },
      exportSettings: { enableDemucs: true, separatedBgAudioPath: stem, separationPreset: 'studio' },
    },
    {
      label: 'turbo',
      proxySettings: { enableDemucs: true, separationPreset: 'turbo' },
      exportSettings: { enableDemucs: true, separatedBgAudioPath: stem, separationPreset: 'turbo' },
    },
    {
      label: 'custom',
      proxySettings: { enableCustomBgm: true },
      exportSettings: { enableCustomBgm: true, customBgmPath: stem },
    },
  ];
  for (const scenario of scenarios) {
    const proxyOutputs = [];
    const exportOutputs = [];
    for (const [label, volume] of [['normal', 1], ['boosted', 2]]) {
      const outputDir = path.join(dir, `${scenario.label}-${label}`);
      fs.mkdirSync(outputDir);
      await renderProxy({
        source,
        stem,
        clips: [],
        voices: [{ audioPath: voice, audioStartSec: 0.7, audioDurationSec: 0.1 }],
        settings: { aspectRatio: '16:9', duckingVolume: volume, ...scenario.proxySettings },
      }, outputDir, `bgm-${scenario.label}-${label}`);
      const measureTime = scenario.label === 'custom' ? 0.2 : 0.72;
      proxyOutputs.push(measureToneAmplitude(path.join(outputDir, 'preview.mp4'), measureTime));

      const outputPath = path.join(dir, `export-${scenario.label}-${label}.mp4`);
      await renderDubbedVideoWithDucking({
        inputVideoPath: source,
        masterAudioPath: voice,
        outputVideoPath: outputPath,
        bgVolume: volume,
        burnSubtitles: false,
        segments: [{ audioPath: voice, startSeconds: 0.7, audioDurationSec: 0.1 }],
        ...scenario.exportSettings,
      });
      exportOutputs.push(measureToneAmplitude(outputPath, measureTime));
    }

    assert.ok(proxyOutputs[1] > proxyOutputs[0] * 1.25,
      `Expected 200% ${scenario.label} Proxy BGM to be louder than 100% (tone ${proxyOutputs[0]} -> ${proxyOutputs[1]})`);
    assert.ok(exportOutputs[1] > exportOutputs[0] * 1.25,
      `Expected 200% ${scenario.label} export BGM to be louder than 100% (tone ${exportOutputs[0]} -> ${exportOutputs[1]})`);
  }
});
