const os = require('os');

function getSafeThreads() {
  return Math.max(2, os.cpus().length - 2);
}

function applyBelowNormalPriority(child) {
  if (!child || !Number.isInteger(child.pid)) return false;
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch (_) {
    return false;
  }
}

function buildWorkerEnv(baseEnv = process.env) {
  const safeThreads = String(getSafeThreads());
  return {
    ...baseEnv,
    OMP_NUM_THREADS: safeThreads,
    MKL_NUM_THREADS: safeThreads,
    OPENBLAS_NUM_THREADS: safeThreads,
  };
}

module.exports = {
  getSafeThreads,
  applyBelowNormalPriority,
  buildWorkerEnv,
};
