const assert = require('node:assert/strict');
const test = require('node:test');
const {
  clearStepProgressForTesting,
  emitStepProgress,
  events,
  getStepProgressSnapshot,
} = require('../utils/stepProgressEvents');

test('step progress updates emit lightweight SSE deltas and retain scoped snapshots', () => {
  clearStepProgressForTesting();
  const received = [];
  const listener = (event) => received.push(event);
  events.on('step_progress', listener);
  try {
    assert.equal(emitStepProgress({
      seriesId: 'series_1',
      episodeId: 'ep_10',
      step: 'tts',
      status: 'running',
      stage: 'synthesizing',
      progress: 42,
      current: 42,
      total: 100,
      message: 'Generating voice',
    }), true);
    assert.equal(received.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(received[0])) < 256);
    assert.deepEqual(getStepProgressSnapshot({ seriesId: 'series_1', episodeId: 'ep_10' }), [received[0]]);
    assert.deepEqual(getStepProgressSnapshot({ seriesId: 'other' }), []);
  } finally {
    events.off('step_progress', listener);
    clearStepProgressForTesting();
  }
});
