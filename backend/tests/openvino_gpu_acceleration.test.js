const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  resolvePythonBinary,
  resolveDemucsTimeouts,
} = require('../services/audioSeparationService');

const WORKER_SCRIPT = path.resolve(__dirname, '../workers/demucs_worker.py');

test('OpenVINO GPU MDX acceleration guards, fallback, and long-movie timeout scaling', async (t) => {
  await t.test('1. try_enable_openvino_gpu_mdx respects env/device toggles and falls back on NaN output', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_ov_guard_'));
    const fakeOnnx = path.join(tmpDir, 'fake_mdx.onnx');
    fs.writeFileSync(fakeOnnx, 'dummy', 'utf8');

    const pyCode = [
      'import importlib.util, json, os, types, numpy as np',
      `spec = importlib.util.spec_from_file_location('dw', r'${WORKER_SCRIPT}')`,
      'dw = importlib.util.module_from_spec(spec); spec.loader.exec_module(dw)',
      'class DummyModelInstance:',
      `  model_path = r'${fakeOnnx}'`,
      '  batch_size = 1',
      '  def __init__(self): self.calls = 0',
      '  def model_run(self, x): self.calls += 1; return np.ones((1, 4, 2, 2), dtype=np.float32) * 0.5',
      'class DummySep:',
      '  def __init__(self): self.model_instance = DummyModelInstance()',
      '# A. Disabled via env or explicit cpu/cuda device',
      'sep_a = DummySep()',
      'res_env_off = dw.try_enable_openvino_gpu_mdx(sep_a, requested_device="auto", env={"DRAGONDUB_OPENVINO_GPU": "0"})',
      'res_cpu = dw.try_enable_openvino_gpu_mdx(sep_a, requested_device="cpu", env={})',
      'res_cuda = dw.try_enable_openvino_gpu_mdx(sep_a, requested_device="cuda", env={})',
      '# B. Missing model_instance (unit-test mock Separator)',
      'res_nomodel = dw.try_enable_openvino_gpu_mdx(object(), requested_device="auto", env={})',
      '# C. Simulated OpenVINO GPU returning NaN triggers automatic CPU fallback',
      'sep_c = DummySep()',
      'fake_ov = types.ModuleType("openvino")',
      'class FakeDim:',
      '  def __init__(self, v): self._v = v; self.is_dynamic = (v is None)',
      '  def get_length(self): return self._v',
      'class FakePShape:',
      '  def __init__(self): self.rank = FakeDim(4); self._d = [FakeDim(None), FakeDim(4), FakeDim(2), FakeDim(2)]',
      '  def __getitem__(self, i): return self._d[i]',
      'class FakeInput:',
      '  def get_partial_shape(self): return FakePShape()',
      '  def get_any_name(self): return "input"',
      'class FakeModel:',
      '  inputs = [FakeInput()]',
      '  def reshape(self, spec): self.reshaped = spec',
      'class FakeReq:',
      '  def __init__(self): self.n = 0',
      '  def infer(self, feed):',
      '    self.n += 1',
      '    if self.n == 1: return {"output": np.full((1, 4, 2, 2), 0.25, dtype=np.float32)}',
      '    return {"output": np.full((1, 4, 2, 2), np.nan, dtype=np.float32)}',
      'class FakeCompiled:',
      '  def create_infer_request(self): return FakeReq()',
      'class FakeCore:',
      '  available_devices = ["CPU", "GPU"]',
      '  def get_property(self, dev, prop): return "Mock Intel Iris Xe"',
      '  def set_property(self, props): pass',
      '  def read_model(self, path): return FakeModel()',
      '  def compile_model(self, model, dev, cfg): return FakeCompiled()',
      'fake_ov.Core = FakeCore',
      'orig_import = dw.importlib.import_module',
      'dw.importlib.import_module = lambda name: fake_ov if name == "openvino" else orig_import(name)',
      'try:',
      `  info = dw.try_enable_openvino_gpu_mdx(sep_c, requested_device="auto", env={"DRAGONDUB_OPENVINO_CACHE_DIR": r'${tmpDir}'})`,
      '  out1 = sep_c.model_instance.model_run(np.zeros((1, 4, 2, 2), dtype=np.float32))',
      '  out2 = sep_c.model_instance.model_run(np.zeros((1, 4, 2, 2), dtype=np.float32))',
      '  out3 = sep_c.model_instance.model_run(np.zeros((1, 4, 2, 2), dtype=np.float32))',
      'finally:',
      '  dw.importlib.import_module = orig_import',
      'print(json.dumps({',
      '  "envOff": res_env_off, "cpu": res_cpu, "cuda": res_cuda, "noModel": res_nomodel,',
      '  "device": info.get("device"), "precision": info.get("precision"),',
      '  "out1": float(out1[0,0,0,0]), "out2": float(out2[0,0,0,0]), "out3": float(out3[0,0,0,0]),',
      '  "fallbackCalls": sep_c.model_instance.calls,',
      '}))',
    ].join('\n');

    try {
      const stdout = execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' });
      const parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop());
      assert.equal(parsed.envOff, null);
      assert.equal(parsed.cpu, null);
      assert.equal(parsed.cuda, null);
      assert.equal(parsed.noModel, null);
      assert.equal(parsed.device, 'openvino-gpu');
      assert.equal(parsed.precision, 'f16');
      assert.equal(parsed.out1, 0.25, 'first valid GPU chunk uses OpenVINO output');
      assert.equal(parsed.out2, 0.5, 'NaN GPU output falls back immediately to original CPU model_run');
      assert.equal(parsed.out3, 0.5, 'subsequent chunks stay on CPU fallback after NaN trigger');
      assert.equal(parsed.fallbackCalls, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test('2. resolveDemucsTimeouts preserves 20m default and scales safely for 2h single movies', () => {
    const def = resolveDemucsTimeouts({}, {});
    assert.equal(def.stallTimeoutMs, 180000);
    assert.equal(def.maxTimeoutMs, 20 * 60 * 1000);

    const shortEp = resolveDemucsTimeouts({ sourceDuration: 300 }, {});
    assert.equal(shortEp.maxTimeoutMs, 20 * 60 * 1000);

    const twoHourMovie = resolveDemucsTimeouts({ sourceDuration: 7200 }, {});
    assert.equal(twoHourMovie.maxTimeoutMs, 4 * 60 * 60 * 1000, '2h movie scales timeout cap safely above 20m');

    const oneHourMovie = resolveDemucsTimeouts({ sourceDuration: 3600 }, {});
    assert.equal(oneHourMovie.maxTimeoutMs, 3600 * 2.5 * 1000);

    const explicitOverride = resolveDemucsTimeouts({ sourceDuration: 7200, maxTimeoutMs: 60000 }, {});
    assert.equal(explicitOverride.maxTimeoutMs, 180000, 'explicit maxTimeoutMs respects stallTimeoutMs floor');
  });
});
