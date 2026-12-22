import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import { fileURLToPath } from 'node:url';
import { batchReviewMessage, completedReviewFields, scriptReview } from './scriptReview.js';
import { createStepResult, resolveSequentialStepContinuation } from './dubbingExecutionAdapter.js';

const summary = { count: 1, timing: 1, speaker: 1 };
const cue = Object.freeze({ id: 1, startSec: 0, endSec: 1, khmerText: 'សួស្តី', chineseText: '你好',
  audioUrl: '/fixture.mp3', finalAudioDuration: 0.8, ttsStatus: 'ready', audioGenerated: true,
  uncertainTiming: true, speakerReviewNeeded: true, voiceOverride: 'manual-voice' });

test('Advisories continue the queue and preserve error, cancel and incomplete outcomes', () => {
  const fields = completedReviewFields({ segments: [cue] });
  assert.deepEqual(fields.reviewSummary, summary);
  assert.equal(fields.completedWithReview, true);
  for (const step of ['translate', 'voice']) {
    const result = createStepResult({ status: 'completed', ...fields });
    assert.ok(result.completed && result.success && !result.reviewNeeded);
    assert.equal(resolveSequentialStepContinuation(step, result), 'completed');
    assert.equal(resolveSequentialStepContinuation(step, createStepResult({ status: 'review_needed' })), 'continue_review');
    assert.equal(resolveSequentialStepContinuation(step, createStepResult({ status: 'failed', error: 'failed' })), 'halt_failed');
    assert.equal(resolveSequentialStepContinuation(step, createStepResult({ status: 'cancelled' })), 'abort');
  }
  const text = batchReviewMessage('1 failed', ['b'], [{ id: 'a', episodeNumber: 1 }, { id: 'b', episodeNumber: 2 }]);
  assert.match(text, /1 failed.*Completed with Review.*EP2/);
  assert.doesNotMatch(text, /EP1/);
  assert.equal(batchReviewMessage('Done', [], []), 'Done');
  assert.equal(cue.voiceOverride, 'manual-voice');
});

test('Corrected hydrated flags take precedence over stale summary data', () => {
  assert.deepEqual(scriptReview(null, summary), summary);
  assert.equal(scriptReview({ segments: [{ ...cue, uncertainTiming: false, speakerReviewNeeded: false }] }, summary), null);
  assert.deepEqual(scriptReview({ segments: [{ uncertainTiming: true }] }), { count: 1, timing: 1, speaker: 0 });
  assert.deepEqual(scriptReview({ segments: [{ speakerReviewNeeded: true }] }), { count: 1, timing: 0, speaker: 1 });
});

async function loadCardRenderer() {
  const cardFile = fileURLToPath(new URL('../../components/dashboard/BatchEpisodeCard.jsx', import.meta.url));
  const { module: { default: Card } } = await runnerImport(cardFile, { configFile: false });
  return (cardStageView, segment, status = 'completed', overrides = {}) => renderToStaticMarkup(React.createElement(Card, {
    ep: { id: 'fixture', episodeNumber: 42, hasVideo: true, status: 'translated', hasAudio: true,
      summaryStats: { reviewSummary: summary }, scriptData: { segments: [segment], hasScript: true } },
    idx: 0, keyThemes: { 1: {} }, keyThemeCount: 1, poolTotalKeys: 1, cardStageView,
    selectedEpIds: new Set(), jobsByEpisodeId: new Map([['fixture', { status }]]),
    isEpisodeFullyDone: () => false, runnerStates: {}, runnerLiveStats: {},
    completedTtsEpIds: new Set(), completedDemucsEpIds: new Set(), ttsLiveStats: {}, demucsLiveStats: {}, ...overrides,
  }));
}

test('Script Fast distinguishes terminal review and stale job progress from a new run', async () => {
  const render = await loadCardRenderer();
  const clean = { ...cue, uncertainTiming: false, speakerReviewNeeded: false };
  for (const stage of ['translate', 'all']) {
    const html = render(stage, clean, 'review_needed');
    assert.match(html, /Review needed/);
    assert.doesNotMatch(html, /Completed with Review/);
  }
  assert.match(render('translate', clean, undefined, {
    jobsByEpisodeId: new Map(),
    ep: { id: 'fixture', status: 'voicing', scriptData: { status: 'review_needed', segments: [clean] } },
  }), /Review needed/);
  const running = render('translate', clean, undefined, {
    jobsByEpisodeId: new Map([['fixture', { status: 'review_needed', progress: 99 }]]),
    runnerStates: { translate: { status: 'running', currentEpId: 'fixture' } },
    runnerLiveStats: { translate: { fixture: { isDone: false, jobId: 'new', percent: 35 } } },
  });
  assert.match(running, /35%/);
  assert.doesNotMatch(running, /Review needed/);
});

test('Batch episode card renders advisory for Script and Voice and clears it after correction', async () => {
  const render = await loadCardRenderer();
  for (const stage of ['translate', 'tts']) {
    assert.match(render(stage, cue), /Completed with Review/);
    assert.doesNotMatch(render(stage, { ...cue, uncertainTiming: false, speakerReviewNeeded: false }), /Completed with Review/);
    for (const status of ['running', 'failed', 'cancelled', 'review_needed', 'partial']) {
      assert.doesNotMatch(render(stage, cue, status), /Completed with Review/);
    }
  }
});

test('Completed progress cards distinguish advisory results from a failed run at the same percent', async () => {
  const load = async name => (await runnerImport(fileURLToPath(
    new URL('../../components/dashboard/route-runners/' + name + '.jsx', import.meta.url)
  ), { configFile: false })).module.default;
  const Translate = await load('EpisodeTranslateProgressCard');
  const Voice = await load('EpisodeTtsProgressCard');
  for (const failed of [true, false]) {
    const status = failed ? 'failed' : 'completed';
    const script = renderToStaticMarkup(React.createElement(Translate, {
      activeJob: { status, progress: 100, finalResult: { reviewSummary: summary } }, isFailed: failed,
    }));
    const voice = renderToStaticMarkup(React.createElement(Voice, {
      ep: { id: 'fixture', scriptData: { segments: [cue] } },
      liveStats: { status, percent: 100, isDone: true, isFailed: failed },
    }));
    for (const html of [script, voice]) {
      assert.equal(html.includes('Completed with Review'), !failed);
      if (failed) assert.match(html, /បរាជ័យ/);
    }
  }
});
