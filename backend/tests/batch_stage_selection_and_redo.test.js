'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const FRONTEND_SRC = path.join(ROOT_DIR, 'frontend', 'src');
const HELPER_URL = pathToFileURL(
  path.join(FRONTEND_SRC, 'features', 'gemini-route', 'utils', 'batchStageSelection.js')
).href;
const SELECTION_LOCK_URL = pathToFileURL(
  path.join(FRONTEND_SRC, 'features', 'gemini-route', 'utils', 'stageSelectionLock.js')
).href;

function buildDemucsFixtureFields(num, hasDemucsTurbo, hasDemucsFight) {
  const presets = [];
  const artifacts = {};
  if (hasDemucsTurbo) {
    presets.push('turbo');
    artifacts.turbo = { bgmAudioUrl: `/uploads/ep_${num}_turbo.wav`, separationPreset: 'turbo' };
  }
  if (hasDemucsFight) {
    presets.push('fight_sfx');
    artifacts.fight_sfx = { bgmAudioUrl: `/uploads/ep_${num}_fight.wav`, separationPreset: 'fight_sfx' };
  }
  const primaryPreset = hasDemucsTurbo ? 'turbo' : (hasDemucsFight ? 'fight_sfx' : undefined);
  const bgmAudioUrl = primaryPreset ? artifacts[primaryPreset].bgmAudioUrl : null;
  return {
    hasDemucs: presets.length > 0,
    isDemucsDone: presets.length > 0,
    separationPreset: primaryPreset,
    separationPresetsReady: presets,
    separationArtifacts: artifacts,
    bgmAudioUrl,
  };
}

function buildScriptFixtureFields(num, { hasScript, textBroken, ocrOnly, hasAudio, hasAutoFit }) {
  if (!hasScript) return null;
  const khmer = textBroken ? '' : 'សួស្តី';
  const needsAutoFit = Boolean(hasAudio && !hasAutoFit);
  return {
    segments: [
      {
        id: `seg_${num}_1`,
        startSec: 0,
        endSec: 2,
        originalChineseText: '你好',
        khmerText: khmer,
        khmer,
        audioUrl: hasAudio ? `/uploads/ep_${num}_seg1.mp3` : null,
        finalAudioDuration: hasAudio ? (needsAutoFit ? 2.6 : 1.5) : undefined,
        audioOverrun: needsAutoFit,
        overflowSec: needsAutoFit ? 0.6 : 0,
      },
    ],
    autoFitted: Boolean(hasAutoFit),
    autoFitVersion: hasAutoFit ? 'v3_natural_ripple' : undefined,
    ocrOnly: Boolean(ocrOnly),
    generationMode: ocrOnly ? 'ocr_only' : 'fast_ocr',
  };
}

function makeEpisode(num, state = {}) {
  const hasScript = Boolean(state.hasScript);
  const hasAudio = Boolean(state.hasAudio);
  const hasAutoFit = Boolean(state.hasAutoFit);
  const ocrOnly = Boolean(state.ocrOnly);

  return {
    id: `ep_${num}`,
    episodeNumber: num,
    title: `ភាគទី ${num}`,
    hasVideo: true,
    video: { videoPath: `/uploads/ep_${num}.mp4` },
    scriptData: buildScriptFixtureFields(num, {
      hasScript,
      textBroken: Boolean(state.textBroken),
      ocrOnly,
      hasAudio,
      hasAutoFit,
    }),
    generationMode: ocrOnly ? 'ocr_only' : 'fast_ocr',
    audioGenerated: hasAudio,
    hasAudio,
    fullAudioUrl: hasAudio ? `/uploads/ep_${num}_master.mp3` : null,
    audioOutdated: Boolean(state.audioOutdated),
    autoFitted: hasAutoFit,
    autoFitVersion: hasAutoFit ? 'v3_natural_ripple' : undefined,
    ...buildDemucsFixtureFields(num, Boolean(state.hasDemucsTurbo), Boolean(state.hasDemucsFight)),
  };
}

function buildEpisodeSeries(total, stateForIndex) {
  return Array.from({ length: total }, (_, idx) => makeEpisode(idx + 1, stateForIndex(idx)));
}

const FIVE_TABS = [
  { alias: 'all', canonical: 'all', stepType: 'all3' },
  { alias: 'script', canonical: 'translate', stepType: 'translate' },
  { alias: 'voice', canonical: 'tts', stepType: 'voice' },
  { alias: 'autofit', canonical: 'autofit', stepType: 'autofit' },
  { alias: 'bgm', canonical: 'demucs', stepType: 'clean_bgm' },
];

