const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolvePythonBinary } = require('../services/audioSeparationService');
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
    ' def __init__(self, output_dir, output_format): self.output_dir=output_dir',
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
