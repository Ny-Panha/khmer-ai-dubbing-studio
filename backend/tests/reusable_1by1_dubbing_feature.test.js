const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FRONTEND_SRC = path.resolve(__dirname, '..', '..', 'frontend', 'src');

function read(...parts) {
  return fs.readFileSync(path.join(...parts), 'utf-8');
}

test('Step 1: DubbingRunnerContext keeps ordinary steps sequential and bounds voice and Auto-Fit workers', () => {
  const ctx = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx');
  assert.match(ctx, /export\s+function\s+DubbingRunnerProvider/);
  assert.match(ctx, /runSingleTranslate/);
  assert.match(ctx, /runSingleVoice/);
  assert.match(ctx, /runSingleCleanBgm/);
  assert.match(ctx, /runSingleEpisodeAll3/);
  assert.match(ctx, /runSequentialStep/);
  assert.match(ctx, /stopStep/);
  // Only voice and Auto-Fit use worker pools; the remaining steps stay sequential.
  assert.match(ctx, /const\s+usesWorkers\s*=\s*stepType\s*===\s*'voice'\s*\|\|\s*stepType\s*===\s*'autofit'/);
  assert.match(ctx, /for\s*\(\s*let\s+idx\s*=\s*usesWorkers\s*\?\s*queue\.length\s*:\s*0;\s*idx\s*<\s*queue\.length;\s*idx\+\+\s*\)/);
  assert.match(ctx, /await\s+runSingleTranslate/);
  assert.match(ctx, /await\s+runSingleVoice/);
  assert.match(ctx, /await\s+runSingleCleanBgm/);
  assert.match(ctx, /await\s+runSingleEpisodeAll3/);
  assert.match(ctx, /resolveEpisodeConcurrency\(stepType,\s*effectivePoolOptions\)/);
  assert.match(ctx, /createDynamicEpisodePool\(/);
  assert.match(ctx, /entry\.activeEpIds\.add\(currentEp\.id\)/);
  assert.match(ctx, /for\s*\(const episodeId of voiceEpisodeIds\)/);
  // Auto-target behavior is non-blocking; informational status messages are allowed.
  assert.doesNotMatch(ctx, /window\.(?:confirm|alert)\s*\(/);
});

test('Batch single-episode runners leave aggregate status ownership to the batch coordinator', () => {
  const ctx = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx');
  const runners = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'singleEpisodeRunners.js');
  assert.match(ctx, /const stepExecCtx = \{ \.\.\.originExecCtx, jobToken: token, isBatchRun: true \}/);
  for (const step of ['translate', 'repair', 'voice', 'clean_bgm', 'autofit', 'compact']) {
    assert.match(
      runners,
      new RegExp(`if \\(!isBatchRun\\) \\{\\s*updateRunnerState\\('${step}'`),
      `${step} single-episode cleanup must not idle a batch runner`
    );
  }
});

test('Step 1a: voice and Auto-Fit concurrency limits and active-card progress are correctly wired', async () => {
  const { pathToFileURL } = require('node:url');
  const {
    resolveEpisodeConcurrency,
    VOICE_BATCH_EPISODE_CONCURRENCY,
    AUTOFIT_BATCH_EPISODE_CONCURRENCY,
  } =
    await import(pathToFileURL(path.resolve(FRONTEND_SRC, 'features', 'dubbing-runner', 'dubbingExecutionAdapter.js')).href);
  assert.equal(VOICE_BATCH_EPISODE_CONCURRENCY, 3);
  assert.equal(resolveEpisodeConcurrency('voice'), 3);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 1 }), 1);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 4 }), 4);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 6 }), 6);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 99 }), 6);
  assert.equal(resolveEpisodeConcurrency('voice', { episodeConcurrency: 0 }), 1);
  assert.equal(AUTOFIT_BATCH_EPISODE_CONCURRENCY, 3);
  assert.equal(resolveEpisodeConcurrency('autofit'), 3);
  assert.equal(resolveEpisodeConcurrency('autofit', { episodeConcurrency: 1 }), 1);
  assert.equal(resolveEpisodeConcurrency('autofit', { episodeConcurrency: 3 }), 3);
  assert.equal(resolveEpisodeConcurrency('autofit', { episodeConcurrency: 6 }), 6);
  assert.equal(resolveEpisodeConcurrency('autofit', { episodeConcurrency: 99 }), 6);
  assert.equal(resolveEpisodeConcurrency('translate', { episodeConcurrency: 3 }), 1);
  assert.equal(resolveEpisodeConcurrency('all3', { episodeConcurrency: 3 }), 1);

  const ctx = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx');
  const card = read(FRONTEND_SRC, 'components', 'dashboard', 'BatchEpisodeCard.jsx');
  assert.match(ctx, /trackedJob\.activeEpIds instanceof Set/);
  assert.match(ctx, /activeEpIds: \[\.\.\.activeEpIds\]/);
  assert.match(card, /runnerStates\?\.autofit\?\.activeEpIds\?\.includes\(ep\.id\)/);
  assert.match(card, /runnerStates\?\.voice\?\.activeEpIds\?\.includes\(ep\.id\)/);
});

