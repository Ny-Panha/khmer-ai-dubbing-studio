'use strict';

const { spawn } = require('node:child_process');

// Use the locally installed Python package's CLI, without a shell.
// A timeout kills the child and waits for close before releasing the TTS slot.
function runPythonEdgeTts({ text, voiceId, rate = '+0%', pitch = '+0Hz', outputPath, timeoutMs = 14000 },
  { spawnProcess = spawn, executable = process.env.EDGE_TTS_EXECUTABLE || 'edge-tts', setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  return new Promise((resolve, reject) => {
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
      if (err) reject(err); else resolve(outputPath);
    };
    child.stderr?.on('data', data => { stderr = (stderr + String(data)).slice(-8192); });
    child.once('error', err => {
      if (err.code === 'ENOENT') {
        finish(Object.assign(new Error('Python edge-tts not found. Install with pip install -U edge-tts and restart the backend.'), { code: 'TTS_PYTHON_MISSING' }));
      } else if (!timedOut) finish(err);
    });
    child.once('close', code => {
      if (timedOut) return finish(Object.assign(new Error('Python Edge TTS timed out'), { code: 'TTS_TIMEOUT', status: 504 }));
      if (code === 0) return finish();
      const limited = /\b429\b|too many requests|rate limit/i.test(stderr);
      const err = new Error(limited ? 'Python Edge TTS returned 429' : 'Python Edge TTS failed (exit ' + code + ')' + (stderr ? ': ' + stderr.trim().split('\n').at(-1).slice(0, 300) : ''));
      if (limited) err.status = 429;
      finish(err);
    });
    timer = setTimer(() => { timedOut = true; child.kill(); }, timeoutMs);
  });
}
module.exports = { runPythonEdgeTts };
