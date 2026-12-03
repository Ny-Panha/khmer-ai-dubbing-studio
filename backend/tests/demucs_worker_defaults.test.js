const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');

const {
  killSeparationJob,
  isSeparationBusy,
  getSeparationProgress,
  getScopedSeparationKey,
  ensureCachedStemSfxRescued,
} = require('../services/audioSeparationService');

test('Demucs Worker Defaults & Service Inheritance', async (t) => {
  await t.test('1. demucs_worker.py argparse defaults match CPU-optimized Step-2-passing config', () => {
    const workerPath = path.join(__dirname, '../workers/demucs_worker.py');
    const pythonCandidates = [
      process.env.PYTHON_BIN,
      'C:\\Users\\nhastar\\AppData\\Local\\Programs\\Python\\Python311\\python.exe',
      'C:\\Users\\nhastar\\AppData\\Local\\Programs\\Python\\Python310\\python.exe',
      'python',
    ].filter(Boolean);
    const pythonBin = pythonCandidates.find((p) => p === 'python' || fs.existsSync(p)) || 'python';

    const pyCode = [
      'import sys, json',
      `sys.argv = ['demucs_worker.py', '--audio', 'a.mp4', '--output_dir', 'out']`,
      'import importlib.util',
      `spec = importlib.util.spec_from_file_location('demucs_worker', r'${workerPath}')`,
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'args = mod.parse_args()',
      'print(json.dumps({"shifts": args.shifts, "overlap": args.overlap, "segment": args.segment, "jobs": args.jobs, "suppress_residuals": args.suppress_residuals, "model": args.model}))',
    ].join('; ');

    const stdout = execFileSync(pythonBin, ['-c', pyCode], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop());

    const os = require('os');
    const totalCores = os.cpus().length || 4;
    const reserveCores = totalCores >= 8 ? 2 : totalCores >= 4 ? 1 : 0;
    const usableCores = Math.max(1, totalCores - reserveCores);
    const expectedDefaultJobs = usableCores >= 2 ? Math.max(2, Math.min(4, Math.floor(usableCores / 3))) : 1;

    assert.strictEqual(parsed.model, 'htdemucs');
    assert.strictEqual(parsed.shifts, 0, 'shifts default must be 0');
    assert.strictEqual(parsed.overlap, 0.1, 'overlap default must be 0.1 (Turbo CPU speed)');
    assert.strictEqual(parsed.segment, null, 'segment default must be None (resolved safely per model: 7.8 for htdemucs, 10 for mdx_extra_q)');
    assert.strictEqual(parsed.jobs, expectedDefaultJobs, `jobs default must auto-scale to multi-core (${expectedDefaultJobs})`);
    assert.strictEqual(parsed.suppress_residuals, true, 'suppress_residuals must stay ON by default');
  });

  await t.test('2. audioSeparationService.js uses multi-core Turbo presets instead of hardcoded Eco CPU -j 1', () => {
    const serviceSrc = fs.readFileSync(path.join(__dirname, '../services/audioSeparationService.js'), 'utf8');
    assert.strictEqual(serviceSrc.includes('options.shifts || 1'), false, 'must never force shifts=1 in Turbo mode');
    assert.strictEqual(serviceSrc.includes('(Eco CPU)'), false, 'must no longer hardcode Eco CPU -j 1');
    assert.strictEqual(serviceSrc.includes("OMP_NUM_THREADS: '4'"), false, 'must no longer hardcode OMP_NUM_THREADS to 4');
    assert.strictEqual(serviceSrc.includes("options.shifts !== undefined"), true, 'must honor explicit --shifts override');
    assert.strictEqual(serviceSrc.includes("options.overlap !== undefined"), true, 'must honor explicit --overlap override');
    assert.strictEqual(serviceSrc.includes("options.segment !== undefined"), true, 'must honor explicit --segment override');
    assert.strictEqual(serviceSrc.includes("options.jobs !== undefined"), true, 'must honor explicit --jobs override');
    assert.strictEqual(serviceSrc.includes("args.push('--suppress_residuals')"), true, 'second-stage suppression remains enabled by default');
    assert.strictEqual(serviceSrc.includes('computeDefaultCpuConfig'), true, 'must dynamically compute multi-core CPU config');
    assert.strictEqual(serviceSrc.includes('resolveSeparationPresetConfig'), true, 'must resolve turbo / studio / ffmpeg_fast presets');
  });

  await t.test('3. killSeparationJob handles specific identifier without ReferenceError and busy state resets', () => {
    assert.strictEqual(isSeparationBusy(), false);
    const res = killSeparationJob('series_test_ep_1_source.mp4');
    assert.strictEqual(res.success, true);
    assert.strictEqual(getSeparationProgress('series_test_ep_1_source.mp4'), null);
  });

  await t.test('4. identical episode IDs and media basenames remain isolated by series', () => {
    const ss1Key = getScopedSeparationKey(
      'projects/ss1/episodes/ep_3/video/source.mp4',
      { seriesId: 'ss1', episodeId: 'ep_3' }
    );
    const ss2Key = getScopedSeparationKey(
      'projects/ss2/episodes/ep_3/video/source.mp4',
      { seriesId: 'ss2', episodeId: 'ep_3' }
    );
    assert.notStrictEqual(ss1Key, ss2Key);
  });

  await t.test('5. audioRoutes.js streams keep-alive headers & heartbeat on /audio/separate', () => {
    const routeSrc = fs.readFileSync(path.join(__dirname, '../routes/audioRoutes.js'), 'utf8');
    assert.strictEqual(routeSrc.includes('res.flushHeaders'), true, 'must flush headers early to avoid net::ERR_EMPTY_RESPONSE');
    assert.strictEqual(routeSrc.includes('heartbeatTimer'), true, 'must keep HTTP socket alive during long CPU runs');
    assert.strictEqual(routeSrc.includes('isSeparationBusy'), true, 'must check busy lock before sending 200 stream headers');
    assert.strictEqual(routeSrc.includes('noVocalsUrl'), true, 'progress endpoint returns recoverable noVocalsUrl');
  });

  await t.test('6. ensureCachedStemSfxRescued rescues non-speech noise/impacts without leaking tonal vocals', async () => {
    const os = require('os');
    const { FFMPEG_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');
    const { spawnSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_sfx_rescue_'));
    const cacheDir = path.join(tmpRoot, 'cache', 'separation', 'unit_test_hash');
    fs.mkdirSync(cacheDir, { recursive: true });
    const vocPath = path.join(cacheDir, 'vocals.wav');
    const nvPath = path.join(cacheDir, 'no_vocals.wav');
    try {
      // 0..2s tonal 440Hz sine (simulates harmonic voice) + 2..4s white noise (simulates broadband fight SFX)
      spawnSync(FFMPEG_PATH, [
        '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2,volume=-12dB',
        '-f', 'lavfi', '-i', 'anoisesrc=d=2:c=white:r=44100:a=0.15',
        '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1,aformat=sample_rates=44100:channel_layouts=stereo[a]',
        '-map', '[a]', vocPath,
      ], { stdio: 'ignore', windowsHide: true });
      spawnSync(FFMPEG_PATH, [
        '-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=4', nvPath,
      ], { stdio: 'ignore', windowsHide: true });

      const firstRun = await ensureCachedStemSfxRescued(nvPath);
      assert.strictEqual(firstRun, true, 'first upgrade must run and return true');
      assert.strictEqual(fs.existsSync(path.join(cacheDir, '.sfx_rescued_v2')), true, 'v2 marker file must be created');

      const probeMean = (ss, t) => {
        const r = spawnSync(FFMPEG_PATH, ['-hide_banner', '-ss', String(ss), '-t', String(t), '-i', nvPath, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
        const m = (r.stderr || '').match(/mean_volume:\s*([-\d.]+)\s*dB/);
        return m ? parseFloat(m[1]) : -91;
      };
      const tonalDb = probeMean(0.4, 1.2);
      const sfxDb = probeMean(2.4, 1.2);
      assert.ok(tonalDb <= -35, `tonal speech section must stay suppressed (got ${tonalDb} dB)`);
      assert.ok(sfxDb >= -26, `non-speech SFX noise section must be rescued loudly (got ${sfxDb} dB)`);

      const secondRun = await ensureCachedStemSfxRescued(nvPath);
      assert.strictEqual(secondRun, false, 'second call must short-circuit via .sfx_rescued_v2 marker');
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await t.test('7. Strict preset & cache isolation + shared audio mixing policy (muting, 0-200%, Live Preview gain)', () => {
    const os = require('os');
    const { findAnyCachedSeparationDir, getSeparationCacheDir } = require('../services/audioSeparationService');
    const { resolveAudioMixPolicy } = require('../services/ffmpeg/ffmpegAudioMixAndDucking');

    const fakeMedia = path.join(os.tmpdir(), 'p0_cache_iso_probe.mp4');
    // 1. Turbo vs Fight SFX cache dirs & suppression configs must never collide
    const turboSup = getSeparationCacheDir(fakeMedia, 'mdx_extra', { suppressResiduals: true });
    const turboNoSup = getSeparationCacheDir(fakeMedia, 'mdx_extra', { suppressResiduals: false });
    const fightSup = getSeparationCacheDir(fakeMedia, 'htdemucs_fight_sfx', { suppressResiduals: true });
    assert.notStrictEqual(turboSup, turboNoSup, 'suppressResiduals=true and false must use distinct caches');
    assert.notStrictEqual(turboSup, fightSup, 'turbo and fight_sfx must never share cache directories');
    assert.strictEqual(findAnyCachedSeparationDir(fakeMedia, 'fight_sfx').modelKey, 'htdemucs_fight_sfx');
    assert.notStrictEqual(findAnyCachedSeparationDir(fakeMedia, 'turbo').modelKey, 'htdemucs_fight_sfx');

    // 2. Auto-muted dialogue clips must NOT mute separated Demucs stems; explicit non-dialogue clip mute preserved
    const clips = [
      { start: 0, end: 5, isDialogue: true, isMuted: true },
      { start: 5, end: 8, isDialogue: false, isMuted: true },
    ];
    const sepPolicy = resolveAudioMixPolicy({
      bgVolume: 1.6,
      khmerVolume: 1.5,
      separationPreset: 'fight_sfx',
      isSeparatedStem: true,
      videoClips: clips,
    });
    assert.strictEqual(sepPolicy.safeBgVol, 1.6, 'must preserve 0-200% bgVolume without 100% clamp');
    assert.strictEqual(sepPolicy.effectiveFightSfxOnly, true, 'fight_sfx preset must auto-enable Fight SFX policy');
    assert.strictEqual(sepPolicy.effectiveMutedClips.length, 1, 'auto-muted dialogue clip must not mute separated stem');
    assert.strictEqual(sepPolicy.effectiveMutedClips[0].start, 5, 'explicit non-dialogue mute must stay preserved');

    // 3. Frontend Live Preview Web Audio gain + volume persistence wiring
    const syncSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/player/usePlayerAudioSync.js'), 'utf8');
    const storageSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/utils/projectStorage.js'), 'utf8');
    assert.ok(syncSrc.includes('createDynamicsCompressor') && syncSrc.includes('createMediaElementSource'), 'Live Preview must amplify >100% via Web Audio GainNode + Peak Limiter');
    assert.ok(storageSrc.includes("'duckingVolume'") && storageSrc.includes("'khmerVolume'"), 'user volume settings must persist across episode switching');
  });

  await t.test('8. Multi-model Demucs progress tracker (mdx_extra 4-model ensemble) stays strictly monotonic without 99%->1% resets', () => {
    const { getDemucsModelPassCount, createDemucsProgressTracker } = require('../services/audioSeparationService');

    assert.strictEqual(getDemucsModelPassCount('mdx_extra'), 4);
    assert.strictEqual(getDemucsModelPassCount('mdx_extra_q'), 4);
    assert.strictEqual(getDemucsModelPassCount('htdemucs_ft'), 4);
    assert.strictEqual(getDemucsModelPassCount('htdemucs'), 1);

    // Simulate all 4 sub-models emitting 1% -> 50% -> 99% -> 100%
    const tracker = createDemucsProgressTracker('mdx_extra');
    const rawSequence = [
      1, 50, 99, 100, // Pass 1
      1, 50, 99, 100, // Pass 2
      1, 50, 99, 100, // Pass 3
      1, 50, 99, 100, // Pass 4
    ];
    let prevPct = 0;
    const seenPasses = new Set();
    let lastState = null;
    for (const raw of rawSequence) {
      const state = tracker(raw);
      assert.ok(state.pct >= prevPct, `Progress must never drop backwards (${prevPct}% -> ${state.pct}%)`);
      prevPct = state.pct;
      seenPasses.add(state.currentPass);
      lastState = state;
    }
    assert.deepStrictEqual([...seenPasses], [1, 2, 3, 4]);
    assert.strictEqual(lastState.pct, 96);
    assert.strictEqual(lastState.currentPass, 4);
  });

  await t.test('9. Explicit enableDemucs:false is respected across backend & frontend + post-ducking limiter preserves combat peaks', async () => {
    const os = require('os');
    const { execFileSync } = require('child_process');
    const { FFMPEG_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');
    const { renderProxy } = require('../services/proxyPreviewRenderer');

    // A. Static wiring checks: no unconditional (enableDemucs || bgmAudioUrl) / (enableDemucs || epHasCleanBgm) overrides
    const filesToCheck = [
      ['backend/routes/videoRoutes.js', /enableDemucs\s*\|\|\s*epBgmMatchesPreset/],
      ['backend/services/batchExportService.js', /enableDemucs\s*\|\|\s*hasPreSeparatedBgm/],
      ['frontend/src/hooks/useVideoRender.js', /enableDemucs\s*\|\|\s*epHasCleanBgm/],
      ['frontend/src/components/player/VideoPlayerPreview.jsx', /enableDemucs\s*\|\|\s*bgmAudioUrl/],
      ['frontend/src/components/player/usePlayerAudioSync.js', /enableDemucs\s*\|\|\s*(bgmAudioUrl|bgUrl)/],
      ['frontend/src/hooks/useSeriesManager.js', /enableDemucs:\s*epHasCleanBgm\b/],
    ];
    for (const [rel, forbiddenPattern] of filesToCheck) {
      const content = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
      assert.strictEqual(
        forbiddenPattern.test(content),
        false,
        `${rel} must never force Demucs ON when user explicitly disabled enableDemucs`
      );
    }

    const proxySvcSrc = fs.readFileSync(path.join(__dirname, '../services/proxyPreviewService.js'), 'utf8');
    assert.ok(proxySvcSrc.includes("settings?.enableDemucs === false"), 'proxyPreviewService must return null stem when enableDemucs is false');

    const duckPanelSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/voice/AudioDuckingPanel.jsx'), 'utf8');
    assert.ok(duckPanelSrc.includes('btn-toggle-enable-demucs'), 'AudioDuckingPanel must expose explicit enableDemucs toggle');

    const syncSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/player/usePlayerAudioSync.js'), 'utf8');
    assert.ok(syncSrc.includes('[bgGainGraphRef, narrationGainGraphRef]'), 'Live Preview must resume gain-graph AudioContexts on play/seek/unlock');

      // B. Real FFmpeg post-ducking limiter test:
      // Quiet ambient stem (-48 dB) + sharp 16ms combat impact (-3.7 dB peak at t=2.0s) across 20s -> mean ~ -38 dB (makeup ~ 2.5x).
      // With duckingVolume = 0.15 (normal = 0.21): pre-ducking limiter crushes peak to 0.89 * 0.21 = 0.187 (~6127 int16);
      // post-ducking limiter keeps 0.65 * (0.21 * makeup) >= 0.31 (~10150+ int16)!
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_post_duck_lim_'));
      try {
        const videoPath = path.join(tmpDir, 'src.mp4');
        const stemPath = path.join(tmpDir, 'stem.wav');
        const run = (args) => execFileSync(FFMPEG_PATH, ['-loglevel', 'error', '-nostdin', '-y', ...args], { windowsHide: true });

        run([
          '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=30:d=3.0',
          '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=3.0',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', videoPath,
        ]);
        run([
          '-f', 'lavfi',
          '-i', "aevalsrc=exprs='if(lt(abs(t-2.0),0.008),0.65*sin(2*PI*220*t),0.004*sin(2*PI*180*t))|if(lt(abs(t-2.0),0.008),0.65*sin(2*PI*220*t),0.004*sin(2*PI*180*t))':s=44100:d=20",
          stemPath,
        ]);

        await renderProxy({
          source: videoPath,
          stem: stemPath,
          clips: [],
          voices: [],
          settings: { aspectRatio: '16:9', duckingVolume: 0.15, youtubeSafeAudio: false, enableDemucs: true },
        }, tmpDir, 'post-duck-limiter-test');

        const outProxy = path.join(tmpDir, 'preview.mp4');
        const pcm = run(['-ss', '1.90', '-t', '0.25', '-i', outProxy, '-vn', '-ac', '1', '-f', 's16le', '-']);
        let maxSample = 0;
        for (let i = 0; i < pcm.length; i += 2) maxSample = Math.max(maxSample, Math.abs(pcm.readInt16LE(i)));
        assert.ok(maxSample > 8500, `Expected post-ducking limiter to preserve combat burst peak > 8500, got ${maxSample}`);
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
      }
  });
});

