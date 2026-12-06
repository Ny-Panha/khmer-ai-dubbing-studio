const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const {
  findAnyCachedSeparationDir,
  getSeparationCacheDir,
  resolveSeparationPresetConfig,
} = require('../services/audioSeparationService');
const { resolveAudioMixPolicy } = require('../services/ffmpeg/ffmpegAudioMixAndDucking');

function resolvePythonBin() {
  const candidates = [
    process.env.PYTHON_BIN,
    'C:\\Users\\nhastar\\AppData\\Local\\Programs\\Python\\Python311\\python.exe',
    'C:\\Users\\nhastar\\AppData\\Local\\Programs\\Python\\Python310\\python.exe',
    'python',
  ].filter(Boolean);
  return candidates.find((candidate) => candidate === 'python' || fs.existsSync(candidate)) || 'python';
}

test('Demucs Turbo matches the historical separation and mix behavior', async (t) => {
  await t.test('Turbo, Studio, and Fight SFX enable residual suppression by default', () => {
    assert.equal(resolveSeparationPresetConfig('turbo').suppressResiduals, true);
    assert.equal(resolveSeparationPresetConfig('studio').suppressResiduals, true);
    assert.equal(resolveSeparationPresetConfig('fight_sfx').suppressResiduals, true);
    assert.equal(resolveSeparationPresetConfig('turbo', { suppressResiduals: true }).suppressResiduals, true);
  });

  await t.test('Turbo uses the subtitle-hybrid cache version and never returns legacy or Fight SFX stems', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_turbo_cache_'));
    const mediaPath = path.join(tmpDir, 'source.mp4');
    fs.writeFileSync(mediaPath, `unique-source-${tmpDir}`);
    const oldUnsuppressedCache = getSeparationCacheDir(mediaPath, 'htdemucs', { suppressResiduals: false });
    const oldActivityCache = getSeparationCacheDir(mediaPath, 'htdemucs_vocal_activity_v1', { suppressResiduals: true });
    const oldStudioCache = getSeparationCacheDir(mediaPath, 'htdemucs_studio', { suppressResiduals: true });
    const subtitleHybridCache = getSeparationCacheDir(mediaPath, 'htdemucs_subtitle_hybrid_v1', { suppressResiduals: true });

    try {
      fs.mkdirSync(oldUnsuppressedCache, { recursive: true });
      fs.writeFileSync(path.join(oldUnsuppressedCache, 'no_vocals.wav'), 'old unsuppressed stem');
      fs.mkdirSync(oldActivityCache, { recursive: true });
      fs.writeFileSync(path.join(oldActivityCache, 'no_vocals.wav'), 'old vocal-activity hybrid');
      fs.mkdirSync(oldStudioCache, { recursive: true });
      fs.writeFileSync(path.join(oldStudioCache, 'no_vocals.wav'), 'old studio stem');

      const defaultWithoutCurrentCache = findAnyCachedSeparationDir(mediaPath);
      assert.equal(defaultWithoutCurrentCache.modelKey, 'htdemucs_subtitle_hybrid_v1');
      assert.notEqual(defaultWithoutCurrentCache.cacheDir, oldStudioCache);

      fs.mkdirSync(subtitleHybridCache, { recursive: true });
      fs.writeFileSync(path.join(subtitleHybridCache, 'no_vocals.wav'), 'subtitle-interval hybrid');
      const selected = findAnyCachedSeparationDir(mediaPath, 'turbo');

      assert.notEqual(selected.cacheDir, oldUnsuppressedCache);
      assert.notEqual(selected.cacheDir, oldActivityCache);
      assert.equal(selected.modelKey, 'htdemucs_subtitle_hybrid_v1');
      assert.equal(selected.cacheDir, getSeparationCacheDir(mediaPath, selected.modelKey, { suppressResiduals: true }));
      assert.equal(selected.modelKey.includes('fight_sfx'), false);

      const defaultSelection = findAnyCachedSeparationDir(mediaPath);
      assert.equal(defaultSelection.modelKey, 'htdemucs_subtitle_hybrid_v1');
      assert.equal(defaultSelection.cacheDir, subtitleHybridCache);
    } finally {
      for (const dir of [oldUnsuppressedCache, oldActivityCache, oldStudioCache, subtitleHybridCache]) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await t.test('BGM gain has no 20% duck ceiling without changing Fight SFX or mute policy', () => {
    const turbo = resolveAudioMixPolicy({
      bgVolume: 0.4,
      separationPreset: 'turbo',
      isSeparatedStem: true,
    });
    assert.equal(turbo.effectiveBgDuck, 0.4);
    assert.equal(turbo.effectiveBgNormal, 0.56);

    const turboAt50 = resolveAudioMixPolicy({
      bgVolume: 0.5,
      separationPreset: 'turbo',
      isSeparatedStem: true,
    });
    assert.equal(turboAt50.effectiveBgDuck, 0.5);
    assert.equal(turboAt50.effectiveBgNormal, 0.7);

    const turboAt80 = resolveAudioMixPolicy({
      bgVolume: 0.8,
      separationPreset: 'turbo',
      isSeparatedStem: true,
    });
    assert.equal(turboAt80.effectiveBgDuck, 0.8);
    assert.equal(turboAt80.effectiveBgNormal, 1.12);

    const turboAt200 = resolveAudioMixPolicy({
      bgVolume: 2,
      separationPreset: 'turbo',
      isSeparatedStem: true,
    });
    assert.equal(turboAt200.safeBgVol, 2);
    assert.equal(turboAt200.effectiveBgDuck, 2);
    assert.equal(turboAt200.effectiveBgNormal, 2);

    const customBgmAt200 = resolveAudioMixPolicy({
      bgVolume: 2,
      isCustomBgm: true,
    });
    assert.equal(customBgmAt200.safeBgVol, 2);
    assert.equal(customBgmAt200.effectiveBgNormal, 2);

    const fightSfx = resolveAudioMixPolicy({
      bgVolume: 0.4,
      separationPreset: 'fight_sfx',
      isSeparatedStem: true,
    });
    assert.equal(fightSfx.effectiveBgNormal, 0.56);
    assert.equal(fightSfx.effectiveFightSfxOnly, true);

    const mutedTurbo = resolveAudioMixPolicy({
      bgVolume: 0,
      separationPreset: 'turbo',
      isSeparatedStem: true,
    });
    assert.equal(mutedTurbo.effectiveBgNormal, 0);
  });

  await t.test('Demucs worker suppresses residuals by default but accepts an explicit opt-out', () => {
    const workerPath = path.resolve(__dirname, '../workers/demucs_worker.py');
    const code = [
      'import sys, json, importlib.util',
      `spec = importlib.util.spec_from_file_location('demucs_worker', r'${workerPath}')`,
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      `sys.argv = ['demucs_worker.py', '--audio', 'a.mp4', '--output_dir', 'out']`,
      'default_enabled = mod.parse_args().suppress_residuals',
      `sys.argv = ['demucs_worker.py', '--audio', 'a.mp4', '--output_dir', 'out', '--no-suppress-residuals']`,
      'explicitly_disabled = mod.parse_args().suppress_residuals',
      'print(json.dumps({"defaultEnabled": default_enabled, "explicitlyDisabled": explicitly_disabled}))',
    ].join('; ');
    const output = execFileSync(resolvePythonBin(), ['-c', code], { encoding: 'utf8' });
    const parsed = JSON.parse(output.trim().split(/\r?\n/).pop());
    assert.equal(parsed.defaultEnabled, true);
    assert.equal(parsed.explicitlyDisabled, false);
  });
});
