const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');

const {
  resolveSeparationPresetConfig,
  findAnyCachedSeparationDir,
} = require('../services/audioSeparationService');
const { buildFightSfxAudioFilter } = require('../services/ffmpeg/ffmpegAudioMixAndDucking');
const { FFMPEG_PATH, FFPROBE_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');
const { renderDubbedVideoWithDucking } = require('../services/ffmpegService');

function resolvePythonBin() {
  const candidates = [
    process.env.PYTHON_BIN,
    'C:\\Users\\nhastar\\AppData\\Local\\Programs\\Python\\Python311\\python.exe',
    'C:\\Users\\nhastar\\AppData\\Local\\Programs\\Python\\Python310\\python.exe',
    'python',
  ].filter(Boolean);
  return candidates.find((p) => p === 'python' || fs.existsSync(p)) || 'python';
}

function probeDuration(filePath) {
  const out = execFileSync(
    FFPROBE_PATH,
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
    { encoding: 'utf8' }
  );
  return parseFloat(out.trim());
}

test('Fight SFX Only Mode & Separation Preset E2E', async (t) => {
  await t.test('1. resolveSeparationPresetConfig("fight_sfx") isolates cache and enables 4-stem SFX extraction', () => {
    const cfg = resolveSeparationPresetConfig('fight_sfx', {}, { totalCores: 8 });
    assert.strictEqual(cfg.separationPreset, 'fight_sfx');
    assert.strictEqual(cfg.engine, 'demucs');
    assert.strictEqual(cfg.model, 'htdemucs');
    assert.strictEqual(cfg.cacheModelKey, 'htdemucs_fight_sfx');
    assert.strictEqual(cfg.sfxOnly, true);

    const samplePath = path.join(os.tmpdir(), 'fight_sfx_cache_probe.mp4');
    const fightDir = findAnyCachedSeparationDir(samplePath, 'fight_sfx');
    const turboDir = findAnyCachedSeparationDir(samplePath, 'turbo');
    assert.strictEqual(fightDir.modelKey, 'htdemucs_fight_sfx');
    assert.strictEqual(turboDir.modelKey, 'mdx_extra');
    assert.notStrictEqual(fightDir.cacheDir, turboDir.cacheDir, 'fight_sfx cache dir must not collide with turbo cache dir');
  });

  await t.test('2. demucs_worker.py parses --sfx_only flag cleanly', () => {
    const workerPath = path.join(__dirname, '../workers/demucs_worker.py');
    const pythonBin = resolvePythonBin();
    const pyCode = [
      'import sys, json, importlib.util',
      `spec = importlib.util.spec_from_file_location('demucs_worker', r'${workerPath}')`,
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      `sys.argv = ['demucs_worker.py', '--audio', 'a.mp4', '--output_dir', 'out']`,
      'd = mod.parse_args()',
      `sys.argv = ['demucs_worker.py', '--audio', 'a.mp4', '--output_dir', 'out', '--sfx_only']`,
      's = mod.parse_args()',
      'print(json.dumps({"default_sfx": d.sfx_only, "enabled_sfx": s.sfx_only}))',
    ].join('; ');
    const stdout = execFileSync(pythonBin, ['-c', pyCode], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop());
    assert.strictEqual(parsed.default_sfx, false);
    assert.strictEqual(parsed.enabled_sfx, true);
  });

  await t.test('3. buildFightSfxAudioFilter builds timing-locked OST-strip & +6% pitch filter', () => {
    const chain = buildFightSfxAudioFilter();
    assert.ok(chain.includes('equalizer=f=900'), 'must suppress midrange melody');
    assert.ok(chain.includes('compand='), 'must gate soft sustained music while passing sharp impacts');
    assert.ok(chain.includes('asetrate=44100*1.06,atempo=0.943396,aresample=44100'), 'must apply +6% timing-locked pitch shift');
  });

  await t.test('4. renderDubbedVideoWithDucking executes real FFmpeg render for standalone Fight SFX and 3-way Custom BGM + Fight SFX mix', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_fight_sfx_e2e_'));
    try {
      const videoPath = path.join(tmpDir, 'src.mp4');
      const sfxWav = path.join(tmpDir, 'sfx.wav');
      const masterWav = path.join(tmpDir, 'khmer_master.wav');
      const customBgmWav = path.join(tmpDir, 'custom_bgm.wav');
      const outStandalone = path.join(tmpDir, 'out_standalone.mp4');
      const out3Way = path.join(tmpDir, 'out_3way.mp4');

      // 4s synthetic test video + SFX track + Khmer speech track + Custom BGM loop
      execFileSync(FFMPEG_PATH, [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=4',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac',
        videoPath,
      ], { stdio: 'ignore' });
      execFileSync(FFMPEG_PATH, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=120:duration=4', '-ar', '44100', '-ac', '2', sfxWav], { stdio: 'ignore' });
      execFileSync(FFMPEG_PATH, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=4', '-ar', '44100', '-ac', '2', masterWav], { stdio: 'ignore' });
      execFileSync(FFMPEG_PATH, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', '-ar', '44100', '-ac', '2', customBgmWav], { stdio: 'ignore' });

      const segments = [{ startSeconds: 0.5, endSeconds: 2.0, audioDuration: 1.5, text: 'សួស្តី' }];

      // A. Standalone Fight SFX Only (with pre-separated WAV at 0.15)
      await renderDubbedVideoWithDucking({
        inputVideoPath: videoPath,
        masterAudioPath: masterWav,
        segments,
        outputVideoPath: outStandalone,
        separatedBgAudioPath: sfxWav,
        bgVolume: 0.15,
        khmerVolume: 1.3,
        fightSfxOnly: true,
        burnSubtitles: false,
      });

      assert.ok(fs.existsSync(outStandalone) && fs.statSync(outStandalone).size > 5000, 'standalone Fight SFX MP4 must render cleanly');
      const durA = probeDuration(outStandalone);
      assert.ok(durA >= 3.7 && durA <= 4.3, `expected ~4.0s duration, got ${durA}`);

      // B. 3-way Custom BGM Loop + Fight SFX Only at 0.25
      await renderDubbedVideoWithDucking({
        inputVideoPath: videoPath,
        masterAudioPath: masterWav,
        segments,
        outputVideoPath: out3Way,
        separatedBgAudioPath: sfxWav,
        enableCustomBgm: true,
        customBgmPath: customBgmWav,
        bgVolume: 0.25,
        khmerVolume: 1.3,
        fightSfxOnly: true,
        burnSubtitles: false,
      });

      assert.ok(fs.existsSync(out3Way) && fs.statSync(out3Way).size > 5000, '3-way Custom BGM + Fight SFX MP4 must render cleanly');
      const durB = probeDuration(out3Way);
      assert.ok(durB >= 3.7 && durB <= 4.3, `expected ~4.0s duration for 3-way mix, got ${durB}`);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });
});
