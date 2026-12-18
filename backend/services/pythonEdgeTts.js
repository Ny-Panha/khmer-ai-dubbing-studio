'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { applyBelowNormalPriority } = require('../utils/workerProcessUtils');

const WORKER_SCRIPT = path.resolve(__dirname, '../workers/edge_tts_worker.py');
const PYTHON_EXECUTABLE = process.env.PYTHON_EXECUTABLE || 'python';
const WORKER_IDLE_SHUTDOWN_MS = 300000;
const WORKER_BOOT_TIMEOUT_MS = 7000;
const WORKER_WATCHDOG_GRACE_MS = 1000;

let persistentWorker = null;
let workerUnavailable = false;
let nextReqId = 1;

function createWorkerError(msg) {
  const err = new Error(msg.error || 'Python Edge TTS worker failed');
  if (msg.code) err.code = msg.code;
  if (msg.status) err.status = msg.status;
  return err;
}

function createCancelledError() {
  return Object.assign(new Error('TTS request cancelled'), { code: 'TTS_CANCELLED' });
}

function killWorkerChild(child) {
  if (!child) return;
  try { child.stdin?.removeAllListeners?.('close'); } catch (_) {}
  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.destroy();
    }
  } catch (_) {}
  try { child.kill('SIGKILL'); } catch (_) {
    try { child.kill(); } catch (_) {}
  }
  if (process.platform === 'win32' && Number.isFinite(child.pid) && child.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.unref?.();
    } catch (_) {}
  }
}

function shutdownPersistentWorker() {
  if (!persistentWorker) return;
  const w = persistentWorker;
  persistentWorker = null;
  w.dead = true;
  if (w.idleTimer) {
    clearTimeout(w.idleTimer);
    w.idleTimer = null;
  }
  if (w.bootTimer) {
    clearTimeout(w.bootTimer);
    w.bootTimer = null;
  }
  try { w.rl?.close(); } catch (_) {}
  if (w.pending && w.pending.size > 0) {
    const shutdownErr = Object.assign(new Error('Persistent edge_tts_worker shut down'), { code: 'TTS_WORKER_SHUTDOWN' });
    for (const [, entry] of w.pending) {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener('abort', entry.abort);
      entry.reject(shutdownErr);
    }
    w.pending.clear();
  }
  killWorkerChild(w.child);
}

process.once('exit', () => {
  try { shutdownPersistentWorker(); } catch (_) {}
});