test('1. All 5 tabs at 100% done (57/57): All & Done select 57/57, Pending selects 0, Redo dispatches all 57 with force=true', async () => {
  const mod = await import(HELPER_URL);
  const episodes = buildEpisodeSeries(57, () => ({
    hasScript: true,
    hasAudio: true,
    hasAutoFit: true,
    hasDemucsTurbo: true,
  }));
  const ctx = { separationPreset: 'turbo' };

  for (const tab of FIVE_TABS) {
    assert.equal(mod.normalizeBatchStageKey(tab.alias), tab.canonical);
    const summary = mod.computeUnifiedStageSummary(episodes, tab.alias, ctx);
    assert.equal(summary.total, 57, `${tab.alias}: total should be 57`);
    assert.equal(summary.done, 57, `${tab.alias}: done should be 57`);
    assert.equal(summary.todo, 0, `${tab.alias}: todo should be 0`);

    // Filter transitions sync selection accurately
    const allTransition = mod.buildStageFilterTransition({ episodes, stageKey: tab.alias, targetFilter: 'all', ctx });
    assert.equal(allTransition.stageStatusFilter, 'all');
    assert.equal(allTransition.selectedIds.size, 57, `${tab.alias}: clicking ទាំងអស់ selects all 57`);

    const doneTransition = mod.buildStageFilterTransition({ episodes, stageKey: tab.alias, targetFilter: 'done', ctx });
    assert.equal(doneTransition.stageStatusFilter, 'done');
    assert.equal(doneTransition.selectedIds.size, 57, `${tab.alias}: clicking បានធ្វើ selects all 57`);

    const todoTransition = mod.buildStageFilterTransition({ episodes, stageKey: tab.alias, targetFilter: 'todo', ctx });
    assert.equal(todoTransition.stageStatusFilter, 'todo');
    assert.equal(todoTransition.selectedIds.size, 0, `${tab.alias}: clicking មិនទាន់ធ្វើ selects 0 when 100% done`);

    // Explicit Select All (for Redo) & Select Done select all 57; Clear selects 0
    assert.equal(mod.computeSelectionForStageMode(episodes, tab.alias, 'all', ctx).size, 57);
    assert.equal(mod.computeSelectionForStageMode(episodes, tab.alias, 'done', ctx).size, 57);
    assert.equal(mod.computeSelectionForStageMode(episodes, tab.alias, 'todo', ctx).size, 0);
    assert.equal(mod.computeSelectionForStageMode(episodes, tab.alias, 'none', ctx).size, 0);

    // Normal Run strictly skips completed episodes (0 pending)
    const allPlan = mod.resolveStageActionTargets({
      episodes,
      stageKey: tab.alias,
      selectedEpIds: allTransition.selectedIds,
      ctx,
    });
    assert.equal(allPlan.runPendingTargets.length, 0, `${tab.alias}: normal Run must not re-run done episodes`);
    assert.equal(allPlan.canRedo, true, `${tab.alias}: Redo must be enabled when 57 done episodes are selected`);

    // Redo dispatch from both 'all' and 'done' selections targets all 57 completed episodes with force=true
    for (const selectedSet of [allTransition.selectedIds, doneTransition.selectedIds]) {
      const dispatch = mod.buildStageRedoDispatch({
        episodes,
        stageKey: tab.alias,
        selectedEpIds: selectedSet,
        separationPreset: 'turbo',
        ctx,
      });
      assert.ok(dispatch, `${tab.alias}: Redo dispatch must succeed when 57 episodes selected`);
      assert.equal(dispatch.stepType, tab.stepType);
      assert.equal(dispatch.episodes.length, 57);
      assert.equal(dispatch.counts.done, 57);
      assert.equal(dispatch.options.force, true);
      assert.equal(dispatch.options.forceRegen, true);
      assert.equal(dispatch.options.confirmed, true);
    }

    // With 0 selected (e.g. after Clear or Pending=0), Redo is cleanly disabled (returns null)
    const emptyDispatch = mod.buildStageRedoDispatch({
      episodes,
      stageKey: tab.alias,
      selectedEpIds: new Set(),
      separationPreset: 'turbo',
      ctx,
    });
    assert.equal(emptyDispatch, null, `${tab.alias}: Redo must not silently run all episodes when 0 selected`);
  }
});

test('2. All 5 tabs partially done (30 done / 27 pending): Pending, Done, and All-for-Redo behave uniformly without dropping done episodes', async () => {
  const mod = await import(HELPER_URL);
  const ctx = { separationPreset: 'turbo' };

  const seriesByTab = {
    all: buildEpisodeSeries(57, (i) => ({
      hasScript: true,
      hasAudio: i < 30,
      hasAutoFit: i < 30,
      hasDemucsTurbo: i < 30,
    })),
    script: buildEpisodeSeries(57, (i) => ({
      hasScript: i < 30,
    })),
    voice: buildEpisodeSeries(57, (i) => ({
      hasScript: true,
      hasAudio: i < 30,
    })),
    autofit: buildEpisodeSeries(57, (i) => ({
      hasScript: true,
      hasAudio: true,
      hasAutoFit: i < 30,
    })),
    bgm: buildEpisodeSeries(57, (i) => ({
      hasScript: true,
      hasAudio: true,
      hasDemucsTurbo: i < 30,
    })),
  };

  for (const tab of FIVE_TABS) {
    const episodes = seriesByTab[tab.alias];
    const summary = mod.computeUnifiedStageSummary(episodes, tab.alias, ctx);
    assert.equal(summary.total, 57);
    assert.equal(summary.done, 30, `${tab.alias}: expected 30 done`);
    assert.equal(summary.todo, 27, `${tab.alias}: expected 27 pending`);

    // Visible entries match each filter cleanly
    assert.equal(mod.filterUnifiedVisibleEpisodes(episodes, { stageKey: tab.alias, statusFilter: 'all', ctx }).length, 57);
    assert.equal(mod.filterUnifiedVisibleEpisodes(episodes, { stageKey: tab.alias, statusFilter: 'done', ctx }).length, 30);
    assert.equal(mod.filterUnifiedVisibleEpisodes(episodes, { stageKey: tab.alias, statusFilter: 'todo', ctx }).length, 27);

    // Pending selection: 27 IDs (ep_31..ep_57)
    const pendingSet = mod.computeSelectionForStageMode(episodes, tab.alias, 'todo', ctx);
    assert.equal(pendingSet.size, 27);
    assert.equal(pendingSet.has('ep_1'), false);
    assert.equal(pendingSet.has('ep_31'), true);

    // Done selection: 30 IDs (ep_1..ep_30) -> Redo dispatches all 30 completed episodes
    const doneSet = mod.computeSelectionForStageMode(episodes, tab.alias, 'done', ctx);
    assert.equal(doneSet.size, 30);
    assert.equal(doneSet.has('ep_1'), true);
    assert.equal(doneSet.has('ep_31'), false);

    const doneRedo = mod.buildStageRedoDispatch({
      episodes,
      stageKey: tab.alias,
      selectedEpIds: doneSet,
      separationPreset: 'turbo',
      ctx,
    });
    assert.equal(doneRedo.episodes.length, 30, `${tab.alias}: Redo on Done selection must dispatch all 30 done episodes`);
    assert.equal(doneRedo.counts.done, 30);
    assert.equal(doneRedo.options.force, true);

    // All-for-Redo selection: all 57 IDs -> Normal Run hits ONLY 27 pending; Redo hits ALL 57 (including 30 done!)
    const allSet = mod.computeSelectionForStageMode(episodes, tab.alias, 'all', ctx);
    assert.equal(allSet.size, 57);

    const mixedPlan = mod.resolveStageActionTargets({ episodes, stageKey: tab.alias, selectedEpIds: allSet, ctx });
    assert.equal(mixedPlan.runPendingTargets.length, 27, `${tab.alias}: Normal Run must target only 27 pending`);
    assert.equal(mixedPlan.redoTargets.length, 57, `${tab.alias}: Redo on All must include all 30 done + 27 pending`);
    assert.equal(mixedPlan.redoDoneCount, 30);
    assert.equal(mixedPlan.redoTodoCount, 27);

    const allRedo = mod.buildStageRedoDispatch({
      episodes,
      stageKey: tab.alias,
      selectedEpIds: allSet,
      separationPreset: 'turbo',
      ctx,
    });
    assert.equal(allRedo.episodes.length, 57);
    assert.equal(allRedo.options.force, true);

    // Confirmation dialog reflects both done and pending counts
    const dialog = mod.buildStageRedoConfirmDialog(mixedPlan, { separationPreset: 'turbo' });
    assert.ok(dialog.message.includes('30 ភាគបានធ្វើ'));
    assert.ok(dialog.message.includes('27 ភាគមិនទាន់ធ្វើ'));
  }
});