test('Step 1b: useDubbingFeature hook exports runner states and step triggers', () => {
  const hook = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'useDubbingFeature.js');
  assert.match(hook, /export\s+function\s+useDubbingFeature/);
  assert.match(hook, /runnerStates/);
  assert.match(hook, /runSequentialStep/);
  assert.match(hook, /stopStep/);
  assert.match(hook, /stats/);
});

test('Step 2: DubbingStepCardsBar renders 3 cards with live progress and Run 1-by-1 / Stop controls', () => {
  const bar = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingStepCardsBar.jsx');
  assert.match(bar, /export\s+default\s+function\s+DubbingStepCardsBar/);
  assert.match(bar, /data-testid="batch-step-status-rows"/);
  assert.match(bar, /data-testid="step-row-translate"/);
  assert.match(bar, /data-testid="step2-status-badge"/);
  assert.match(bar, /data-testid="step-row-tts"/);
  assert.match(bar, /data-testid="step3-status-badge"/);
  assert.match(bar, /data-testid="step-row-demucs"/);
  assert.match(bar, /data-testid="step4-status-badge"/);
  assert.match(bar, /Run 1-by-1/);
  assert.match(bar, /Stop/);
  assert.match(bar, /runSequentialStep\('translate'/);
  assert.match(bar, /runSequentialStep\('voice'/);
  assert.match(bar, /runSequentialStep\('clean_bgm'/);
});

test('Step 2b: DubbingStepButton provides universal multi-variant button with live progress and stop toggle', () => {
  const btn = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingStepButton.jsx');
  assert.match(btn, /export\s+default\s+function\s+DubbingStepButton/);
  assert.match(btn, /runSequentialStep/);
  assert.match(btn, /runSingleTranslate/);
  assert.match(btn, /runSingleVoice/);
  assert.match(btn, /runSingleCleanBgm/);
  assert.match(btn, /runSingleEpisodeAll3/);
  assert.match(btn, /stopStep/);
  assert.match(btn, /btn-tactile/);
});

test('Step 2c: index.js barrel exports all feature elements cleanly', () => {
  const index = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'index.js');
  assert.match(index, /DubbingRunnerProvider/);
  assert.match(index, /useDubbingFeature/);
  assert.match(index, /DubbingStepCardsBar/);
  assert.match(index, /DubbingStepButton/);
});

test('Step 3: App.jsx wraps the application tree with DubbingRunnerProvider', () => {
  const app = read(FRONTEND_SRC, 'App.jsx');
  assert.match(app, /DubbingRunnerProvider/);
  assert.match(app, /<DubbingRunnerProvider/);
});

test('Step 3b: GeminiRouteModal integrates DubbingStepCardsBar for unified 1-by-1 runner', () => {
  const modal =
    read(FRONTEND_SRC, 'components', 'dashboard', 'GeminiRouteModal.jsx') +
    '\n' +
    read(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchControlSidebar.jsx') +
    '\n' +
    read(FRONTEND_SRC, 'components', 'dashboard', 'BatchEpisodeCard.jsx');
  assert.match(modal, /import\s+.*DubbingStepCardsBar.*from\s+['"](?:\.\.\/){2,3}features\/dubbing-runner['"]/);
  assert.match(modal, /<DubbingStepCardsBar/);
});

test('Step 3c: EpisodesTab, DubbingModeTab, and VoiceSettings integrate the dubbing-runner feature', () => {
  const epTab = read(FRONTEND_SRC, 'components', 'media', 'EpisodesTab.jsx');
  assert.match(epTab, /DubbingStepButton/);

  const dubTab = read(FRONTEND_SRC, 'components', 'media', 'DubbingModeTab.jsx');
  assert.match(dubTab, /DubbingStepButton/);

  const voiceTab = read(FRONTEND_SRC, 'components', 'voice', 'VoiceSettings.jsx');
  assert.match(voiceTab, /DubbingStepButton/);
});

test('Step 4: api.js provides unified Demucs vocal separation endpoints', () => {
  const api = read(FRONTEND_SRC, 'services', 'api.js');
  assert.match(api, /export\s+async\s+function\s+separateAudioApi/);
  assert.match(api, /export\s+async\s+function\s+getSeparationProgressApi/);
  assert.match(api, /export\s+async\s+function\s+getSeparationStatusApi/);
  assert.match(api, /export\s+async\s+function\s+killSeparationApi/);
});

test('Step 5: DubbingRunnerContext exports runnerLiveStats and GeminiRouteModal wires live episode progress & console drawer', () => {
  const ctx = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx');
  assert.match(ctx, /runnerLiveStats/);
  assert.match(ctx, /queuedEpIds/);

  const modal =
    read(FRONTEND_SRC, 'components', 'dashboard', 'GeminiRouteModal.jsx') +
    '\n' +
    read(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'useEpisodeQueueView.js') +
    '\n' +
    read(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchQueueSection.jsx') +
    '\n' +
    read(FRONTEND_SRC, 'components', 'dashboard', 'BatchEpisodeCard.jsx');
  assert.match(modal, /runnerLiveStats/);
  assert.match(modal, /isCurrentDemucsRunnerEp/);
  assert.match(modal, /isCurrentVoiceRunnerEp/);
  assert.match(modal, /isRunnerTranslateActive/);
});

test('Step 6: Auto Compact step card, modal, and sequential runner integration', () => {
  const bar = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingStepCardsBar.jsx');
  assert.match(bar, /data-testid="step-row-compact"/);
  assert.match(bar, /data-testid="btn-open-compact-modal"/);
  assert.match(bar, /data-testid="step-compact-status-badge"/);
  assert.match(bar, /data-testid="modal-dubbing-compact-confirm"/);
  assert.match(bar, /data-testid="btn-confirm-compact-now-batch"/);
  assert.match(bar, /បម្លែងគ្រប់ Script ជា «ខ្លីចំអត្ថន័យ» \(Auto Compact\)/);

  const ctx = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx');
  assert.match(ctx, /runSingleAutoCompact/);
  assert.match(ctx, /stepType === 'compact'/);

  const runners = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'singleEpisodeRunners.js');
  assert.match(runners, /export\s+async\s+function\s+runSingleAutoCompact/);
  assert.match(runners, /retranslateAllSegmentsApi/);

  const focusBar = read(FRONTEND_SRC, 'components', 'dashboard', 'BatchStageFocusBar.jsx');
  assert.match(focusBar, /data-testid="top-btn-auto-compact"/);
});

test('Step 6b: EpisodeCompactProgressCard and BatchEpisodeCard stage UI integration', () => {
  const compactCard = read(FRONTEND_SRC, 'components', 'dashboard', 'route-runners', 'EpisodeCompactProgressCard.jsx');
  assert.match(compactCard, /export\s+default\s+function\s+EpisodeCompactProgressCard/);
  assert.match(compactCard, /data-testid=\{`compact-progress-card-\$\{/);
  assert.match(compactCard, /ខ្លីចំអត្ថន័យ/);

  const epCard = read(FRONTEND_SRC, 'components', 'dashboard', 'BatchEpisodeCard.jsx');
  assert.match(epCard, /import\s+EpisodeCompactProgressCard\s+from/);
  assert.match(epCard, /runSingleAutoCompact/);
  assert.match(epCard, /showStageCompact/);
  assert.match(epCard, /isCurrentCompactRunnerEp/);
  assert.match(epCard, /isCompactDone/);

  const modal =
    read(FRONTEND_SRC, 'components', 'dashboard', 'GeminiRouteModal.jsx') +
    '\n' +
    read(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchQueueSection.jsx');
  assert.match(modal, /runSingleAutoCompact=\{runSingleAutoCompact\}/);
});

test('Step 7: Auto-Fit Run 1-by-1 continues across REVIEW_NEEDED and recoverable failures, and halts only on explicit stop', async () => {
  const adapter = await import('../../frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js');
  const { STEP_STATUS, createStepResult, isTransientRunnerError, resolveSequentialStepContinuation } = adapter;

  // 1. Continuation policy for autofit: REVIEW_NEEDED and single-episode failures continue; explicit abort halts
  assert.equal(
    resolveSequentialStepContinuation('autofit', createStepResult({ status: STEP_STATUS.COMPLETED }), false),
    'completed'
  );
  assert.equal(
    resolveSequentialStepContinuation('autofit', createStepResult({ status: STEP_STATUS.REVIEW_NEEDED }), false),
    'continue_review'
  );
  assert.equal(
    resolveSequentialStepContinuation('autofit', createStepResult({ status: STEP_STATUS.FAILED, error: 'Probe error on ep_78' }), false),
    'continue_failed'
  );
  assert.equal(
    resolveSequentialStepContinuation('autofit', createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }), false),
    'abort'
  );
  assert.equal(
    resolveSequentialStepContinuation('autofit', createStepResult({ status: STEP_STATUS.COMPLETED }), true),
    'abort'
  );

  // 2. Simulated 4-episode autofit queue with REVIEW_NEEDED + FAILED continues through all 4; explicit stop halts at ep 2
  const simulatedResults = [
    createStepResult({ status: STEP_STATUS.COMPLETED, count: 10 }),
    createStepResult({ status: STEP_STATUS.REVIEW_NEEDED, reason: 'overrun' }),
    createStepResult({ status: STEP_STATUS.FAILED, error: 'Auto-Fit request timed out after 120s' }),
    createStepResult({ status: STEP_STATUS.COMPLETED, count: 8 }),
  ];
  const visited = [];
  for (let i = 0; i < simulatedResults.length; i++) {
    visited.push(`ep_${78 + i}`);
    const action = resolveSequentialStepContinuation('autofit', simulatedResults[i], false);
    if (action === 'abort' || action === 'halt_failed') break;
  }
  assert.deepEqual(visited, ['ep_78', 'ep_79', 'ep_80', 'ep_81']);

  const visitedWithStop = [];
  for (let i = 0; i < simulatedResults.length; i++) {
    visitedWithStop.push(`ep_${78 + i}`);
    const userStopped = i === 1;
    const action = resolveSequentialStepContinuation('autofit', simulatedResults[i], userStopped);
    if (action === 'abort' || action === 'halt_failed') break;
  }
  assert.deepEqual(visitedWithStop, ['ep_78', 'ep_79']);

  // 3. Transient retry matcher covers timeout / 5xx / network errors
  assert.equal(isTransientRunnerError('Auto-Fit request timed out after 120s'), true);
  assert.equal(isTransientRunnerError('HTTP 504 Gateway Timeout'), true);
  assert.equal(isTransientRunnerError('HTTP 429 RESOURCE_EXHAUSTED'), true);
  assert.equal(isTransientRunnerError('HTTP 503 UNAVAILABLE'), true);
  assert.equal(isTransientRunnerError('HTTP 500 Internal Server Error'), true);
  assert.equal(isTransientRunnerError('Failed to fetch'), true);
  assert.equal(isTransientRunnerError('Invalid request payload'), false);

  const transientTranslateFailure = createStepResult({
    status: STEP_STATUS.FAILED,
    error: 'HTTP 503 UNAVAILABLE',
  });
  assert.equal(
    resolveSequentialStepContinuation('translate', transientTranslateFailure, false, { continueTransientFailure: true }),
    'continue_failed',
    'A transient translate failure after retries must let a multi-episode queue proceed'
  );
  assert.equal(
    resolveSequentialStepContinuation('translate', transientTranslateFailure, false),
    'halt_failed',
    'Single-episode or non-opted-in translation failures must retain the existing halt behavior'
  );

  const visitedTranslateEpisodes = [];
  const failedTranslateEpisodes = [];
  const translateResults = [transientTranslateFailure, createStepResult({ status: STEP_STATUS.COMPLETED })];
  for (let i = 0; i < translateResults.length; i++) {
    visitedTranslateEpisodes.push(`EP${21 + i}`);
    const action = resolveSequentialStepContinuation('translate', translateResults[i], false, {
      continueTransientFailure: i === 0,
    });
    if (action === 'continue_failed') failedTranslateEpisodes.push(`EP${21 + i}`);
    if (action === 'halt_failed' || action === 'abort') break;
  }
  assert.deepEqual(visitedTranslateEpisodes, ['EP21', 'EP22']);
  assert.deepEqual(failedTranslateEpisodes, ['EP21']);

  // 4. Wiring guards: DubbingRunnerContext uses resolveSequentialStepContinuation; singleEpisodeRunners guards post-sync and passes signal
  const ctx = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx');
  assert.match(ctx, /resolveSequentialStepContinuation\(stepType,\s*stepResult,\s*controller\.signal\.aborted/);
  assert.match(ctx, /continuation === 'continue_failed'/);
  assert.match(ctx, /setTimeout\(r,\s*2500 \* \(attempt \+ 1\)\)/, 'Transient retries must wait with increasing backoff');
  assert.match(ctx, /stepType === 'translate' && queue\.length > 1 && isTransientRunnerError\(errMsg\)/);
  assert.match(ctx, /continueTransientFailure:\s*stepType === 'translate' && queue\.length > 1/);
  assert.match(ctx, /failedEpisodeLabels[\s\S]*?failedEpIds\.includes\(ep\.id\)[\s\S]*?join\(', '\)/);

  const runners = read(FRONTEND_SRC, 'features', 'dubbing-runner', 'singleEpisodeRunners.js');
  assert.match(runners, /autoFitSpeechSpeedApi\(\{[\s\S]*?signal,[\s\S]*?\}\)/);
  assert.match(runners, /Auto-fit post-sync warning/);
});

test('Step 8: Clean BGM handles decoded-vs-header audio duration mismatch and continues 1-by-1 across single-episode failures', async () => {
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const { validateDemucsStems } = require('../services/audioSeparationService');
  const adapter = await import('../../frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js');
  const { STEP_STATUS, createStepResult, isSystemicBackendDownError, resolveSequentialStepContinuation } = adapter;

  // 1. validateDemucsStems: synthetic 6.0s WAV stems (>100KB) vs 12.0s container header
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-ep56-stems-'));
  try {
    const vPath = path.join(tmpDir, 'vocals.wav');
    const nvPath = path.join(tmpDir, 'no_vocals.wav');
    const truncPath = path.join(tmpDir, 'truncated.wav');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '6', vPath]);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '6', nvPath]);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '2', truncPath]);

    // Without decodedAudioDuration fallback, 6s vs 12s header fails STEMS_DURATION_MISMATCH_SOURCE
    const mismatchRes = await validateDemucsStems(vPath, nvPath, 12.0);
    assert.equal(mismatchRes.valid, false);
    assert.equal(mismatchRes.reason, 'STEMS_DURATION_MISMATCH_SOURCE');

    // When actual decoded audio stream is 6.0s (e.g. HE-AACv2 PTS gap), valid stems pass
    const alignedRes = await validateDemucsStems(vPath, nvPath, 12.0, { decodedAudioDuration: 6.0 });
    assert.equal(alignedRes.valid, true);

    // Genuinely truncated stems (2.0s vs 12.0s header and 6.0s decoded audio) MUST still fail
    const truncRes = await validateDemucsStems(truncPath, truncPath, 12.0, { decodedAudioDuration: 6.0 });
    assert.equal(truncRes.valid, false);
    assert.equal(truncRes.reason, 'STEMS_DURATION_MISMATCH_SOURCE');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. clean_bgm Run 1-by-1 continuation: continues on single-episode error, halts on Stop or >=3 systemic backend-down errors
  const ep56Fail = createStepResult({
    status: STEP_STATUS.FAILED,
    error: 'Demucs separated stems failed validation: STEMS_DURATION_MISMATCH_SOURCE',
  });
  assert.equal(resolveSequentialStepContinuation('clean_bgm', ep56Fail, false), 'continue_failed');
  assert.equal(resolveSequentialStepContinuation('clean_bgm', ep56Fail, true), 'abort');
  assert.equal(
    resolveSequentialStepContinuation('clean_bgm', ep56Fail, false, { consecutiveBackendDown: 3 }),
    'halt_failed'
  );
  assert.equal(isSystemicBackendDownError('Failed to fetch'), true);
  assert.equal(isSystemicBackendDownError('STEMS_DURATION_MISMATCH_SOURCE'), false);

  // 3. Simulated EP55 -> EP56 (failed) -> EP57 -> EP58 queue processes all 4 episodes
  const cleanQueue = [
    createStepResult({ status: STEP_STATUS.COMPLETED }),
    ep56Fail,
    createStepResult({ status: STEP_STATUS.COMPLETED }),
    createStepResult({ status: STEP_STATUS.COMPLETED }),
  ];
  const visitedClean = [];
  for (let i = 0; i < cleanQueue.length; i++) {
    visitedClean.push(`ep_${55 + i}`);
    const action = resolveSequentialStepContinuation('clean_bgm', cleanQueue[i], false);
    if (action === 'abort' || action === 'halt_failed') break;
  }
  assert.deepEqual(visitedClean, ['ep_55', 'ep_56', 'ep_57', 'ep_58']);

  // 4. Wiring check: demucs_worker.py uses aresample=async=1:first_pts=0
  const workerPy = fs.readFileSync(path.join(__dirname, '..', 'workers', 'demucs_worker.py'), 'utf8');
  assert.match(workerPy, /aresample=async=1:first_pts=0/);
});

test('Step 9: Stage 6 single-line rescue passes explicit FOREIGN_LATIN_LEAK correction so loanwords (Colton/Modal) recover automatically', async () => {
  const {
    generateModeSpecificScript,
    buildSingleLineRescueFeedback,
  } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
  const { validateKhmerTranslationQuality } = require('../utils/translationQuality');

  // 1. Feedback builder explains exact rejection and instructs pure Khmer transliteration
  const qColton = validateKhmerTranslationQuality('ស្អែកល្ងាចទៅសណ្ឋាគារ Colton', '明天晚上去科尔顿大饭店');
  assert.equal(qColton.valid, false);
  assert.equal(qColton.code, 'FOREIGN_LATIN_LEAK');
  const fb = buildSingleLineRescueFeedback(qColton, 'ស្អែកល្ងាចទៅសណ្ឋាគារ Colton');
  assert.match(fb, /CRITICAL RETRY CORRECTION/);
  assert.match(fb, /PURE KHMER SCRIPT/);
  assert.match(fb, /Colton/);

  // 2. End-to-end Stage 6 rescue with single model: attempt 1 returns Latin loanword "Modal",
  //    attempt 2 receives CRITICAL RETRY CORRECTION and returns pure Khmer "ម៉ូដាល់" -> 100% translated (0 review_needed)
  let rescuePromptSeen = '';
  let callCount = 0;
  const mockAiClient = {
    isOpenAI: true,
    models: {
      generateContent: async ({ contents }) => {
        callCount += 1;
        const promptText = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
        if (promptText.includes('CRITICAL RETRY CORRECTION')) {
          rescuePromptSeen = promptText;
          return {
            text: JSON.stringify({
              speaker: 'តួស្រី 1',
              gender: 'female',
              khmerText: 'សាច់ក្រណាត់ម៉ូដាល់នេះទន់ល្អណាស់។',
            }),
          };
        }
        if (promptText.includes('RECOVER SINGLE MISSING KHMER LINE')) {
          return {
            text: JSON.stringify({
              speaker: 'តួស្រី 1',
              gender: 'female',
              khmerText: 'សាច់ក្រណាត់ Modal នេះទន់ណាស់។',
            }),
          };
        }
        return {
          text: JSON.stringify({
            segments: [
              {
                index: 1,
                sourceCueId: 'cue_0_1000_1',
                speaker: 'តួស្រី 1',
                gender: 'female',
                khmerText: 'សួស្តីបងប្រុស។',
              },
              {
                index: 2,
                sourceCueId: 'cue_0_1600_10',
                speaker: 'តួស្រី 1',
                gender: 'female',
                khmerText: 'សាច់ក្រណាត់ Modal នេះទន់ណាស់។',
              },
            ],
          }),
        };
      },
    },
  };

  const res = await generateModeSpecificScript({
    mode: 'dialogue',
    reconciledSegments: [
      {
        id: 1,
        sourceCueId: 'cue_0_1000_1',
        startSec: 1.0,
        endSec: 2.5,
        duration: 1.5,
        chineseText: '你好哥哥',
        speaker: 'តួស្រី 1',
        voiceGender: 'female',
      },
      {
        id: 10,
        sourceCueId: 'cue_0_1600_10',
        startSec: 16.0,
        endSec: 17.6,
        duration: 1.6,
        chineseText: '这种莫代尔的手感软',
        speaker: 'តួស្រី 1',
        voiceGender: 'female',
      },
    ],
    durationSec: 20,
    aiClient: mockAiClient,
    modelName: 'gpt-4o-mini',
    fallbackModels: ['gpt-4o-mini'],
    useTranslationCache: false,
    retryDelayMs: 0,
  });

  assert.ok(callCount >= 3, `Expected batch + rescue attempts, got ${callCount}`);
  assert.match(rescuePromptSeen, /CRITICAL RETRY CORRECTION/);
  assert.equal(res.translationReport.untranslatedCount, 0);
  assert.equal(res.translationReport.oneToOneMappingValid, true);
  assert.equal(res.scriptSegments[1].khmerTranslatedText, 'សាច់ក្រណាត់ម៉ូដាល់នេះទន់ល្អណាស់។');
});

test('Step 10: Reduplicated Pinyin pet names (Can Can), batch retry rejectionReason feedback, and acknowledgment gender sync (EP11/EP22/EP25)', async () => {
  const { pathToFileURL } = require('node:url');
  const { validateKhmerTranslationQuality } = require('../utils/translationQuality');
  const frontendTq = await import(pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js')).href);
  const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
  const { alignAcknowledgmentGenderToSegmentVoice } = require('../services/pipeline/pipelineTailRunner');

  // 1. Reduplicated Chinese pet name "Can Can" (灿灿这是谁啊) passes on BOTH backend & frontend;
  //    distinct English stopwords ("You Can", "She Ran") remain rejected.
  const canCanBe = validateKhmerTranslationQuality('Can Can ហ្នឹងអ្នកណាគេ?', '灿灿这是谁啊');
  const canCanFe = frontendTq.validateKhmerTranslationQuality('Can Can ហ្នឹងអ្នកណាគេ?', '灿灿这是谁啊');
  assert.equal(canCanBe.valid, true);
  assert.equal(canCanFe.valid, true);

  const engBe = validateKhmerTranslationQuality('You Can ហ្នឹងអ្នកណាគេ?', '灿灿这是谁啊');
  const engFe = frontendTq.validateKhmerTranslationQuality('You Can ហ្នឹងអ្នកណាគេ?', '灿灿这是谁啊');
  assert.equal(engBe.valid, false);
  assert.equal(engBe.code, 'FOREIGN_LATIN_LEAK');
  assert.equal(engFe.valid, false);

  // 2. Stage 6 batch auto-retry receives previousAttemptRejectedBecause when Batch 1 outputs "Moments"
  let retrySawRejectionReason = false;
  const mockClient = {
    isOpenAI: true,
    models: {
      generateContent: async ({ contents }) => {
        const promptText = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
        if (promptText.includes('previousAttemptRejectedBecause') && promptText.includes('Moments')) {
          retrySawRejectionReason = true;
          return {
            text: JSON.stringify({
              segments: [
                {
                  index: 2,
                  sourceCueId: 'cue_0_2500_13',
                  speaker: 'តួស្រី 3',
                  gender: 'female',
                  khmerText: 'នេះជាផុសថ្មីក្នុង WeChat របស់ Jiang Wei។',
                },
              ],
            }),
          };
        }
        return {
          text: JSON.stringify({
            segments: [
              {
                index: 1,
                sourceCueId: 'cue_0_1000_1',
                speaker: 'តួស្រី 3',
                gender: 'female',
                khmerText: 'មើលនោះមើល៍!',
              },
              {
                index: 2,
                sourceCueId: 'cue_0_2500_13',
                speaker: 'តួស្រី 3',
                gender: 'female',
                khmerText: 'ហ្នឹងជា Moments ដែល Jiang Wei ទើបនឹងផុស។',
              },
            ],
          }),
        };
      },
    },
  };

  const stage6Res = await generateModeSpecificScript({
    mode: 'dialogue',
    reconciledSegments: [
      { id: 1, sourceCueId: 'cue_0_1000_1', startSec: 1, endSec: 2, duration: 1, chineseText: '你看！', speaker: 'តួស្រី 3', voiceGender: 'female' },
      { id: 13, sourceCueId: 'cue_0_2500_13', startSec: 25, endSec: 27, duration: 2, chineseText: '这是姜薇刚发的朋友圈', speaker: 'តួស្រី 3', voiceGender: 'female' },
    ],
    durationSec: 30,
    aiClient: mockClient,
    modelName: 'gpt-4o-mini',
    fallbackModels: ['gpt-4o-mini'],
    useTranslationCache: false,
    retryDelayMs: 0,
  });
  assert.equal(retrySawRejectionReason, true);
  assert.equal(stage6Res.translationReport.untranslatedCount, 0);
  assert.equal(stage6Res.scriptSegments[1].khmerTranslatedText, 'នេះជាផុសថ្មីក្នុង WeChat របស់ Jiang Wei។');

  // 3. alignAcknowledgmentGenderToSegmentVoice fixes post-sync ACKNOWLEDGMENT_GENDER_MISMATCH (EP11 #11)
  const ep11Segs = [
    {
      id: 11,
      chineseText: '是',
      khmerTranslatedText: 'ចាស។',
      khmerText: 'ចាស។',
      khmer: 'ចាស។',
      speaker: 'តួស្រី 1',
      speakerGender: 'MALE',
      voiceGender: 'male',
      speakerVerified: true,
    },
  ];
  alignAcknowledgmentGenderToSegmentVoice(ep11Segs);
  assert.equal(ep11Segs[0].khmerTranslatedText, 'បាទ។');
  assert.equal(validateKhmerTranslationQuality(ep11Segs[0].khmerTranslatedText, ep11Segs[0].chineseText, ep11Segs[0]).valid, true);
});