function getOrStartPersistentWorker() {
  if (workerUnavailable || !fs.existsSync(WORKER_SCRIPT)) return null;
  if (persistentWorker && !persistentWorker.dead) return persistentWorker;

  let child;
  try {
    child = spawn(PYTHON_EXECUTABLE, ['-u', WORKER_SCRIPT], {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    applyBelowNormalPriority(child);
  } catch (_) {
    workerUnavailable = true;
    return null;
  }

  const pending = new Map();
  let readyResolve;
  let readyReject;
  let readySettled = false;
  const readyPromise = new Promise((res, rej) => {
    readyResolve = (val) => {
      if (readySettled) return;
      readySettled = true;
      res(val);
    };
    readyReject = (err) => {
      if (readySettled) return;
      readySettled = true;
      rej(err);
    };
  });
  // Prevent unhandledRejection if worker dies before a caller awaits readyPromise
  readyPromise.catch(() => {});

  const state = {
    child,
    rl: null,
    pending,
    ready: false,
    dead: false,
    readyPromise,
    idleTimer: null,
    bootTimer: null,
    stderrTail: '',
    consecutiveTimeouts: 0,
    consecutiveEmptyDrops: 0,
  };

  const resetIdleTimer = () => {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    if (pending.size === 0 && !state.dead) {
      // Keep worker warm during interactive editing (5m), unref'd so Node & tests exit cleanly
      state.idleTimer = setTimeout(() => {
        if (pending.size === 0 && persistentWorker === state) {
          shutdownPersistentWorker();
        }
      }, WORKER_IDLE_SHUTDOWN_MS);
      state.idleTimer.unref?.();
    }
  };
  state.resetIdleTimer = resetIdleTimer;

  const failAll = (err, { kill = false } = {}) => {
    if (state.dead) return;
    state.dead = true;
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    if (state.bootTimer) {
      clearTimeout(state.bootTimer);
      state.bootTimer = null;
    }
    if (persistentWorker === state) persistentWorker = null;
    try { state.rl?.close(); } catch (_) {}
    if (!state.ready) readyReject(err);
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener('abort', entry.abort);
      entry.reject(err);
    }
    pending.clear();
    if (kill) {
      killWorkerChild(child);
    }
  };
  state.recycle = (err) => {
    failAll(err || new Error('Persistent edge_tts_worker recycled'), { kill: true });
  };

  // CRITICAL: Protect against unhandled EPIPE / pipe errors on stdin/stdout/stderr
  // and ALWAYS drain stderr so the 4KB Windows pipe buffer can never deadlock Python.
  child.stdin?.on('error', (err) => {
    failAll(err, { kill: true });
  });
  child.stdout?.on('error', (err) => {
    failAll(err, { kill: true });
  });
  child.stderr?.on('data', (chunk) => {
    state.stderrTail = (state.stderrTail + String(chunk)).slice(-4096);
  });
  child.stderr?.on('error', () => {});

  state.bootTimer = setTimeout(() => {
    if (!state.ready && !state.dead) {
      // Do NOT permanently set workerUnavailable=true on a single slow boot;
      // kill this stuck boot and let future requests respawn cleanly.
      failAll(new Error('Persistent edge_tts_worker boot timed out'), { kill: true });
    }
  }, WORKER_BOOT_TIMEOUT_MS);
  state.bootTimer.unref?.();

  const rl = readline.createInterface({ input: child.stdout });
  state.rl = rl;
  rl.on('error', () => {});
  rl.on('line', (line) => {
    if (!line || !line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; }
    if (!state.ready && typeof msg.ready === 'boolean') {
      if (state.bootTimer) {
        clearTimeout(state.bootTimer);
        state.bootTimer = null;
      }
      if (msg.ready) {
        state.ready = true;
        readyResolve(true);
        resetIdleTimer();
      } else {
        workerUnavailable = true;
        failAll(new Error(msg.error || 'Persistent edge_tts_worker unavailable'), { kill: true });
      }
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.abort);
    if (msg.ok) {
      state.consecutiveTimeouts = 0;
      state.consecutiveEmptyDrops = 0;
      resetIdleTimer();
      entry.resolve(msg.outputPath);
    } else {
      if (msg.code === 'TTS_TIMEOUT') {
        state.consecutiveTimeouts += 1;
        state.consecutiveEmptyDrops = 0;
      } else if (msg.code === 'TTS_EMPTY_STREAM') {
        state.consecutiveEmptyDrops += 1;
        state.consecutiveTimeouts = 0;
      } else {
        state.consecutiveTimeouts = 0;
        state.consecutiveEmptyDrops = 0;
      }
      const err = createWorkerError(msg);
      entry.reject(err);
      // Recycle immediately after a timeout (or 2 consecutive 1006 drops) when idle
      // so the fast reconnect+retry gets a clean socket/session state.
      const shouldRecycle = state.consecutiveTimeouts >= 1 || state.consecutiveEmptyDrops >= 2;
      if (shouldRecycle && pending.size === 0 && persistentWorker === state) {
        state.recycle(err);
      } else {
        resetIdleTimer();
      }
    }
  });

  child.once('error', (err) => {
    if (err.code === 'ENOENT') workerUnavailable = true;
    failAll(err, { kill: true });
  });
  child.once('close', (code) => {
    const tail = state.stderrTail.trim().split('\n').at(-1);
    const detail = tail ? `: ${tail.slice(0, 200)}` : '';
    failAll(new Error(`Persistent edge_tts_worker exited (${code})${detail}`));
  });

  persistentWorker = state;
  return state;
}

async function runViaPersistentWorker({ text, voiceId, rate, pitch, outputPath, timeoutMs, signal }) {
  if (signal?.aborted) throw createCancelledError();
  const worker = getOrStartPersistentWorker();
  if (!worker) return null;
  await worker.readyPromise;
  if (signal?.aborted) throw createCancelledError();
  if (worker.dead || !worker.child.stdin || worker.child.stdin.destroyed || !worker.child.stdin.writable) {
    worker.recycle?.(new Error('Persistent edge_tts_worker stdin not writable'));
    return null;
  }

  return new Promise((resolve, reject) => {
    const id = nextReqId++;
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    // Watchdog fires 1s AFTER Python's internal asyncio.wait_for deadline.
    // If it fires, the Python worker itself failed to reply and is hung/wedged:
    // kill and detach it immediately so the next request spawns a fresh worker.
    const timer = setTimeout(() => {
      if (worker.pending.delete(id)) {
        signal?.removeEventListener('abort', abort);
        const timeoutErr = Object.assign(
          new Error('Python Edge TTS timed out'),
          { code: 'TTS_TIMEOUT', status: 504 }
        );
        worker.recycle(timeoutErr);
        reject(timeoutErr);
      }
    }, timeoutMs + WORKER_WATCHDOG_GRACE_MS);
    const abort = () => {
      if (!worker.pending.delete(id)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      try {
        worker.child.stdin.write(JSON.stringify({ cmd: 'cancel', id }) + '\n', 'utf8');
      } catch (_) {}
      reject(createCancelledError());
      worker.resetIdleTimer();
    };
    worker.pending.set(id, { resolve, reject, timer, signal, abort });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }

    const payloadLine = JSON.stringify({ id, text, voiceId, rate, pitch, outputPath, timeoutMs }) + '\n';
    try {
      worker.child.stdin.write(payloadLine, 'utf8', (writeErr) => {
        if (writeErr && worker.pending.delete(id)) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          worker.recycle(writeErr);
          reject(writeErr);
        }
      });
    } catch (writeErr) {
      if (worker.pending.delete(id)) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        worker.recycle(writeErr);
        reject(writeErr);
      }
    }
  });
}