test('3. All 5 tabs at 0% done (0/57): Pending selects all 57, Done selects 0, prerequisites respected for Voice/Auto-Fit', async () => {
  const mod = await import(HELPER_URL);
  const ctx = { separationPreset: 'turbo' };
  const freshEpisodes = buildEpisodeSeries(57, () => ({}));

  for (const tab of FIVE_TABS) {
    const summary = mod.computeUnifiedStageSummary(freshEpisodes, tab.alias, ctx);
    assert.equal(summary.total, 57);
    assert.equal(summary.done, 0);
    assert.equal(summary.todo, 57);

    assert.equal(mod.computeSelectionForStageMode(freshEpisodes, tab.alias, 'todo', ctx).size, 57);
    assert.equal(mod.computeSelectionForStageMode(freshEpisodes, tab.alias, 'done', ctx).size, 0);
    assert.equal(mod.computeSelectionForStageMode(freshEpisodes, tab.alias, 'all', ctx).size, 57);

    const plan = mod.resolveStageActionTargets({
      episodes: freshEpisodes,
      stageKey: tab.alias,
      selectedEpIds: new Set(summary.allIds),
      ctx,
    });

    if (tab.canonical === 'tts' || tab.canonical === 'autofit') {
      // Voice needs Script; Auto-Fit needs Script + Voice -> 0 eligible when series is completely blank
      assert.equal(plan.redoTargets.length, 0);
      assert.equal(plan.canRedo, false);
    } else {
      assert.equal(plan.runPendingTargets.length, 57);
      assert.equal(plan.redoTargets.length, 57);
      assert.equal(plan.canRedo, true);
    }
  }
});

test('4. Tab switching never leaves 100%-done tabs stuck at 0/57 while preserving intentional manual subset selection', async () => {
  const mod = await import(HELPER_URL);
  const ctx = { separationPreset: 'turbo' };
  const allDoneEpisodes = buildEpisodeSeries(57, () => ({
    hasScript: true,
    hasAudio: true,
    hasAutoFit: true,
    hasDemucsTurbo: true,
  }));

  // Scenario A: Entering 4. Clean BGM (57/57) with 0 selected auto-selects all 57 so Redo works immediately
  const fromEmptyToBgm = mod.buildStageTabSwitchTransition({
    episodes: allDoneEpisodes,
    currentStageKey: 'all',
    targetStageKey: 'demucs',
    previousStatusFilter: 'all',
    currentSelectedIds: new Set(),
    ctx,
  });
  assert.equal(fromEmptyToBgm.cardStageView, 'demucs');
  assert.equal(fromEmptyToBgm.stageStatusFilter, 'all');
  assert.equal(fromEmptyToBgm.selectedIds.size, 57);

  // Scenario B: Entering 4. Clean BGM (57/57) after being on Step 1's 'todo' filter (0 pending) selects all 57
  const fromTodoToBgm = mod.buildStageTabSwitchTransition({
    episodes: allDoneEpisodes,
    currentStageKey: 'translate',
    targetStageKey: 'demucs',
    previousStatusFilter: 'todo',
    currentSelectedIds: new Set(),
    ctx,
  });
  assert.equal(fromTodoToBgm.cardStageView, 'demucs');
  assert.equal(fromTodoToBgm.selectedIds.size, 57);

  // Scenario C: Intentional manual 3-episode pick on 'all' filter is preserved when switching tabs
  const manualPick = new Set(['ep_5', 'ep_6', 'ep_7']);
  const keepManual = mod.buildStageTabSwitchTransition({
    episodes: allDoneEpisodes,
    currentStageKey: 'translate',
    targetStageKey: 'demucs',
    previousStatusFilter: 'all',
    currentSelectedIds: manualPick,
    ctx,
  });
  assert.equal(keepManual.cardStageView, 'demucs');
  assert.equal(keepManual.selectedIds, null, 'Manual non-empty selection on all filter stays untouched');

  // Scenario D: Clean BGM preset isolation (Turbo 57/57 done vs Fight SFX 0/57 done)
  const turboSummary = mod.computeUnifiedStageSummary(allDoneEpisodes, 'demucs', { separationPreset: 'turbo' });
  const fightSummary = mod.computeUnifiedStageSummary(allDoneEpisodes, 'demucs', { separationPreset: 'fight_sfx' });
  assert.equal(turboSummary.done, 57);
  assert.equal(fightSummary.done, 0);
  assert.equal(fightSummary.todo, 57);
});

test('Stage-scoped selection unlocks TTS during Translate and syncs the full pending range', async () => {
  const mod = await import(HELPER_URL);
  const selectionLock = await import(SELECTION_LOCK_URL);
  const episodes = buildEpisodeSeries(100, (i) => ({
    hasScript: true,
    hasAudio: i < 22 || i >= 98,
  }));
  const ctx = { separationPreset: 'turbo' };
  const staleSelection = new Set(
    episodes.filter((ep) => ep.episodeNumber >= 71).map((ep) => ep.id)
  );
  const stageSwitch = mod.buildStageTabSwitchTransition({
    episodes,
    currentStageKey: 'translate',
    targetStageKey: 'tts',
    previousStatusFilter: 'all',
    currentSelectedIds: staleSelection,
    ctx,
  });

  assert.equal(stageSwitch.selectedIds, null, 'Manual selection can remain until a stage filter is chosen');

  const ttsLockedDuringTranslate = selectionLock.isActiveStageSelectionLocked('tts', {
    isBatchExecutionActive: true,
    runnerStates: { translate: { status: 'running' } },
  });
  assert.equal(ttsLockedDuringTranslate, false);

  const pendingTransition = mod.buildStageFilterTransition({
    episodes,
    stageKey: stageSwitch.cardStageView,
    targetFilter: 'todo',
    syncSelection: !ttsLockedDuringTranslate,
    ctx,
  });
  assert.equal(pendingTransition.selectedIds.size, 76);
  assert.equal(pendingTransition.selectedIds.has('ep_23'), true, 'Selection begins at the earliest pending episode');
  assert.equal(pendingTransition.selectedIds.has('ep_70'), true, 'Pending episodes above the stale subset are included');
  assert.equal(pendingTransition.selectedIds.has('ep_71'), true);
  assert.equal(pendingTransition.selectedIds.has('ep_22'), false, 'Completed episodes stay out of Pending selection');
  assert.equal(pendingTransition.selectedIds.has('ep_99'), false);

  const plan = mod.resolveStageActionTargets({
    episodes,
    stageKey: 'tts',
    selectedEpIds: pendingTransition.selectedIds,
    ctx,
  });
  assert.equal(plan.runPendingTargets.length, 76);

  const ttsLockedDuringTts = selectionLock.isActiveStageSelectionLocked('tts', {
    isBatchExecutionActive: true,
    runnerStates: { voice: { status: 'running' } },
  });
  assert.equal(ttsLockedDuringTts, true);
  const lockedTransition = mod.buildStageFilterTransition({
    episodes,
    stageKey: 'tts',
    targetFilter: 'todo',
    syncSelection: !ttsLockedDuringTts,
    ctx,
  });
  assert.equal(lockedTransition.selectedIds, null, 'A running TTS stage does not sync selection');
});

