'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const NODE_BIN = process.execPath;

function resolveNpmCommand() {
  if (process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)) {
    return { command: NODE_BIN, prefixArgs: [process.env.npm_execpath] };
  }
  const bundledNpmCli = path.join(path.dirname(NODE_BIN), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(bundledNpmCli)) {
    return { command: NODE_BIN, prefixArgs: [bundledNpmCli] };
  }
  return { command: 'npm', prefixArgs: [] };
}

const NPM_RUNNER = resolveNpmCommand();

const BACKEND_ENTRYPOINTS = [
  'backend/server.js',
  'backend/services/episodeService.js',
  'backend/routes/audioRoutes.js',
  'backend/routes/scriptRoutes.js',
  'backend/routes/videoRoutes.js',
  'backend/routes/systemRoutes.js',
];

const CORE_TEST_FILES = [
  'backend/tests/phase2a_security_and_p0_fixes.test.js',
  'backend/tests/phase2b_canonical_schemas.test.js',
  'backend/tests/phase3_split_storage.test.js',
  'backend/tests/segment_speed_instant.test.js',
  'backend/tests/auto_fit_two_stage_voice1.test.js',
  'backend/tests/media_stream_segment_cache.test.js',
  'backend/tests/ocr_flicker_and_script_leak.test.js',
  'backend/tests/stage5_dual_evidence_and_ocr_roi.test.js',
  'backend/tests/single_segment_instant_regen.test.js',
  'backend/tests/timeline_auto_align_and_snap_fix.test.js',
  'backend/tests/auto_align_autofit_track1_gap_clamp.test.js',
  'backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js',
  'backend/tests/inspector_live_autofollow.test.js',
  'backend/tests/playback_proxy_and_webaudio_0ms.test.js',
  'backend/tests/home_dashboard_import_folder.test.js',
  'backend/tests/auto_split_export.test.js',
  'backend/tests/clean_bgm_409_conflict_recovery.test.js',
  'backend/tests/demucs_worker_stability_and_watchdog.test.js',
  'backend/tests/selective_clean_bgm.test.js',
  'backend/tests/video_clip_mute_no_leak.test.js',
  'backend/tests/stage6_fast_ocr_timeout_and_quota_cascade.test.js',
  'backend/tests/batch_stage_selection_and_redo.test.js',
  'backend/tests/fill_missing_script_merge_and_dedup.test.js',
  'backend/tests/cross_series_audio_isolation.test.js',
  'backend/tests/scoped_export_burn_subtitles.test.js',
  'frontend/src/utils/audioSyncUtils.test.js',
  'frontend/src/utils/segmentAudioPool.test.js',
  'frontend/src/utils/videoPreloadUtils.test.js',
  'frontend/src/utils/waveformCache.test.js',
];

function runStep(name, command, args) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: ROOT_DIR,
      shell: false,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      resolve({
        name,
        ok: false,
        code: -1,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });
    child.on('close', (code) => {
      resolve({
        name,
        ok: code === 0,
        code: code ?? 1,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
      });
    });
  });
}

async function runBackendSyntaxCheck() {
  const startedAt = Date.now();
  const checks = await Promise.all(
    BACKEND_ENTRYPOINTS.map((relPath) => runStep(relPath, NODE_BIN, ['--check', relPath]))
  );
  const failed = checks.filter((c) => !c.ok);
  return {
    name: `Backend syntax (${BACKEND_ENTRYPOINTS.length} entrypoints)`,
    ok: failed.length === 0,
    code: failed.length === 0 ? 0 : 1,
    durationMs: Date.now() - startedAt,
    stdout: `${BACKEND_ENTRYPOINTS.length - failed.length}/${BACKEND_ENTRYPOINTS.length} entrypoints syntax OK`,
    stderr: failed.map((f) => `${f.name}: ${f.stderr}`).join('\n'),
  };
}

async function runPythonSyntaxCheck() {
  const workersDir = path.join(ROOT_DIR, 'backend', 'workers');
  const pyFiles = fs.existsSync(workersDir)
    ? fs
        .readdirSync(workersDir)
        .filter((f) => f.endsWith('.py'))
        .sort()
        .map((f) => path.join('backend', 'workers', f))
    : [];

  if (pyFiles.length === 0) {
    return { name: 'Python workers syntax', ok: true, code: 0, durationMs: 0, stdout: 'No worker .py files found', stderr: '' };
  }

  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  const result = await runStep(`Python workers (${pyFiles.length} files)`, pyCmd, ['-m', 'py_compile', ...pyFiles]);
  if (!result.ok && process.platform !== 'win32') {
    return runStep(`Python workers (${pyFiles.length} files)`, 'python', ['-m', 'py_compile', ...pyFiles]);
  }
  return result;
}

function summarizeTestOutput(stdout) {
  const lines = stdout.split(/\r?\n/);
  const passLine = lines.find((l) => /pass\s+\d+/.test(l));
  const failLine = lines.find((l) => /fail\s+\d+/.test(l));
  if (passLine && failLine) return `${passLine.trim()} | ${failLine.trim()}`;
  return '';
}

async function main() {
  const totalStart = Date.now();
  console.log('\n[check:all] Running Khmer AI Dubbing Studio local quality gate...\n');

  const runNpmStep = (name, npmArgs) =>
    runStep(name, NPM_RUNNER.command, [...NPM_RUNNER.prefixArgs, ...npmArgs]);

  const results = await Promise.all([
    runNpmStep('Backend lint (--quiet)', ['--prefix', 'backend', 'run', 'lint', '--', '--quiet']),
    runNpmStep('Frontend lint (--quiet)', ['--prefix', 'frontend', 'run', 'lint', '--', '--quiet']),
    runNpmStep('Frontend Vite build', ['--prefix', 'frontend', 'run', 'build']),
    runBackendSyntaxCheck(),
    runPythonSyntaxCheck(),
    runStep(`Core offline tests (${CORE_TEST_FILES.length} suites)`, NODE_BIN, ['--test', ...CORE_TEST_FILES]),
  ]);

  let hasFailure = false;
  for (const res of results) {
    const status = res.ok ? 'PASS' : 'FAIL';
    const secs = (res.durationMs / 1000).toFixed(2);
    const extra = res.name.startsWith('Core offline tests') ? ` (${summarizeTestOutput(res.stdout)})` : '';
    console.log(`  [${status}] ${res.name} — ${secs}s${extra}`);
    if (!res.ok) {
      hasFailure = true;
      const details = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
      if (details) console.error(`\n--- ${res.name} output ---\n${details}\n`);
    }
  }

  const totalSecs = ((Date.now() - totalStart) / 1000).toFixed(2);
  console.log(`\n[check:all] ${hasFailure ? 'FAILED' : 'ALL GATES PASSED'} in ${totalSecs}s\n`);
  process.exit(hasFailure ? 1 : 0);
}

main().catch((err) => {
  console.error('[check:all] Unexpected error:', err);
  process.exit(1);
});