function runPythonEdgeTtsCli({ text, voiceId, rate = '+0%', pitch = '+0Hz', outputPath, timeoutMs = 7000, signal },
  { spawnProcess = spawn, executable = process.env.EDGE_TTS_EXECUTABLE || 'edge-tts', setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createCancelledError());
      return;
    }
    const args = ['--voice', voiceId, '--rate=' + rate, '--pitch=' + pitch, '--text=' + text, '--write-media', outputPath];
    let child;
    try {
      child = spawnProcess(executable, args, { windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) { reject(err); return; }
    let stderr = '', timedOut = false, settled = false, timer;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err); else resolve(outputPath);
    };
    const onAbort = () => {
      child.kill();
      finish(createCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', data => { stderr = (stderr + String(data)).slice(-8192); });
    child.stderr?.on('error', () => {});
    child.once('error', err => {
      if (err.code === 'ENOENT') {
        finish(Object.assign(new Error('Python edge-tts not found. Install with pip install -U edge-tts and restart the backend.'), { code: 'TTS_PYTHON_MISSING' }));
      } else if (!timedOut) finish(err);
    });
    child.once('close', code => {
      if (timedOut) return finish(Object.assign(new Error('Python Edge TTS timed out'), { code: 'TTS_TIMEOUT', status: 504 }));
      if (code === 0) return finish();
      const isClosedBeforeAudio = /ConnectionClosedBeforeAudio|IncompleteAudio|NoAudioReceived|close code 1006/i.test(stderr);
      const limited = /\b429\b|too many requests/i.test(stderr) || (!isClosedBeforeAudio && /rate limit/i.test(stderr));
      const err = new Error(
        limited
          ? 'Python Edge TTS returned 429'
          : (isClosedBeforeAudio
            ? 'Python Edge TTS connection closed before audio (1006)'
            : 'Python Edge TTS failed (exit ' + code + ')' + (stderr ? ': ' + stderr.trim().split('\n').at(-1).slice(0, 300) : ''))
      );
      if (limited) err.status = 429;
      if (isClosedBeforeAudio) err.code = 'TTS_EMPTY_STREAM';
      finish(err);
    });
    timer = setTimer(() => { timedOut = true; child.kill(); }, timeoutMs);
  });
}

// Use persistent Python worker when available (zero cold-start overhead) and
// respawn once on broken pipe/crash before falling back to the edge-tts CLI.
function runPythonEdgeTts(params, deps = {}) {
  const hasCustomDeps = Boolean(
    deps && (deps.spawnProcess || deps.executable || deps.setTimer || deps.clearTimer)
  );
  if (params.signal?.aborted) return Promise.reject(createCancelledError());
  if (hasCustomDeps || process.env.EDGE_TTS_USE_WORKER === '0' || workerUnavailable) {
    return runPythonEdgeTtsCli(params, deps);
  }
  const { text, voiceId, rate = '+0%', pitch = '+0Hz', outputPath, timeoutMs = 7000, signal } = params;
  const startedAt = Date.now();
  const getRemainingTimeoutMs = () => Math.max(2500, Math.min(timeoutMs, timeoutMs - (Date.now() - startedAt)));
  const isTerminalWorkerError = (err) => Boolean(
    err && (err.code === 'TTS_TIMEOUT' || err.code === 'TTS_EMPTY_STREAM' || err.code === 'TTS_CANCELLED' || Number(err.status) === 429)
  );
  return runViaPersistentWorker({ text, voiceId, rate, pitch, outputPath, timeoutMs, signal }).then(
    (res) => (res ? res : runPythonEdgeTtsCli({ ...params, timeoutMs: getRemainingTimeoutMs() }, deps)),
    (err) => {
      if (isTerminalWorkerError(err)) throw err;
      // Worker pipe/exit error (e.g. EPIPE on dead worker) -> respawn fresh worker once within remaining budget
      const retryTimeoutMs = getRemainingTimeoutMs();
      if (!workerUnavailable) {
        return runViaPersistentWorker({ text, voiceId, rate, pitch, outputPath, timeoutMs: retryTimeoutMs, signal }).then(
          (res) => (res ? res : runPythonEdgeTtsCli({ ...params, timeoutMs: getRemainingTimeoutMs() }, deps)),
          (retryErr) => {
            if (isTerminalWorkerError(retryErr)) throw retryErr;
            return runPythonEdgeTtsCli({ ...params, timeoutMs: getRemainingTimeoutMs() }, deps);
          }
        );
      }
      return runPythonEdgeTtsCli({ ...params, timeoutMs: retryTimeoutMs }, deps);
    }
  );
}

function warmPersistentWorker() {
  try {
    return Boolean(getOrStartPersistentWorker());
  } catch (_err) {
    return false;
  }
}

module.exports = { runPythonEdgeTts, shutdownPersistentWorker, warmPersistentWorker, _killWorkerChild: killWorkerChild };