test('Translate fallback partitions unscripted episodes from scripted broken text for repair', async () => {
  const mod = await import(HELPER_URL);
  const episodes = [
    makeEpisode(1),
    makeEpisode(2, { hasScript: true, textBroken: true }),
    makeEpisode(3, { hasScript: true, textBroken: true, ocrOnly: true }),
  ];

  const { unscripted, brokenText } = mod.partitionTranslateFallbackTargets(episodes);
  assert.deepEqual(unscripted.map((ep) => ep.id), ['ep_1']);
  assert.deepEqual(brokenText.map((ep) => ep.id), ['ep_2']);
});

test('5. Batch Studio UI components wire unified 5-tab toolbar, selection buttons, and Redo without dropping done episodes', () => {
  const focusBar = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'BatchStageFocusBar.jsx'), 'utf8');
  const queueView = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'useEpisodeQueueView.js'), 'utf8');
  const queueSection = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchQueueSection.jsx'), 'utf8');
  const stepBar = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingStepCardsBar.jsx'), 'utf8');
  const epSelection = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'gemini-route', 'hooks', 'useEpisodeSelection.js'), 'utf8');
  const episodeCard = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'BatchEpisodeCard.jsx'), 'utf8');
  const quickSelect = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchQuickSelectRow.jsx'), 'utf8');

  // Shared helper imported by both focus bar and queue view hook
  assert.match(focusBar, /batchStageSelection/);
  assert.match(focusBar, /partitionTranslateFallbackTargets\(unfinishedSeries\)/);
  assert.match(focusBar, /handleRunTranslatePending\('fast_ocr'\)/);
  assert.match(focusBar, /runPendingScriptGroups\(fallbackUnscripted, brokenText, runOpts, triggerSequentialWithDialogFallback\)/);
  assert.match(queueView, /batchStageSelection/);

  // Uniform 3-way filters + explicit selection actions + Redo buttons for ALL 5 tabs
  for (const testId of [
    'stage-filter-all',
    'stage-filter-done',
    'stage-filter-todo',
    'btn-select-stage-all',
    'btn-select-stage-done',
    'btn-select-stage-todo',
    'btn-clear-stage-selection',
    'top-btn-run-all',
    'top-btn-reall',
    'top-btn-script-full',
    'top-btn-script-fast',
    'top-btn-retranslate',
    'top-btn-run-tts',
    'top-btn-revoice',
    'top-btn-run-autofit',
    'top-btn-reautofit',
    'top-btn-run-demucs',
    'top-btn-reclean-bgm',
  ]) {
    assert.ok(focusBar.includes(`data-testid="${testId}"`), `BatchStageFocusBar must expose ${testId}`);
  }

  // Left sidebar exposes explicit All ('ធ្វើទាំងអស់') card alongside Steps 1..4
  assert.match(stepBar, /data-testid="step-row-all"/);
  assert.match(stepBar, /handleCardStageSelect\('all'\)/);

  // Queue section wires all 4 selection callbacks into BatchStageFocusBar
  assert.match(queueSection, /onSelectStageAllEpisodes=\{handleSelectStageAllEpisodes\}/);
  assert.match(queueSection, /onSelectStageDoneEpisodes=\{handleSelectStageDoneEpisodes\}/);
  assert.match(queueSection, /onSelectStageTodoEpisodes=\{handleSelectStageTodoEpisodes\}/);
  assert.match(queueSection, /onClearStageSelection=\{handleClearSelection\}/);
  assert.match(queueSection, /isActiveStageSelectionLocked=\{isActiveStageSelectionLocked\}/);
  assert.match(queueSection, /isSelectionLocked=\{isActiveStageSelectionLocked\}/);
  assert.match(episodeCard, /disabled=\{!hasVideo \|\| isSelectionLocked\}/);
  assert.match(quickSelect, /disabled=\{isSelectionLocked\}/);
  assert.match(queueView, /syncSelection: Boolean\(syncSelection && !isActiveStageSelectionLocked\)/);
  assert.match(focusBar, /Run 1-by-1 \(\$\{runPendingCount\}\)/);
  assert.match(focusBar, /selected \/ \$\{todoCount\} pending episodes/);

  // useEpisodeSelection handleSelectAll alias no longer skips completed episodes
  assert.match(epSelection, /const handleSelectAll = handleSelectAllEpisodes;/);

  // Redo handlers never silently downgrade mixed selection to todoInTarget only
  assert.doesNotMatch(focusBar, /runSequentialStep\('voice',\s*todoInTarget,\s*\{\s*\.\.\.setupOptions,\s*force:\s*true\s*\}\)/);
  assert.doesNotMatch(focusBar, /runSequentialStep\('compact',\s*todoInTarget,\s*\{\s*\.\.\.setupOptions,\s*force:\s*true\s*\}\)/);

  // Clean BGM Redo uses triggerSequentialWithDialogFallback + requireExplicitTargets: true (no direct runSequentialStep call)
  assert.doesNotMatch(focusBar, /runSequentialStep\('clean_bgm'/);
  assert.match(focusBar, /const handleRedoDemucs = async \(\) => \{[\s\S]*?triggerSequentialWithDialogFallback\('clean_bgm', effectiveTargetEpisodes, \{[\s\S]*?force: true,[\s\S]*?requireExplicitTargets: true,/);
  assert.match(focusBar, /data-testid="top-btn-reclean-bgm"[\s\S]*?onClick=\{handleRedoDemucs\}/);

  // Tab 2 (tts) asks confirmation instead of bypassing directly on stageStatusFilter === 'todo'
  assert.doesNotMatch(focusBar, /if \(stageStatusFilter === 'todo' && unfinishedEpisodes\.length > 0\)/);

  // Compact mode Run 1-by-1 checks seriesPendingTargets like the other tabs
  assert.match(focusBar, /const handleRunCompactPending = async \(\) => \{[\s\S]*?const unfinishedEpisodes = actionTargets\.seriesPendingTargets;/);

  // DubbingRunnerContext forwards norm.separationPreset to checkEpisodeHasDemucsReady in all3 skip checks
  const runnerCtx = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx'), 'utf8');
  assert.doesNotMatch(runnerCtx, /checkEpisodeHasDemucsReady\(freshEp,\s*null,\s*null\)/);
  const presetChecks = runnerCtx.match(/checkEpisodeHasDemucsReady\(freshEp,\s*null,\s*null,\s*norm\.separationPreset\)/g) || [];
  assert.ok(presetChecks.length >= 2, 'all3 skip checks must pass norm.separationPreset to checkEpisodeHasDemucsReady');

  // Sidebar incomplete pill preserves active step tab instead of forcing cardStageView: 'all'
  assert.match(queueView, /const handleSelectAndShowIncompleteEpisodes = useCallback\(\(\) => \{[\s\S]*?if \(cardStageView && cardStageView !== 'all'\)/);

  // useDubbingFeature Done counter matches useEpisodeSelection (checks totalBrokenCount, not textBrokenCount only)
  const dubbingFeature = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'useDubbingFeature.js'), 'utf8');
  assert.match(dubbingFeature, /const isEpisodeDone = useCallback\(\(ep\) => \{[\s\S]*?totalBrokenCount/);

  // Step 1 two explicit buttons (Script Full + Script Fast) and gender audio scan removed
  assert.match(focusBar, /data-testid="top-btn-script-full"/);
  assert.match(focusBar, /data-testid="top-btn-script-fast"/);
  assert.doesNotMatch(focusBar, /top-btn-rescan-gender-batch/);
  assert.doesNotMatch(focusBar, /top-btn-stop-rescan-gender/);

  // Stage tab switch checks target stage's lock (not the old running stage's lock)
  assert.match(queueView, /const isNextStageSelectionLocked = getIsActiveStageSelectionLocked\(transition\.cardStageView, stageLockState\);/);
  assert.match(queueView, /if \(!isNextStageSelectionLocked && transition\.selectedIds\)/);

  // Batch runners sort queues numerically before execution
  assert.match(runnerCtx, /queue = sortEpisodesNumerically\(queue\);/);
  const demucsRunner = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'useBatchDemucsRunner.js'), 'utf8');
  assert.match(demucsRunner, /sortEpisodesNumerically\(episodesToProcess\.filter\(\(ep\) => hasEpisodeVideo\(ep\)\)\)/);
});

test('6. Switching from Step 2 Voice (80 pending EP71..150) to Step 4 Clean BGM (118 pending EP33..150) selects all 118 unfinished EPs in numeric order', async () => {
  const mod = await import(HELPER_URL);
  const ctx = { separationPreset: 'turbo' };

  // Build 150 episodes in scrambled/lexicographical order to also verify numeric sorting
  const ordered = buildEpisodeSeries(150, (i) => ({
    hasScript: true,
    hasAudio: i < 70,          // EP1..EP70 done -> EP71..EP150 (80) pending Voice
    hasDemucsTurbo: i < 32,    // EP1..EP32 done -> EP33..EP150 (118) pending Clean BGM
  }));
  const scrambled = [...ordered].sort((a, b) => String(a.id).localeCompare(String(b.id)));

  // Step 2 selection was EP71..EP150 (80 episodes)
  const ttsTodoSelection = mod.computeSelectionForStageMode(scrambled, 'tts', 'todo', ctx);
  assert.equal(ttsTodoSelection.size, 80);

  // Case A: Exact match with Step 2 todoIds when previousStatusFilter is 'all' (after tab-switch reset)
  const switchToDemucs = mod.buildStageTabSwitchTransition({
    episodes: scrambled,
    currentStageKey: 'tts',
    targetStageKey: 'demucs',
    previousStatusFilter: 'all',
    currentSelectedIds: ttsTodoSelection,
    ctx,
  });
  assert.equal(switchToDemucs.cardStageView, 'demucs');
  assert.ok(switchToDemucs.selectedIds, 'Switching from Step 2 pending selection to Step 4 must recompute selection for Step 4');
  assert.equal(switchToDemucs.selectedIds.size, 118, 'Must select all 118 unfinished Clean BGM episodes');
  assert.equal(switchToDemucs.selectedIds.has('ep_33'), true, 'EP33 must be selected (not skipped)');
  assert.equal(switchToDemucs.selectedIds.has('ep_62'), true, 'EP62 must be selected (not skipped)');
  assert.equal(switchToDemucs.selectedIds.has('ep_32'), false, 'Completed EP32 stays unchecked');

  // Case B: Even if EP71 & EP72 finished Voice while Step 2 was running (78 todo remain, 80 still selected),
  // switching to Step 4 still recognizes Step 2's pending selection and refreshes to all 118 Clean BGM pending EPs!
  const afterTwoFinished = scrambled.map((ep) =>
    (ep.episodeNumber === 71 || ep.episodeNumber === 72)
      ? makeEpisode(ep.episodeNumber, { hasScript: true, hasAudio: true, hasDemucsTurbo: false })
      : ep
  );
  const switchAfterProgress = mod.buildStageTabSwitchTransition({
    episodes: afterTwoFinished,
    currentStageKey: 'tts',
    targetStageKey: 'demucs',
    previousStatusFilter: 'all',
    currentSelectedIds: ttsTodoSelection,
    ctx,
  });
  assert.ok(switchAfterProgress.selectedIds);
  assert.equal(switchAfterProgress.selectedIds.size, 118);
  assert.equal(switchAfterProgress.selectedIds.has('ep_33'), true);

  // Action targets are strictly numerically sorted starting at EP33 (never jumping to EP72 or EP100 first)
  const plan = mod.resolveStageActionTargets({
    episodes: scrambled,
    stageKey: 'demucs',
    selectedEpIds: switchToDemucs.selectedIds,
    ctx,
  });
  assert.equal(plan.runPendingTargets.length, 118);
  assert.deepEqual(
    plan.runPendingTargets.slice(0, 5).map((ep) => ep.episodeNumber),
    [33, 34, 35, 36, 37],
    'Clean BGM queue must start at lowest unfinished episode in strict numeric order'
  );
  assert.equal(plan.runPendingTargets[plan.runPendingTargets.length - 1].episodeNumber, 150);
});

test('7. Summary episodes (no bgmAudioUrl/separationArtifacts) with cleanBgmMode="smart" agree 100% across sidebar, focus bar, and Run 1-by-1 (52 done / 98 todo)', async () => {
  const mod = await import(HELPER_URL);
  const helpersMod = await import(
    pathToFileURL(path.join(FRONTEND_SRC, 'components', 'dashboard', 'geminiRouteHelpers.js')).href
  );

  // Build 150 lightweight summary episodes matching buildEpisodeSummary() output on disk
  const summaryEpisodes = Array.from({ length: 150 }, (_, idx) => {
    const num = idx + 1;
    const isDone = idx < 52;
    return {
      id: `ep_${num}`,
      episodeNumber: num,
      title: `ភាគទី ${num}`,
      hasVideo: true,
      isSummary: true,
      summaryStats: { n: 20, tb: 0, vb: 0, b: 0, av: 1, ar: 1, af: 1 },
      isDemucsDone: isDone,
      hasDemucs: isDone,
      ...(isDone
        ? {
            separationPreset: 'turbo',
            cleanBgmMode: 'smart',
            separationPresetsReady: ['turbo'],
          }
        : {
            separationPresetsReady: [],
          }),
    };
  });

  const smartCtx = { separationPreset: 'turbo', cleanBgmMode: 'smart' };
  const fullCtx = { separationPreset: 'turbo', cleanBgmMode: 'full' };

  // Smart mode: sidebar, focus bar, and individual card checks all report 52 done / 98 pending
  const sidebarSmart = mod.computeBatchSidebarStats(summaryEpisodes, smartCtx);
  const focusSmart = mod.computeUnifiedStageSummary(summaryEpisodes, 'demucs', smartCtx);
  assert.equal(sidebarSmart.cleanBgmCount, 52, 'Sidebar 4. Clean BGM must show 52/150');
  assert.equal(focusSmart.done, 52, 'Focus bar បានធ្វើ must show 52');
  assert.equal(focusSmart.todo, 98, 'Focus bar មិនទាន់ធ្វើ must show 98');
  assert.equal(
    helpersMod.checkEpisodeHasDemucsReady(summaryEpisodes[0], null, null, 'turbo', 'smart'),
    true,
    'EP1 summary card must be done in smart mode'
  );
  assert.equal(
    helpersMod.checkEpisodeHasDemucsReady(summaryEpisodes[52], null, null, 'turbo', 'smart'),
    false,
    'EP53 summary card must be pending in smart mode'
  );

  // Run 1-by-1 selects ONLY the 98 unfinished episodes in strict numeric order (EP53..EP150)
  const todoSelection = mod.computeSelectionForStageMode(summaryEpisodes, 'demucs', 'todo', smartCtx);
  assert.equal(todoSelection.size, 98);
  const plan = mod.resolveStageActionTargets({
    episodes: summaryEpisodes,
    stageKey: 'demucs',
    selectedEpIds: todoSelection,
    ctx: smartCtx,
  });
  assert.equal(plan.runPendingTargets.length, 98);
  assert.deepEqual(
    plan.runPendingTargets.slice(0, 4).map((ep) => ep.episodeNumber),
    [53, 54, 55, 56]
  );
  assert.equal(plan.runPendingTargets[plan.runPendingTargets.length - 1].episodeNumber, 150);

  // Full mode isolation on summary episodes: 52 smart-only episodes are NOT marked done in full mode
  const sidebarFull = mod.computeBatchSidebarStats(summaryEpisodes, fullCtx);
  const focusFull = mod.computeUnifiedStageSummary(summaryEpisodes, 'demucs', fullCtx);
  assert.equal(sidebarFull.cleanBgmCount, 0);
  assert.equal(focusFull.done, 0);
  assert.equal(focusFull.todo, 150);
});

test('Script Fast processes selected fresh and broken episodes, respects cancellation', async () => {
  const { resolveStageActionTargets, runPendingScriptGroups } = await import(HELPER_URL);
  const { normalizeDubbingOptions } = await import(pathToFileURL(
    path.join(FRONTEND_SRC, 'features/dubbing-runner/dubbingExecutionAdapter.js')).href);
  const episodes = [makeEpisode(1), makeEpisode(2, { hasScript: true, textBroken: true }),
    makeEpisode(3), makeEpisode(4, { hasScript: true })];
  const targets = resolveStageActionTargets({ episodes, stageKey: 'translate',
    selectedEpIds: new Set(['ep_1', 'ep_2', 'ep_4']) });
  const options = { generationMode: 'fast_ocr', pipelineMode: 'fast_ocr', ocrOnly: false };
  const calls = [];
  const dispatch = completed => runPendingScriptGroups(targets.runUnscriptedTargets,
    targets.runBrokenTextTargets, options, async (step, eps, opts) => {
      calls.push([step, eps.map(e => e.id), normalizeDubbingOptions(eps[0], step, opts).generationMode]);
      return { completed, cancelled: !completed };
    });
  await dispatch(true);
  assert.deepEqual(calls, [['translate', ['ep_1'], 'fast_ocr'], ['repair', ['ep_2'], 'fast_ocr']]);
  calls.length = 0;
  await dispatch(false);
  assert.equal(calls.length, 1);
});

test('8. Batch Again / Redo clears old output & done status first across all steps on 117/117 done SS2-style episodes', async () => {
  const mod = await import(HELPER_URL);
  const helpersMod = await import(
    pathToFileURL(path.join(FRONTEND_SRC, 'components', 'dashboard', 'geminiRouteHelpers.js')).href
  );

  // Build 117 lightweight summary episodes matching real SS2 Clean BGM 117/117 done state
  const ss2SummaryDone = Array.from({ length: 117 }, (_, idx) => ({
    id: `ep_${idx + 1}`,
    episodeNumber: idx + 1,
    title: `ភាគទី ${idx + 1}`,
    hasVideo: true,
    video: {},
    isSummary: true,
    audioGenerated: true,
    hasAudio: true,
    audioOutdated: false,
    isDemucsDone: true,
    hasDemucs: true,
    separationPreset: 'turbo',
    cleanBgmMode: 'smart',
    separationPresetsReady: ['turbo'],
    summaryStats: { n: 40, tb: 0, vb: 0, b: 0, av: 1, ar: 1, vr: 38, sc: 38, vm: 0, af: 1, cm: 1, ocr: 0 },
  }));

  const smartCtx = { separationPreset: 'turbo', cleanBgmMode: 'smart' };
  const beforeStats = mod.computeBatchSidebarStats(ss2SummaryDone, smartCtx);
  assert.equal(beforeStats.cleanBgmCount, 117);
  assert.equal(beforeStats.voicedCount, 117);
  assert.equal(beforeStats.autofitCount, 117);
  assert.equal(beforeStats.compactCount, 117);
  assert.equal(beforeStats.scriptedCount, 117);

  // 1) Clean BGM force rerun clears 117/117 -> 0/117 immediately (while preserving sibling fight_sfx preset on multi-preset episodes)
  const clearedBgm = ss2SummaryDone.map((ep) => mod.applyEpisodeForceRerunClear(ep, 'clean_bgm', { separationPreset: 'turbo' }));
  assert.equal(mod.computeBatchSidebarStats(clearedBgm, smartCtx).cleanBgmCount, 0);
  assert.equal(mod.computeUnifiedStageSummary(clearedBgm, 'demucs', smartCtx).todo, 117);
  assert.equal(mod.computeUnifiedStageSummary(clearedBgm, 'demucs', smartCtx).done, 0);

  const multiPresetEp = makeEpisode(1, { hasScript: true, hasAudio: true, hasAutoFit: true, hasDemucsTurbo: true, hasDemucsFight: true });
  const clearedTurboOnly = mod.applyEpisodeForceRerunClear(multiPresetEp, 'clean_bgm', { separationPreset: 'turbo' });
  assert.equal(helpersMod.checkEpisodeHasDemucsReady(clearedTurboOnly, null, null, 'turbo', 'smart'), false, 'Cleared turbo preset must not be marked ready');
  assert.equal(helpersMod.checkEpisodeHasDemucsReady(clearedTurboOnly, null, null, 'fight_sfx'), true, 'Sibling fight_sfx preset must stay intact');

  // 2) Voice force rerun clears voicedCount 117 -> 0 while keeping script intact
  const clearedVoice = ss2SummaryDone.map((ep) => mod.applyEpisodeForceRerunClear(ep, 'voice'));
  assert.equal(mod.computeBatchSidebarStats(clearedVoice, smartCtx).voicedCount, 0);
  assert.equal(mod.computeBatchSidebarStats(clearedVoice, smartCtx).scriptedCount, 117);
  const fullVoicedEp = makeEpisode(2, { hasScript: true, hasAudio: true, hasAutoFit: true, hasDemucsTurbo: true });
  const clearedFullVoice = mod.applyEpisodeForceRerunClear(fullVoicedEp, 'voice');
  assert.equal(helpersMod.checkEpisodeHasAudioReady(clearedFullVoice), false);
  assert.equal(helpersMod.checkEpisodeHasScript(clearedFullVoice), true);

  // 3) Auto-Fit force rerun clears autofitCount 117 -> 0 on BOTH summary and full episodes
  const clearedAutoFit = ss2SummaryDone.map((ep) => mod.applyEpisodeForceRerunClear(ep, 'autofit'));
  assert.equal(mod.computeBatchSidebarStats(clearedAutoFit, smartCtx).autofitCount, 0);
  const clearedFullAutoFit = mod.applyEpisodeForceRerunClear(fullVoicedEp, 'autofit');
  assert.equal(helpersMod.checkEpisodeHasAutoFitReady(clearedFullAutoFit), false);

  // 4) Compact force rerun clears compactCount 117 -> 0
  const clearedCompact = ss2SummaryDone.map((ep) => mod.applyEpisodeForceRerunClear(ep, 'compact'));
  assert.equal(mod.computeBatchSidebarStats(clearedCompact, smartCtx).compactCount, 0);

  // 5) Translate force rerun clears script 117 -> 0 while keeping hasVideo intact
  const clearedTranslate = ss2SummaryDone.map((ep) => mod.applyEpisodeForceRerunClear(ep, 'translate'));
  assert.equal(mod.computeBatchSidebarStats(clearedTranslate, smartCtx).scriptedCount, 0);
  assert.equal(clearedTranslate.every((ep) => ep.hasVideo === true), true);

  // 6) All3 force rerun clears all stages to 0
  const clearedAll = ss2SummaryDone.map((ep) => mod.applyEpisodeForceRerunClear(ep, 'all3', { separationPreset: 'turbo' }));
  const allAfter = mod.computeBatchSidebarStats(clearedAll, smartCtx);
  assert.equal(allAfter.scriptedCount, 0);
  assert.equal(allAfter.voicedCount, 0);
  assert.equal(allAfter.cleanBgmCount, 0);
  assert.equal(allAfter.allDoneCount, 0);
});

test('9. Backend force=true bypasses fast-remix cache, clears old stems first, and UI renders live running progress on Again', async () => {
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
  const audioSeparationService = require('../services/audioSeparationService');

  // A. Isolated tmpdir check: separateAudio({ force: true }) removes stale selective_clean_bgm.wav & provenance and reruns cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch_again_force_'));
  const cacheOutDir = path.join(tmpDir, 'cache');
  const wavPath = path.join(tmpDir, 'ep_done.wav');
  try {
    spawnSync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-ac', '2', '-ar', '44100', wavPath,
    ], { stdio: 'ignore', windowsHide: true });

    const first = await audioSeparationService.separateAudio({
      audioPath: wavPath,
      outputDir: cacheOutDir,
      seriesId: 'series_again_test',
      episodeId: 'ep_1',
      separationPreset: 'ffmpeg_fast',
      jobId: 'sep_ep_1_first',
      force: false,
    });
    assert.equal(first.status, 'success');
    // Plant stale selective artifact from old run
    const staleSelective = path.join(cacheOutDir, 'selective_clean_bgm.wav');
    const staleMeta = path.join(cacheOutDir, 'selective_clean_bgm.meta.json');
    fs.writeFileSync(staleSelective, 'stale_v3_bytes');
    fs.writeFileSync(staleMeta, JSON.stringify({ version: 'v3_inward_fades' }));

    const rerun = await audioSeparationService.separateAudio({
      audioPath: wavPath,
      outputDir: cacheOutDir,
      seriesId: 'series_again_test',
      episodeId: 'ep_1',
      separationPreset: 'ffmpeg_fast',
      jobId: 'sep_ep_1_again',
      force: true,
    });
    assert.equal(rerun.status, 'success');
    assert.equal(rerun.isCached, false, 'force=true must rerun instead of returning cache');
    assert.equal(rerun.jobId, 'sep_ep_1_again');
    assert.equal(fs.existsSync(staleSelective), false, 'Stale selective_clean_bgm.wav must be cleared before rerun');
    assert.equal(fs.existsSync(staleMeta), false, 'Stale selective_clean_bgm.meta.json must be cleared before rerun');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // B. Static & wiring invariants across backend route, runner context, queue bar, episode card, and progress cards
  const sepRoutesSrc = fs.readFileSync(path.join(ROOT_DIR, 'backend', 'routes', 'audio', 'audioSeparationRoutes.js'), 'utf8');
  const sepHelpersSrc = fs.readFileSync(path.join(ROOT_DIR, 'backend', 'routes', 'audio', 'audioSeparationHelpers.js'), 'utf8');
  const runnerCtxSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx'), 'utf8');
  const focusBarSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'BatchStageFocusBar.jsx'), 'utf8');
  const queueSectionSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'BatchQueueSection.jsx'), 'utf8');
  const epCardSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'BatchEpisodeCard.jsx'), 'utf8');
  const demucsCardSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'route-runners', 'EpisodeDemucsProgressCard.jsx'), 'utf8');
  const ttsCardSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'route-runners', 'EpisodeTtsProgressCard.jsx'), 'utf8');
  const autofitCardSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'route-runners', 'EpisodeAutoFitProgressCard.jsx'), 'utf8');
  const batchDemucsSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'useBatchDemucsRunner.js'), 'utf8');
  const audioApiSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'services', 'api', 'audioApi.js'), 'utf8');

  assert.ok(sepRoutesSrc.includes('const forceFullRerun = Boolean(forceDemucs || (force && !remixOnly));'));
  assert.ok(sepRoutesSrc.includes('if (!forceFullRerun && separationPreset !== "fight_sfx")'));
  assert.ok(sepRoutesSrc.includes('await clearCleanBgmMetadata(pSeriesId, pEpisodeId, separationPreset);'));
  assert.ok(sepHelpersSrc.includes('async function clearCleanBgmMetadata'));
  assert.ok(audioApiSrc.includes('forceDemucs: true'));
  assert.ok(runnerCtxSrc.includes('clearEpisodesForForceRerun(originSeriesId, stepType, queue, options);'));
  assert.ok(focusBarSrc.includes('const redoDisabled = !actionTargets.canRedo || selectionLocked;'));
  assert.ok(focusBarSrc.includes('data-testid="top-stage-running-progress"'));
  assert.ok(focusBarSrc.includes("onBeforeStageRedo?.('clean_bgm'"));
  assert.ok(queueSectionSrc.includes('data-testid="clean-bgm-queue-running-badge"'));
  assert.ok(queueSectionSrc.includes("if (stageStatusFilter === 'done')"));
  assert.ok(epCardSrc.includes('isFocusedStageRunning'));
  assert.ok(epCardSrc.includes('runSingleAutoFitSpeed(ep, { force: isAutoFitted })'));
  assert.ok(batchDemucsSrc.includes("buildEpisodeForceRerunClearPatch(prevEp || targetEp, 'clean_bgm'"));
  assert.ok(demucsCardSrc.includes('minUpdatedAt') && demucsCardSrc.includes('setInternalLiveStats(null)'));
  assert.ok(ttsCardSrc.includes('minUpdatedAt') && ttsCardSrc.includes('setInternalLiveStats(null)'));
  assert.ok(autofitCardSrc.includes('minUpdatedAt') && autofitCardSrc.includes('setInternalLiveStats(null)'));
});

