const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  separateAudio,
  resolvePythonBinary,
  computeDefaultCpuConfig,
  buildDemucsWorkerEnv,
  resolveDemucsTimeouts,
  detectDemucsStageUpdate,
  isSeparationBusy,
  getSeparationProgress,
} = require('../services/audioSeparationService');

const WORKER_SCRIPT = path.resolve(__dirname, '../workers/demucs_worker.py');
const SERVICE_FILE = path.resolve(__dirname, '../services/audioSeparationService.js');

function writeMinimalStereoWav(filePath, durationSec = 1.5, sampleRate = 44100) {
  const numChannels = 2;
  const bitsPerSample = 16;
  const numSamples = Math.floor(sampleRate * durationSec);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = numSamples * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    buf.writeInt16LE(sample, 44 + i * 4);
    buf.writeInt16LE(sample, 44 + i * 4 + 2);
  }
  fs.writeFileSync(filePath, buf);
}

test('Demucs Worker CPU Concurrency, Env Safety & Watchdog Timeout', async (t) => {
  await t.test('1. Safe CPU concurrency defaults prevent Windows 3x3 oversubscription and match Python worker', () => {
    const gb = 1024 ** 3;

    // Windows laptops always default to 1 worker job to prevent ThreadPoolExecutor x OpenMP/MKL deadlocks & 3x RAM spikes
    const win12 = computeDefaultCpuConfig(12, {}, undefined, { platform: 'win32', totalMemBytes: 32 * gb });
    assert.equal(win12.usableCores, 10);
    assert.equal(win12.cpuJobs, 1);
    assert.equal(win12.threadsPerJob, 6);

    const win8 = computeDefaultCpuConfig(8, {}, undefined, { platform: 'win32', totalMemBytes: 16 * gb });
    assert.equal(win8.cpuJobs, 1);
    assert.equal(win8.threadsPerJob, 6);

    const win4 = computeDefaultCpuConfig(4, {}, undefined, { platform: 'win32', totalMemBytes: 8 * gb });
    assert.equal(win4.cpuJobs, 1);
    assert.equal(win4.threadsPerJob, 3);

    const winLowRam = computeDefaultCpuConfig(12, {}, undefined, { platform: 'win32', totalMemBytes: 6 * gb });
    assert.equal(winLowRam.cpuJobs, 1);
    assert.equal(winLowRam.threadsPerJob, 4);

    // Non-Windows caps auto concurrency at <= 2 jobs with bounded threads
    const linux12 = computeDefaultCpuConfig(12, {}, undefined, { platform: 'linux', totalMemBytes: 32 * gb });
    assert.equal(linux12.cpuJobs, 2);
    assert.equal(linux12.threadsPerJob, 4);

    const linux16 = computeDefaultCpuConfig(16, {}, undefined, { platform: 'linux', totalMemBytes: 32 * gb });
    assert.equal(linux16.cpuJobs, 2);
    assert.equal(linux16.threadsPerJob, 4);

    const linuxLowRam = computeDefaultCpuConfig(12, {}, undefined, { platform: 'linux', totalMemBytes: 8 * gb });
    assert.equal(linuxLowRam.cpuJobs, 1);
    assert.equal(linuxLowRam.threadsPerJob, 6);

    // Explicit overrides stay honored safely
    const explicitJobs = computeDefaultCpuConfig(12, { DEMUCS_CPU_JOBS: '2' }, undefined, { platform: 'win32', totalMemBytes: 32 * gb });
    assert.equal(explicitJobs.cpuJobs, 2);
    assert.equal(explicitJobs.threadsPerJob, 4);

    const explicitThreads = computeDefaultCpuConfig(12, { DEMUCS_CPU_THREADS: '5' }, undefined, { platform: 'win32', totalMemBytes: 32 * gb });
    assert.equal(explicitThreads.cpuJobs, 1);
    assert.equal(explicitThreads.threadsPerJob, 5);

    // Verify Python demucs_worker.py compute_cpu_threading matches identically
    const pyCode = [
      'import importlib.util, json, sys, types',
      'for _dep in ("numpy", "soundfile"):',
      '    try: __import__(_dep)',
      '    except ImportError: sys.modules[_dep] = types.ModuleType(_dep)',
      `spec = importlib.util.spec_from_file_location('dw', r'${WORKER_SCRIPT}')`,
      'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
      'print(json.dumps({',
      '  "win12": mod.compute_cpu_threading(12, None, "cpu", {}, "win32", 32.0),',
      '  "winLowRam": mod.compute_cpu_threading(12, None, "cpu", {}, "win32", 6.0),',
      '  "linux12": mod.compute_cpu_threading(12, None, "cpu", {}, "linux", 32.0),',
      '  "linuxLowRam": mod.compute_cpu_threading(12, None, "cpu", {}, "linux", 8.0),',
      '  "explicitJobs": mod.compute_cpu_threading(12, None, "cpu", {"DEMUCS_CPU_JOBS": "2"}, "win32", 32.0),',
      '  "cuda": mod.compute_cpu_threading(12, None, "cuda", {}, "win32", 32.0),',
      '}))',
    ].join('\n');
    const parsed = JSON.parse(
      execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' }).trim().split(/\r?\n/).pop()
    );
    assert.deepEqual(parsed.win12, [1, 6]);
    assert.deepEqual(parsed.winLowRam, [1, 4]);
    assert.deepEqual(parsed.linux12, [2, 4]);
    assert.deepEqual(parsed.linuxLowRam, [1, 6]);
    assert.deepEqual(parsed.explicitJobs, [2, 4]);
    assert.deepEqual(parsed.cuda, [1, 4]);
  });

  await t.test('2. Worker spawn environment enforces unbuffered stdio and OpenMP/MKL anti-oversubscription flags', () => {
    const env = buildDemucsWorkerEnv({ threadsPerJob: 6 }, {});
    assert.equal(env.PYTHONUNBUFFERED, '1');
    assert.equal(env.PYTHONIOENCODING, 'utf-8');
    assert.equal(env.PYTHONUTF8, '1');
    assert.equal(env.OMP_NUM_THREADS, '6');
    assert.equal(env.MKL_NUM_THREADS, '6');
    assert.equal(env.OPENBLAS_NUM_THREADS, '6');
    assert.equal(env.NUMEXPR_NUM_THREADS, '6');
    assert.equal(env.TORCH_NUM_THREADS, '6');
    assert.equal(env.OMP_MAX_ACTIVE_LEVELS, '1');
    assert.equal(env.MKL_DYNAMIC, 'FALSE');
    assert.equal(env.OMP_WAIT_POLICY, 'PASSIVE');
    assert.equal(env.KMP_BLOCKTIME, '0');

    const timeouts = resolveDemucsTimeouts({}, {});
    assert.equal(timeouts.stallTimeoutMs, 180000);
    assert.equal(timeouts.maxTimeoutMs, 20 * 60 * 1000);
    assert.ok(timeouts.checkIntervalMs >= 25 && timeouts.checkIntervalMs <= 5000);

    const customTimeouts = resolveDemucsTimeouts({ stallTimeoutMs: 500, maxTimeoutMs: 2500 }, {});
    assert.equal(customTimeouts.stallTimeoutMs, 500);
    assert.equal(customTimeouts.maxTimeoutMs, 2500);

    assert.equal(detectDemucsStageUpdate('[stage] loading model UVR-MDX-NET-Voc_FT.onnx...')?.minPct, 2);
    assert.equal(detectDemucsStageUpdate('[stage] separating stems via Demucs...')?.minPct, 3);
    assert.equal(detectDemucsStageUpdate('[stage] post-processing clean BGM stems...')?.minPct, 98);

    const serviceSrc = fs.readFileSync(SERVICE_FILE, 'utf8');
    const workerSrc = fs.readFileSync(WORKER_SCRIPT, 'utf8');
    assert.ok(serviceSrc.includes("'-u'"), 'audioSeparationService.js must pass -u when spawning Python');
    assert.ok(workerSrc.includes('"-u", "-m", "demucs.separate"'), 'demucs_worker.py must pass -u to demucs.separate');
    assert.ok(workerSrc.includes('set_num_interop_threads(1)'), 'demucs_worker.py must cap PyTorch interop threads to 1');
  });

  await t.test('3. Unbuffered progress & stage parsing drains large stderr and completes cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_progress_worker_'));
    const inputWav = path.join(tmpDir, 'ep_prog_test.wav');
    const outDir = path.join(tmpDir, 'out');
    const fakeWorker = path.join(tmpDir, 'fake_ok_worker.py');
    fs.mkdirSync(outDir, { recursive: true });
    writeMinimalStereoWav(inputWav, 1.5);

    fs.writeFileSync(
      fakeWorker,
      [
        'import json, os, shutil, sys',
        'args = sys.argv[1:]',
        'audio = args[args.index("--audio") + 1]',
        'out_dir = args[args.index("--output_dir") + 1]',
        'assert os.environ.get("PYTHONUNBUFFERED") == "1", "PYTHONUNBUFFERED must be 1"',
        'assert os.environ.get("OMP_MAX_ACTIVE_LEVELS") == "1", "OMP_MAX_ACTIVE_LEVELS must be 1"',
        'sys.stderr.write("[stage] loading model htdemucs...\\n")',
        'sys.stderr.write("\\r  0%|          | 0/4 [00:00<?, ?it/s]")',
        'sys.stderr.write("\\r 40%|████      | 2/4 [00:01<00:01, 2.0s/it]")',
        'sys.stderr.write("\\r 85%|████████▌ | 3/4 [00:02<00:00, 2.0s/it]\\n")',
        'sys.stderr.write(("noisy stderr padding line\\n") * 600)',
        'sys.stderr.write("[stage] post-processing clean BGM stems...\\n")',
        'sys.stderr.flush()',
        'voc = os.path.join(out_dir, "vocals.wav")',
        'nv = os.path.join(out_dir, "no_vocals.wav")',
        'shutil.copy2(audio, voc)',
        'shutil.copy2(audio, nv)',
        'print(json.dumps({"status": "success", "model": "htdemucs", "separatorBackend": "demucs", "vocalsPath": voc, "noVocalsPath": nv, "processingTimeSec": 0.2}))',
      ].join('\n'),
      'utf8'
    );

    const seenProgress = [];
    try {
      const res = await separateAudio({
        audioPath: inputWav,
        outputDir: outDir,
        seriesId: 'series_prog_test',
        episodeId: 'ep_prog',
        separationPreset: 'studio',
        force: true,
        sourceDuration: 1.5,
        workerScript: fakeWorker,
        stallTimeoutMs: 15000,
        maxTimeoutMs: 25000,
        onProgress: (p) => seenProgress.push(p.progress),
      });

      assert.equal(res.status, 'success');
      assert.equal(isSeparationBusy(), false, 'Demucs busy lock must clear on completion');
      assert.ok(seenProgress.some((p) => p >= 35 && p <= 45), `Expected ~39% progress tick, got ${JSON.stringify(seenProgress)}`);
      assert.ok(seenProgress.some((p) => p >= 80 && p <= 90), `Expected ~83% progress tick, got ${JSON.stringify(seenProgress)}`);
      assert.ok(seenProgress.some((p) => p >= 98), `Expected 98% post-processing tick, got ${JSON.stringify(seenProgress)}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test('4. Watchdog timeout kills stalled worker at 1%, reports clear error, and releases busy lock', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd_stall_worker_'));
    const inputWav = path.join(tmpDir, 'ep_stall_test.wav');
    const outDir = path.join(tmpDir, 'out');
    const stalledWorker = path.join(tmpDir, 'stalled_worker.py');
    fs.mkdirSync(outDir, { recursive: true });
    writeMinimalStereoWav(inputWav, 1.5);

    fs.writeFileSync(
      stalledWorker,
      [
        'import sys, time',
        'sys.stderr.write("Separating track ep_stall_test.wav\\n")',
        'sys.stderr.write("\\r  0%|          | 0/22 [00:00<?, ?it/s]")',
        'sys.stderr.flush()',
        'time.sleep(30)',
      ].join('\n'),
      'utf8'
    );

    const t0 = Date.now();
    try {
      await assert.rejects(
        () => separateAudio({
          audioPath: inputWav,
          outputDir: outDir,
          seriesId: 'series_stall_test',
          episodeId: 'ep_stall',
          separationPreset: 'studio',
          jobId: 'job_stall_1',
          force: true,
          workerScript: stalledWorker,
          stallTimeoutMs: 600,
          maxTimeoutMs: 8000,
        }),
        (err) => {
          assert.equal(err.code, 'DEMUCS_STALL_TIMEOUT');
          assert.equal(err.timedOut, true);
          assert.match(err.message, /stalled with no output/i);
          assert.match(err.message, /at 3%|at 1%/i);
          return true;
        }
      );

      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 7000, `Watchdog must fail promptly instead of waiting 30s (elapsed=${elapsedMs}ms)`);
      assert.equal(isSeparationBusy(), false, 'Busy lock must be released immediately after watchdog timeout');

      const prog = getSeparationProgress(inputWav, {
        seriesId: 'series_stall_test',
        episodeId: 'ep_stall',
        separationPreset: 'studio',
        jobId: 'job_stall_1',
      });
      assert.equal(prog?.status, 'error');
      assert.match(String(prog?.error || ''), /stalled with no output/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test('5. Python demucs_worker.run_demucs_command enforces internal stall timeout on hung child', () => {
    const pyCode = [
      'import importlib.util, os, sys, time, types',
      'for _dep in ("numpy", "soundfile"):',
      '    try: __import__(_dep)',
      '    except ImportError: sys.modules[_dep] = types.ModuleType(_dep)',
      `spec = importlib.util.spec_from_file_location('dw', r'${WORKER_SCRIPT}')`,
      'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
      't0 = time.time()',
      'try:',
      '    child_code = "import sys, time; sys.stderr.write(\'0%| 0/10\' + chr(13)); sys.stderr.flush(); time.sleep(30)"',
      '    mod.run_demucs_command([sys.executable, "-u", "-c", child_code], os.environ.copy(), stall_timeout_sec=1.5)',
      '    sys.exit(2)',
      'except TimeoutError as e:',
      '    elapsed = time.time() - t0',
      '    assert elapsed < 10.0, f"too slow: {elapsed}"',
      '    assert "stalled" in str(e).lower(), str(e)',
      '    assert "0%| 0/10" in str(e), str(e)',
      '    print("OK_TIMEOUT")',
    ].join('\n');

    const stdout = execFileSync(resolvePythonBinary(), ['-c', pyCode], { encoding: 'utf8' });
    assert.match(stdout, /OK_TIMEOUT/);
  });
});
