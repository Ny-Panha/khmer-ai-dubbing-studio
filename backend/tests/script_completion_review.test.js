const test = require('node:test');
const assert = require('node:assert/strict');
const { scriptCompletionDetails } = require('../services/pipeline/scriptReview');
const { buildEpisodeSummary } = require('../services/episode/episodeSummary');

const segments = [
  { id: 1, uncertainTiming: true, voiceOverride: 'custom', userOverridden: true },
  { id: 2, speakerReviewNeeded: true },
  { id: 3, uncertainTiming: true, speakerReviewNeeded: true },
  { id: 4 },
].map((s, index) => Object.freeze({ ...s, startSec: index, endSec: index + 1, khmerText: 'សួស្តី' }));

test('Finished script counts unique flagged cues without editing manual choices or changing terminal states', () => {
  const details = scriptCompletionDetails('completed', segments);
  assert.equal(details.completedWithReview, true);
  assert.deepEqual(details.reviewSummary, { count: 3, timing: 2, speaker: 2 });
  assert.match(details.message, /Completed with Review/);
  assert.equal(segments[0].voiceOverride, 'custom');
  assert.deepEqual(scriptCompletionDetails('completed', [segments[3]]), {});
  for (const status of ['failed', 'partial', 'review_needed', 'running', 'cancelled']) {
    assert.deepEqual(scriptCompletionDetails(status, segments), {});
  }
});

test('Episode summary recomputes advisory counts from current flags after corrections', () => {
  const ep = { id: 'fixture', status: 'translated', scriptData: { segments } };
  const summary = buildEpisodeSummary(ep);
  assert.deepEqual(summary.summaryStats.reviewSummary, { count: 3, timing: 2, speaker: 2 });
  assert.equal(summary.status, 'translated');
  const corrected = segments.map(c => ({ ...c, uncertainTiming: false, speakerReviewNeeded: false }));
  const updated = buildEpisodeSummary({ ...ep, scriptData: { segments: corrected, reviewSummary: summary.summaryStats.reviewSummary } });
  assert.equal(updated.summaryStats.reviewSummary.count, 0);
});

test('List and stream serializer retains advisory metadata while preserving status, progress and errors', t => {
  const pipeline = require('../services/pipeline');
  const jobs = [
    { jobId: 'a', status: 'completed', progress: 100, finalResult: {
      status: 'completed', success: true, ...scriptCompletionDetails('completed', segments), segments,
    } },
    { jobId: 'b', status: 'failed', progress: 61, error: 'original failure' },
    { jobId: 'c', status: 'review_needed', progress: 99, stageMessage: 'missing translation' },
  ];
  t.mock.method(pipeline, 'getAllJobs', () => jobs);
  const router = require('../routes/jobRoutes');
  const list = router.stack.find(layer => layer.route?.path === '/' && layer.route.methods.get);
  let response;
  list.route.stack[0].handle({ query: {} }, { json: payload => { response = payload; } });
  const [done, failed, incomplete] = response.jobs;
  assert.equal(done.status, 'completed');
  assert.equal(done.progress, 100);
  assert.equal(done.finalResult.completedWithReview, true);
  assert.equal(done.finalResult.reviewSummary.count, 3);
  assert.equal(done.finalResult.segments, undefined);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'original failure');
  assert.equal(failed.progress, 61);
  assert.equal(incomplete.status, 'review_needed');
  assert.equal(incomplete.progress, 99);
  assert.equal(incomplete.stageMessage, 'missing translation');
});