test('10. Step 1 Again confirmation sets overwriteEditedClips only for selected reruns while first run & fillMissing keep preserve guard', async () => {
  const stageMod = await import(HELPER_URL);
  const adapterMod = await import(pathToFileURL(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'dubbingExecutionAdapter.js')).href);

  const episodes = buildEpisodeSeries(5, () => ({ hasScript: true }));
  const selected = new Set(['ep_3', 'ep_4']);

  // Redo dispatch targets ONLY selected EP3 & EP4 with overwriteEditedClips=true
  for (const stageKey of ['script', 'all']) {
    const dispatch = stageMod.buildStageRedoDispatch({
      episodes,
      stageKey,
      selectedEpIds: selected,
    });
    assert.ok(dispatch);
    assert.deepEqual(dispatch.episodes.map((e) => e.id), ['ep_3', 'ep_4']);
    assert.equal(dispatch.options.force, true);
    assert.equal(dispatch.options.confirmed, true);
    assert.equal(dispatch.options.overwriteEditedClips, true);

    const plan = stageMod.resolveStageActionTargets({ episodes, stageKey, selectedEpIds: selected });
    const dialog = stageMod.buildStageRedoConfirmDialog(plan, {});
    assert.ok(dialog.message.includes('ឃ្លាដែលបានកែដោយដៃ'), `${stageKey}: redo dialog must inform user about edited clips`);
  }

  // normalizeDubbingOptions: first run & fillMissing keep overwriteEditedClips=false; Again sets true
  const ep3 = episodes[2];
  const firstRunNorm = adapterMod.normalizeDubbingOptions(ep3, 'translate', {}, { seriesId: 's1' });
  assert.equal(firstRunNorm.force, false);
  assert.equal(firstRunNorm.confirmed, false);
  assert.equal(firstRunNorm.overwriteEditedClips, false);

  const fillMissingNorm = adapterMod.normalizeDubbingOptions(
    ep3,
    'translate',
    { fillMissing: true, force: true, overwriteEditedClips: true },
    { seriesId: 's1' }
  );
  assert.equal(fillMissingNorm.fillMissing, true);
  assert.equal(fillMissingNorm.overwriteEditedClips, false, 'fillMissing must never overwrite edited clips');

  const againNorm = adapterMod.normalizeDubbingOptions(
    ep3,
    'translate',
    { force: true, confirmed: true, overwriteEditedClips: true },
    { seriesId: 's1' }
  );
  assert.equal(againNorm.overwriteEditedClips, true);

  // End-to-end wiring checks across frontend & backend entrypoints
  const batchHelpersSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'gemini-route', 'geminiRouteBatchHelpers.js'), 'utf8');
  const singleRunnersSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'singleEpisodeRunners.js'), 'utf8');
  const focusBarSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'BatchStageFocusBar.jsx'), 'utf8');
  const stepCardsSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingStepCardsBar.jsx'), 'utf8');
  const jobRoutesSrc = fs.readFileSync(path.join(ROOT_DIR, 'backend', 'routes', 'jobRoutes.js'), 'utf8');
  const scriptRoutesSrc = fs.readFileSync(path.join(ROOT_DIR, 'backend', 'routes', 'scriptRoutes.js'), 'utf8');
  const persistSrc = fs.readFileSync(path.join(ROOT_DIR, 'backend', 'services', 'episode', 'episodeScriptPersist.js'), 'utf8');

  assert.ok(batchHelpersSrc.includes('overwriteEditedClips: force === true'));
  assert.ok(singleRunnersSrc.includes('overwriteEditedClips: Boolean(norm.overwriteEditedClips)'));
  assert.ok(focusBarSrc.includes('overwriteEditedClips: true'));
  assert.ok(stepCardsSrc.includes('overwriteEditedClips: true'));
  assert.ok(jobRoutesSrc.includes('overwriteEditedClips'));
  assert.ok(scriptRoutesSrc.includes('overwriteEditedClips: allowOverwriteEditedClips'));
  assert.ok(persistSrc.includes('const allowOverwriteEditedClips = Boolean(overwriteEditedClips) && !fillMissingMergeInfo;'));
});
