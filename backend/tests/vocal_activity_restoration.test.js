const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  resolvePythonBinary,
  resolveSeparationPresetConfig,
  getSeparationCacheDir,
  findAnyCachedSeparationDir,
} = require('../services/audioSeparationService');
const { FFMPEG_PATH } = require('../services/ffmpeg/ffmpegProbeAndFrames');

test('turbo restoration uses subtitle intervals and original audio in gaps', () => {
  const workerPath = path.resolve(__dirname, '../workers/demucs_worker.py');
  const tempDir = path.join(os.tmpdir(), `subtitle-hybrid-${process.pid}-${Date.now()}`);
  const pyCode = [
    'import importlib.util, json, os, numpy as np, soundfile as sf',
    `spec=importlib.util.spec_from_file_location('worker', r'${workerPath}')`,
    'worker=importlib.util.module_from_spec(spec); spec.loader.exec_module(worker)',
    `root=r'${tempDir}'; os.makedirs(root, exist_ok=True)`,
    'sr=8000; t=np.arange(sr*2, dtype=np.float32)/sr',
    'original=(0.2*np.sin(2*np.pi*200*t)).astype(np.float32)',
    'clean=(0.1*np.sin(2*np.pi*600*t)).astype(np.float32)',
    'sf.write(os.path.join(root,"original.wav"), original, sr, subtype="PCM_16")',
    'sf.write(os.path.join(root,"no_vocals.wav"), clean, sr, subtype="PCM_16")',
    'intervals_path=os.path.join(root,"intervals.json")',
    'interval_file=open(intervals_path,"w",encoding="utf-8"); json.dump({"intervals":[{"start":0.25,"end":0.35},{"start":0.8,"end":0.9}]},interval_file); interval_file.close()',
    'intervals=worker.load_subtitle_speech_intervals(intervals_path)',
    'stats=worker.apply_subtitle_interval_audio_restoration(os.path.join(root,"no_vocals.wav"), os.path.join(root,"original.wav"), os.path.join(root,"hybrid.wav"), intervals)',
    'out,_=sf.read(os.path.join(root,"hybrid.wav"), dtype="float32")',
    'ref_original,_=sf.read(os.path.join(root,"original.wav"), dtype="float32")',
    'ref_clean,_=sf.read(os.path.join(root,"no_vocals.wav"), dtype="float32")',
    'worker.apply_subtitle_interval_audio_restoration(os.path.join(root,"no_vocals.wav"), os.path.join(root,"original.wav"), os.path.join(root,"fallback.wav"), [])',
    'fallback,_=sf.read(os.path.join(root,"fallback.wav"), dtype="float32")',
    'ramp_sample=int(.1*sr); ramp_error=float(abs(out[ramp_sample]-(.5*ref_original[ramp_sample]+.5*ref_clean[ramp_sample])))',
    'print(json.dumps({"stats":stats,"outsideError":float(np.max(np.abs(out[int(.01*sr):int(.04*sr)]-ref_original[int(.01*sr):int(.04*sr)]))),"subtitleError":float(np.max(np.abs(out[int(.3*sr):int(.4*sr)]-ref_clean[int(.3*sr):int(.4*sr)]))),"tailError":float(np.max(np.abs(out[int(1.5*sr):int(1.6*sr)]-ref_original[int(1.5*sr):int(1.6*sr)]))),"fallbackError":float(np.max(np.abs(fallback-ref_clean))),"rampError":ramp_error}))',
  ].join('; ');
  let result;
  try {
    result = JSON.parse(execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' }).trim().split(/\r?\n/).pop());
  } finally {
    require('node:fs').rmSync(tempDir, { recursive: true, force: true });
  }

  assert.ok(result.outsideError < 0.001, 'non-speech should preserve original SFX exactly');
  assert.ok(result.subtitleError < 0.001, 'subtitle regions should use the separated no_vocals stem');
  assert.ok(result.tailError < 0.001, 'subtitle padding should not replace distant non-speech audio');
  assert.equal(result.fallbackError, 0, 'without intervals, keep the full separated stem');
  assert.ok(result.rampError < 0.001, 'the 100ms boundary crossfade should smoothly mix original and clean audio');
  assert.equal(result.stats.subtitleIntervalCount, 1, 'nearby padded subtitle intervals should merge');
  assert.equal(result.stats.hybridRestorationApplied, true);
});

test('audio-separator adapter extracts video audio and normalizes returned stem names', () => {
  const workerPath = path.resolve(__dirname, '../workers/demucs_worker.py');
  const tempDir = path.join(os.tmpdir(), `audio-separator-adapter-${process.pid}-${Date.now()}`);
  const pyCode = [
    'import importlib.util, json, os, sys, types, numpy as np, soundfile as sf',
    `spec=importlib.util.spec_from_file_location('worker', r'${workerPath}')`,
    'worker=importlib.util.module_from_spec(spec); spec.loader.exec_module(worker)',
    `root=r'${tempDir}'; os.makedirs(root, exist_ok=True); os.environ["FFMPEG_PATH"]=r'${FFMPEG_PATH}'`,
    'sr=8000; t=np.arange(sr, dtype=np.float32)/sr',
    'source=os.path.join(root,"source.wav"); sf.write(source, 0.1*np.sin(2*np.pi*440*t), sr)',
    'fake=types.ModuleType("audio_separator.separator")',
    'class Separator:',
    ' def __init__(self, output_dir, output_format, **kwargs): self.output_dir=output_dir',
    ' def load_model(self, model_filename): assert model_filename == "UVR-MDX-NET-Inst_HQ_3.onnx"',
    ' def separate(self, input_path):',
    '  vocals=os.path.join(self.output_dir,"separator_input_(Vocals).wav")',
    '  inst=os.path.join(self.output_dir,"separator_input_(Instrumental).wav")',
    '  sf.write(vocals,np.zeros(sr,dtype=np.float32),sr); sf.write(inst,np.ones(sr,dtype=np.float32)*0.1,sr)',
    '  return [vocals,inst]',
    'fake.Separator=Separator; original_import=worker.importlib.import_module',
    'worker.importlib.import_module=lambda name: fake if name == "audio_separator.separator" else original_import(name)',
    'v,n=worker.separate_vocals_stems("audio-separator", model_filename="UVR-MDX-NET-Inst_HQ_3.onnx", input_audio=source, output_dir=os.path.join(root,"out"))',
    'print(json.dumps({"vocals":os.path.basename(v),"noVocals":os.path.basename(n),"exists":os.path.isfile(v) and os.path.isfile(n)}))',
  ].join('\n');
  let result;
  try {
    result = JSON.parse(execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' }).trim().split(/\r?\n/).pop());
  } finally {
    require('node:fs').rmSync(tempDir, { recursive: true, force: true });
  }

  assert.deepEqual(result, {
    vocals: 'vocals.wav',
    noVocals: 'no_vocals.wav',
    exists: true,
  });
});

test('vocal-guard prevents restoring original Chinese speech outside subtitle intervals (even with empty subtitles)', () => {
  const workerPath = path.resolve(__dirname, '../workers/demucs_worker.py');
  const tempDir = path.join(os.tmpdir(), `vocal-guard-${process.pid}-${Date.now()}`);
  const pyCode = [
    'import importlib.util, json, os, numpy as np, soundfile as sf',
    `spec=importlib.util.spec_from_file_location('worker', r'${workerPath}')`,
    'worker=importlib.util.module_from_spec(spec); spec.loader.exec_module(worker)',
    `root=r'${tempDir}'; os.makedirs(root, exist_ok=True)`,
    'sr=8000; n=sr*3; t=np.arange(n, dtype=np.float32)/sr',
    'original=(0.25*np.sin(2*np.pi*220*t)).astype(np.float32)',
    'clean=(0.08*np.sin(2*np.pi*660*t)).astype(np.float32)',
    'vocals=np.zeros(n, dtype=np.float32)',
    '# Active unsubtitled Chinese speech during 1.0..1.8s; true silent/SFX-only gaps at 0.0..0.4s and 2.3..3.0s',
    'vocals[int(1.0*sr):int(1.8*sr)]=(0.20*np.sin(2*np.pi*440*t[int(1.0*sr):int(1.8*sr)])).astype(np.float32)',
    'sf.write(os.path.join(root,"original.wav"), original, sr, subtype="PCM_16")',
    'sf.write(os.path.join(root,"no_vocals.wav"), clean, sr, subtype="PCM_16")',
    'sf.write(os.path.join(root,"vocals.wav"), vocals, sr, subtype="PCM_16")',
    'stats_partial=worker.apply_subtitle_interval_audio_restoration(os.path.join(root,"no_vocals.wav"), os.path.join(root,"original.wav"), os.path.join(root,"out_partial.wav"), [(0.5, 0.7)], voc_wav_path=os.path.join(root,"vocals.wav"))',
    'stats_empty=worker.apply_subtitle_interval_audio_restoration(os.path.join(root,"no_vocals.wav"), os.path.join(root,"original.wav"), os.path.join(root,"out_empty.wav"), [], voc_wav_path=os.path.join(root,"vocals.wav"))',
    'out_p,_=sf.read(os.path.join(root,"out_partial.wav"), dtype="float32")',
    'out_e,_=sf.read(os.path.join(root,"out_empty.wav"), dtype="float32")',
    'ref_o,_=sf.read(os.path.join(root,"original.wav"), dtype="float32")',
    'ref_c,_=sf.read(os.path.join(root,"no_vocals.wav"), dtype="float32")',
    'print(json.dumps({',
    '  "silentGapErr": float(np.max(np.abs(out_p[int(0.05*sr):int(0.25*sr)] - ref_o[int(0.05*sr):int(0.25*sr)]))),',
    '  "tailSilentGapErr": float(np.max(np.abs(out_p[int(2.4*sr):int(2.8*sr)] - ref_o[int(2.4*sr):int(2.8*sr)]))),',
    '  "unsubtitledSpeechCleanErr": float(np.max(np.abs(out_p[int(1.2*sr):int(1.6*sr)] - ref_c[int(1.2*sr):int(1.6*sr)]))),',
    '  "emptySubsSpeechCleanErr": float(np.max(np.abs(out_e[int(1.2*sr):int(1.6*sr)] - ref_c[int(1.2*sr):int(1.6*sr)]))),',
    '  "emptySubsSilentGapErr": float(np.max(np.abs(out_e[int(2.4*sr):int(2.8*sr)] - ref_o[int(2.4*sr):int(2.8*sr)]))),',
    '  "vocalGuardApplied": stats_partial.get("vocalGuardApplied"),',
    '  "vocalGuardIntervals": stats_partial.get("vocalGuardIntervalCount"),',
    '}))',
  ].join('\n');
  let result;
  try {
    result = JSON.parse(execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' }).trim().split(/\r?\n/).pop());
  } finally {
    require('node:fs').rmSync(tempDir, { recursive: true, force: true });
  }

  assert.equal(result.vocalGuardApplied, true);
  assert.ok(result.vocalGuardIntervals >= 1, 'must detect active vocal interval outside subtitles');
  assert.ok(result.silentGapErr < 0.001, `true silent/SFX gap must preserve 100% original audio (err=${result.silentGapErr})`);
  assert.ok(result.tailSilentGapErr < 0.001, `tail silent/SFX gap must preserve 100% original audio (err=${result.tailSilentGapErr})`);
  assert.ok(result.unsubtitledSpeechCleanErr < 0.001, `unsubtitled Chinese speech must keep clean stem (err=${result.unsubtitledSpeechCleanErr})`);
  assert.ok(result.emptySubsSpeechCleanErr < 0.001, `even when Step 4 runs before Step 1 (empty subtitles), speech must keep clean stem (err=${result.emptySubsSpeechCleanErr})`);
  assert.ok(result.emptySubsSilentGapErr < 0.001, `with empty subtitles, silent SFX gaps still preserve original audio (err=${result.emptySubsSilentGapErr})`);
});

test('adaptive speech-bleed cancellation removes correlated vocal bleed while preserving BGM, bass, and high SFX', () => {
  const workerPath = path.resolve(__dirname, '../workers/demucs_worker.py');
  const tempDir = path.join(os.tmpdir(), `bleed-cancel-${process.pid}-${Date.now()}`);
  const pyCode = [
    'import importlib.util, json, os, numpy as np, soundfile as sf',
    `spec=importlib.util.spec_from_file_location('worker', r'${workerPath}')`,
    'worker=importlib.util.module_from_spec(spec); spec.loader.exec_module(worker)',
    `root=r'${tempDir}'; os.makedirs(root, exist_ok=True)`,
    'sr=44100; n=int(sr*2.5); t=np.arange(n, dtype=np.float32)/sr',
    'speech_end=int(1.5*sr)',
    '# Vocal signal at 520 Hz + 1280 Hz during 0..1.5s, silent during 1.5..2.5s',
    'voc_mono=np.zeros(n, dtype=np.float32)',
    'voc_mono[:speech_end]=(0.18*np.sin(2*np.pi*520*t[:speech_end])+0.12*np.sin(2*np.pi*1280*t[:speech_end])).astype(np.float32)',
    '# Uncorrelated BGM (piano 330Hz + 880Hz), sub-bass (80Hz), and high SFX (7000Hz)',
    'bass=(0.12*np.sin(2*np.pi*80*t)).astype(np.float32)',
    'piano=(0.08*np.sin(2*np.pi*330*t)+0.06*np.sin(2*np.pi*880*t)).astype(np.float32)',
    'high_sfx=(0.08*np.sin(2*np.pi*7000*t)).astype(np.float32)',
    'clean_bgm=bass+piano+high_sfx',
    '# Simulate 22% dry-dialogue bleed from UVR-MDX-NET-Voc_FT',
    'leaky_nv=clean_bgm + 0.22*voc_mono',
    'sf.write(os.path.join(root,"vocals.wav"), np.column_stack([voc_mono, voc_mono]), sr, subtype="PCM_16")',
    'sf.write(os.path.join(root,"leaky_nv.wav"), np.column_stack([leaky_nv, leaky_nv]), sr, subtype="PCM_16")',
    'worker.apply_adaptive_speech_bleed_cancellation(os.path.join(root,"leaky_nv.wav"), os.path.join(root,"vocals.wav"), os.path.join(root,"cleaned_nv.wav"))',
    'out,_=sf.read(os.path.join(root,"cleaned_nv.wav"), dtype="float32")',
    'om=out.mean(axis=1)',
    'sl_sp=slice(int(0.2*sr), int(1.3*sr))',
    'sl_qu=slice(int(1.7*sr), int(2.3*sr))',
    'corr_before=float(np.corrcoef(voc_mono[sl_sp], leaky_nv[sl_sp])[0,1])',
    'corr_after=float(np.corrcoef(voc_mono[sl_sp], om[sl_sp])[0,1])',
    'def band_db(sig, f_lo, f_hi):',
    '  sp=np.abs(np.fft.rfft(sig)); fr=np.fft.rfftfreq(len(sig), 1.0/sr)',
    '  m=(fr>=f_lo)&(fr<=f_hi); return float(20*np.log10(np.sqrt(np.mean(sp[m]**2))+1e-12))',
    'print(json.dumps({',
    '  "corrBefore": corr_before,',
    '  "corrAfter": corr_after,',
    '  "vocalBleedDropDb": band_db(leaky_nv[sl_sp], 500, 540) - band_db(om[sl_sp], 500, 540),',
    '  "pianoLossDb": band_db(clean_bgm[sl_sp], 310, 350) - band_db(om[sl_sp], 310, 350),',
    '  "bassLossDb": band_db(clean_bgm[sl_sp], 65, 95) - band_db(om[sl_sp], 65, 95),',
    '  "highSfxLossDb": band_db(clean_bgm[sl_sp], 6900, 7100) - band_db(om[sl_sp], 6900, 7100),',
    '  "quietBgmLossDb": band_db(clean_bgm[sl_qu], 200, 4000) - band_db(om[sl_qu], 200, 4000),',
    '}))',
  ].join('\n');
  let result;
  try {
    result = JSON.parse(execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' }).trim().split(/\r?\n/).pop());
  } finally {
    require('node:fs').rmSync(tempDir, { recursive: true, force: true });
  }

  assert.ok(result.corrBefore > 0.25, `test fixture must start with measurable vocal bleed (got ${result.corrBefore})`);
  assert.ok(result.corrAfter < 0.08, `correlated vocal bleed must drop near zero (got ${result.corrAfter})`);
  assert.ok(result.vocalBleedDropDb >= 15, `vocal bleed at 520 Hz must drop >= 15 dB (got ${result.vocalBleedDropDb} dB)`);
  assert.ok(Math.abs(result.pianoLossDb) < 2.0, `uncorrelated piano BGM must remain preserved (loss=${result.pianoLossDb} dB)`);
  assert.ok(Math.abs(result.bassLossDb) < 0.3, `sub-bass (<120 Hz) must be untouched (loss=${result.bassLossDb} dB)`);
  assert.ok(Math.abs(result.highSfxLossDb) < 0.3, `high SFX (>5000 Hz) must be untouched (loss=${result.highSfxLossDb} dB)`);
  assert.ok(Math.abs(result.quietBgmLossDb) < 0.2, `non-speech BGM must have ~0 dB loss (loss=${result.quietBgmLossDb} dB)`);
});

test('Clean BGM turbo cache key bumped to subtitle_hybrid_v3 so legacy stems are never reused', () => {
  const turboCfg = resolveSeparationPresetConfig('turbo');
  assert.equal(turboCfg.cacheModelKey, 'htdemucs_subtitle_hybrid_v3');

  const fakeMedia = path.join(os.tmpdir(), 'cache_bust_v3_probe.mp4');
  const oldV4Dir = getSeparationCacheDir(fakeMedia, 'htdemucs_voc_ft_clean_v4', { suppressResiduals: false });
  const newV3Dir = getSeparationCacheDir(fakeMedia, 'htdemucs_subtitle_hybrid_v3', { suppressResiduals: false });
  const fightDir = getSeparationCacheDir(fakeMedia, 'htdemucs_fight_sfx', { suppressResiduals: true });

  assert.notEqual(newV3Dir, oldV4Dir, 'subtitle_hybrid_v3 must bust previous voc_ft_clean_v4 cache');
  assert.notEqual(newV3Dir, fightDir, 'turbo cache must stay isolated from fight_sfx');
  assert.equal(findAnyCachedSeparationDir(fakeMedia, 'turbo').modelKey, 'htdemucs_subtitle_hybrid_v3');
});

test('separate_vocals_stems pre-normalizes quiet audio to peak=0.999 with normalization_threshold=1.0 and rescales stems back', () => {
  const workerPath = path.resolve(__dirname, '../workers/demucs_worker.py');
  const tempDir = path.join(os.tmpdir(), `audio-sep-peakfix-${process.pid}-${Date.now()}`);
  const pyCode = [
    'import importlib.util, json, os, types, numpy as np, soundfile as sf',
    `spec=importlib.util.spec_from_file_location('worker', r'${workerPath}')`,
    'worker=importlib.util.module_from_spec(spec); spec.loader.exec_module(worker)',
    `root=r'${tempDir}'; os.makedirs(root, exist_ok=True); os.environ["FFMPEG_PATH"]=r'${FFMPEG_PATH}'`,
    'sr=44100; t=np.arange(sr, dtype=np.float32)/sr; sig=(0.25*np.sin(2*np.pi*440*t)).astype(np.float32)',
    'source=os.path.join(root,"quiet.wav"); sf.write(source, np.column_stack([sig, sig]), sr, subtype="PCM_16")',
    'captured={}',
    'fake=types.ModuleType("audio_separator.separator")',
    'class Separator:',
    ' def __init__(self, output_dir, output_format, **kwargs):',
    '  self.output_dir=output_dir; captured["normThresh"]=kwargs.get("normalization_threshold")',
    ' def load_model(self, model_filename): pass',
    ' def separate(self, input_path):',
    '  arr, s = sf.read(input_path, dtype="float32")',
    '  captured["inputPeak"]=float(np.max(np.abs(arr)))',
    '  vocals=os.path.join(self.output_dir,"separator_input_(Vocals).wav")',
    '  inst=os.path.join(self.output_dir,"separator_input_(Instrumental).wav")',
    '  sf.write(vocals, arr*0.8, s, subtype="FLOAT"); sf.write(inst, arr*0.2, s, subtype="FLOAT")',
    '  return [vocals,inst]',
    'fake.Separator=Separator; original_import=worker.importlib.import_module',
    'worker.importlib.import_module=lambda name: fake if name == "audio_separator.separator" else original_import(name)',
    'v,n=worker.separate_vocals_stems("audio-separator", model_filename="UVR-MDX-NET-Voc_FT.onnx", input_audio=source, output_dir=os.path.join(root,"out"))',
    'va,_=sf.read(v, dtype="float32"); na,_=sf.read(n, dtype="float32")',
    'captured["vocPeak"]=float(np.max(np.abs(va))); captured["instPeak"]=float(np.max(np.abs(na)))',
    'print(json.dumps(captured))',
  ].join('\n');
  let result;
  try {
    result = JSON.parse(execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' }).trim().split(/\r?\n/).pop());
  } finally {
    require('node:fs').rmSync(tempDir, { recursive: true, force: true });
  }

  assert.equal(result.normThresh, 1.0, 'Separator must receive normalization_threshold=1.0');
  assert.ok(result.inputPeak > 0.99 && result.inputPeak <= 1.0, `Input must be pre-normalized near 0.999 (got ${result.inputPeak})`);
  assert.ok(Math.abs(result.vocPeak - 0.20) < 0.01, `Vocals must rescale back to 0.25*0.8=0.20 (got ${result.vocPeak})`);
  assert.ok(Math.abs(result.instPeak - 0.05) < 0.01, `Instrumental must rescale back to 0.25*0.2=0.05 (got ${result.instPeak})`);
});

test('apply_adaptive_speech_bleed_cancellation preserves fight impacts and apply_safe_fight_sfx_rescue has zero speech leak', () => {
  const fs = require('node:fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fight_sfx_rescue_test_'));
  const pyCode = [
    'import json, os, sys, numpy as np, soundfile as sf',
    `sys.path.insert(0, ${JSON.stringify(path.resolve(__dirname, '../workers'))})`,
    'import demucs_worker as worker',
    `root = ${JSON.stringify(tempDir)}`,
    'sr = 44100',
    't = np.arange(int(sr * 2.4), dtype=np.float32) / sr',
    'rng = np.random.default_rng(42)',
    'voc = np.zeros((len(t), 2), dtype=np.float32)',
    'nv = np.zeros((len(t), 2), dtype=np.float32)',
    '# Region 1 (0.2..1.0s): pure tonal speech + quiet correlated vocal bleed in no_vocals',
    'm1 = (t >= 0.2) & (t <= 1.0)',
    'speech1 = 0.22 * np.sin(2*np.pi*280*t[m1]) + 0.16 * np.sin(2*np.pi*560*t[m1]) + 0.10 * np.sin(2*np.pi*1120*t[m1])',
    'voc[m1, 0] = speech1; voc[m1, 1] = speech1',
    'nv[m1, 0] = 0.015 * speech1; nv[m1, 1] = 0.015 * speech1',
    '# Region 2 (1.3..2.1s): simultaneous speech + sub-bass punch (55Hz) + broadband sharp percussive hits (>6kHz) leaked into vocals',
    'm2 = (t >= 1.3) & (t <= 2.1)',
    't2 = t[m2]',
    'speech2 = 0.20 * np.sin(2*np.pi*520*t2)',
    'sub_thump = 0.24 * np.sin(2*np.pi*55*t2)',
    '# Percussive high-frequency burst pulses every 0.15s',
    'pulse_env = ((np.mod(t2 - 1.3, 0.15) < 0.025).astype(np.float32))',
    'hi_raw = rng.standard_normal(len(t2)).astype(np.float32)',
    '# Simple high-pass (>5.5kHz) via second-order difference',
    'hi_burst = np.diff(hi_raw, n=2, prepend=[0.0, 0.0]) * 0.12 * pulse_env',
    'voc[m2, 0] = speech2 + sub_thump + hi_burst; voc[m2, 1] = voc[m2, 0]',
    'nv[m2, 0] = 0.02 * sub_thump + 0.02 * hi_burst; nv[m2, 1] = nv[m2, 0]',
    'voc_p = os.path.join(root, "vocals.wav")',
    'nv_p = os.path.join(root, "nv_in.wav")',
    'pol_p = os.path.join(root, "nv_pol.wav")',
    'out_p = os.path.join(root, "nv_out.wav")',
    'sf.write(voc_p, voc, sr, subtype="PCM_16")',
    'sf.write(nv_p, nv, sr, subtype="PCM_16")',
    'worker.apply_adaptive_speech_bleed_cancellation(nv_p, voc_p, pol_p, polish_max_freq=5000.0)',
    'worker.apply_safe_fight_sfx_rescue(pol_p, voc_p, out_p)',
    'a_in, _ = sf.read(nv_p, dtype="float32")',
    'a_pol, _ = sf.read(pol_p, dtype="float32")',
    'a_out, _ = sf.read(out_p, dtype="float32")',
    'def band_db(sig, s, e, flo, fhi):',
    ' seg = sig[int(s*sr):int(e*sr), 0]',
    ' spec = np.fft.rfft(seg * np.hanning(len(seg)))',
    ' freqs = np.fft.rfftfreq(len(seg), 1.0/sr)',
    ' m = (freqs >= flo) & (freqs <= fhi)',
    ' p = float(np.sqrt(np.mean(np.abs(spec[m])**2)) / max(len(seg), 1))',
    ' return 20.0 * np.log10(max(p, 1e-12))',
    'res = {',
    ' "pureSpeechIn": band_db(a_in, 0.3, 0.9, 200, 3000),',
    ' "pureSpeechPol": band_db(a_pol, 0.3, 0.9, 200, 3000),',
    ' "pureSpeechOut": band_db(a_out, 0.3, 0.9, 200, 3000),',
    ' "subBefore": band_db(a_pol, 1.4, 2.0, 35, 75),',
    ' "subAfter": band_db(a_out, 1.4, 2.0, 35, 75),',
    ' "hiBefore": band_db(a_pol, 1.4, 2.0, 5500, 14000),',
    ' "hiAfter": band_db(a_out, 1.4, 2.0, 5500, 14000),',
    ' "midVoiceLeakAfter": band_db(a_out, 1.4, 2.0, 450, 600),',
    '}',
    'print(json.dumps(res))',
  ].join('\n');
  let res;
  try {
    res = JSON.parse(execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' }).trim().split(/\r?\n/).pop());
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  assert.ok(
    res.pureSpeechPol <= res.pureSpeechIn - 8.0,
    `Expected >= 8 dB speech bleed suppression (in=${res.pureSpeechIn.toFixed(1)}, pol=${res.pureSpeechPol.toFixed(1)})`
  );
  assert.ok(
    res.pureSpeechOut <= res.pureSpeechPol + 0.5,
    `apply_safe_fight_sfx_rescue must NOT leak pure speech (pol=${res.pureSpeechPol.toFixed(1)}, out=${res.pureSpeechOut.toFixed(1)})`
  );
  assert.ok(
    res.subAfter >= res.subBefore + 6.0,
    `Expected >= 6 dB sub-bass (<85Hz) fight punch rescue (before=${res.subBefore.toFixed(1)}, after=${res.subAfter.toFixed(1)})`
  );
  assert.ok(
    res.hiAfter >= res.hiBefore + 3.0,
    `Expected >= 3 dB percussive high-impact (>5.2kHz) rescue (before=${res.hiBefore.toFixed(1)}, after=${res.hiAfter.toFixed(1)})`
  );
  assert.ok(
    res.midVoiceLeakAfter < -65.0,
    `Mid-band Chinese speech (520Hz) must NOT leak during fight rescue (got ${res.midVoiceLeakAfter.toFixed(1)} dB)`
  );
});
