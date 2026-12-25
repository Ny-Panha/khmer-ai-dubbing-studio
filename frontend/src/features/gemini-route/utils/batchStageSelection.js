/**
 * Shared Batch Studio Stage Classification, Filtering, Selection & Redo Planner.
 * Single source of truth across ALL 5 Batch Studio tabs:
 * - 'all'       (ធ្វើទាំងអស់ / All)
 * - 'translate' (1. បកប្រែ Script / alias: 'script')
 * - 'tts'       (2. បង្កើតសំឡេង AI / alias: 'voice')
 * - 'autofit'   (3. Auto-Fit Speed)
 * - 'demucs'    (4. Clean BGM / aliases: 'bgm', 'clean_bgm')
 * Also supports 'compact' (Auto Compact) identically.
 *
 * Pure JS only (zero React imports) so hooks, components, and node:test suites share identical logic.
 */

import {
  checkEpisodeHasScript,
  checkEpisodeHasAudioReady,
  checkEpisodeHasAnyVoiceAudio,
  checkEpisodeHasDemucsReady,
  checkEpisodeHasAutoFitReady,
  checkEpisodeHasCompactReady,
  getEpisodeBrokenSummary,
  getEpisodeTranslateBucket,
  isEpisodeOcrOnlyPending,
} from '../../../components/dashboard/geminiRouteHelpers.js';

export const BATCH_STAGE_ALIASES = Object.freeze({
  all: 'all',
  all3: 'all',
  translate: 'translate',
  script: 'translate',
  tts: 'tts',
  voice: 'tts',
  autofit: 'autofit',
  demucs: 'demucs',
  bgm: 'demucs',
  clean_bgm: 'demucs',
  compact: 'compact',
});

export const STAGE_TO_RUNNER_STEP = Object.freeze({
  all: 'all3',
  translate: 'translate',
  tts: 'voice',
  autofit: 'autofit',
  demucs: 'clean_bgm',
  compact: 'compact',
});

export const VALID_STATUS_FILTERS = new Set(['all', 'todo', 'done', 'ocr_ready']);

/**
 * Extract a stable numeric sort key for an episode so queues and selections always
 * progress strictly in numerical order (EP1, EP2, ..., EP10, ..., EP32, ..., EP150).
 */
export function getEpisodeSortNumber(ep, fallbackIndex = Number.MAX_SAFE_INTEGER) {
  if (!ep) return fallbackIndex;
  const direct = Number(ep.episodeNumber);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const fromId = String(ep.id || '').match(/(\d+)/);
  if (fromId) {
    const parsed = Number(fromId[1]);
    if (Number.isFinite(parsed)) return parsed;
  }
  const fromTitle = String(ep.displayTitle || ep.title || '').match(/(\d+)/);
  if (fromTitle) {
    const parsed = Number(fromTitle[1]);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackIndex;
}

/**
 * Return a new array of episodes sorted numerically (stable on ties).
 */
export function sortEpisodesNumerically(episodes = []) {
  const list = Array.isArray(episodes) ? episodes : [];
  if (list.length <= 1) return list.slice();
  return list
    .map((ep, idx) => ({ ep, idx, num: getEpisodeSortNumber(ep, Number.MAX_SAFE_INTEGER) }))
    .sort((a, b) => (a.num !== b.num ? a.num - b.num : a.idx - b.idx))
    .map((entry) => entry.ep);
}

/**
 * Normalize any tab/step alias ('script' -> 'translate', 'voice' -> 'tts', 'bgm' -> 'demucs', etc.)
 * into the canonical Batch Studio cardStageView key.
 */
export function normalizeBatchStageKey(stageKey = 'all') {
  const key = String(stageKey || 'all').trim().toLowerCase();
  return BATCH_STAGE_ALIASES[key] || 'all';
}

/**
 * Normalize a stage status filter into 'all' | 'todo' | 'done' | 'ocr_ready'.
 * Only 'translate' supports 'ocr_ready'; all other tabs fall back to 'all'.
 */
export function normalizeStageStatusFilter(statusFilter = 'all', stageKey = 'all') {
  const normalizedStage = normalizeBatchStageKey(stageKey);
  const raw = String(statusFilter || 'all').trim().toLowerCase();
  if (!VALID_STATUS_FILTERS.has(raw)) return 'all';
  if (raw === 'ocr_ready' && normalizedStage !== 'translate') return 'all';
  return raw;
}

/**
 * Resolve runner stepType for a canonical or aliased batch tab key.
 */
export function resolveRunnerStepForStage(stageKey = 'all') {
  const normalized = normalizeBatchStageKey(stageKey);
  return STAGE_TO_RUNNER_STEP[normalized] || 'all3';
}

function isEpisodeFullyDoneDefault(ep, ctx) {
  if (typeof ctx.isEpisodeFullyDone === 'function') {
    return Boolean(ctx.isEpisodeFullyDone(ep));
  }
  const hasScript = checkEpisodeHasScript(ep);
  const hasBroken = (getEpisodeBrokenSummary(ep)?.totalBrokenCount || 0) > 0;
  const hasAudio = checkEpisodeHasAudioReady(ep, ctx.completedTtsEpIds || null, ctx.ttsLiveStats || null);
  const hasDemucs = checkEpisodeHasDemucsReady(
    ep,
    ctx.completedDemucsEpIds || null,
    ctx.demucsLiveStats || null,
    ctx.separationPreset || null
  );
  return Boolean(hasScript && !hasBroken && hasAudio && hasDemucs);
}

const STAGE_DONE_CHECKERS = Object.freeze({
  translate: (ep) => getEpisodeTranslateBucket(ep) === 'done',
  compact: (ep) => Boolean(checkEpisodeHasCompactReady(ep)),
  tts: (ep, ctx) => Boolean(
    checkEpisodeHasAudioReady(ep, ctx.completedTtsEpIds || null, ctx.ttsLiveStats || null)
  ),
  autofit: (ep) => Boolean(checkEpisodeHasAnyVoiceAudio(ep) && checkEpisodeHasAutoFitReady(ep)),
  demucs: (ep, ctx) => Boolean(
    checkEpisodeHasDemucsReady(
      ep,
      ctx.completedDemucsEpIds || null,
      ctx.demucsLiveStats || null,
      ctx.separationPreset || null,
      ctx.cleanBgmMode || null
    )
  ),
  all: isEpisodeFullyDoneDefault,
});

/**
 * Authoritative completion check for a single episode on any Batch Studio tab.
 */
export function isEpisodeDoneForBatchStage(ep, stageKey = 'all', ctx = {}) {
  if (!ep) return false;
  const stage = normalizeBatchStageKey(stageKey);
  const checker = STAGE_DONE_CHECKERS[stage] || STAGE_DONE_CHECKERS.all;
  return checker(ep, ctx || {});
}

/**
 * Classify an episode into a mutually exclusive bucket for the active tab:
 * - 'done'      (បានធ្វើ)
 * - 'todo'      (មិនទាន់ធ្វើ)
 * - 'ocr_ready' (Step 1 only: extracted Chinese .SRT awaiting Khmer translation)
 */
export function getEpisodeStageBucket(ep, stageKey = 'all', ctx = {}) {
  const stage = normalizeBatchStageKey(stageKey);
  if (stage === 'translate') {
    return getEpisodeTranslateBucket(ep);
  }
  return isEpisodeDoneForBatchStage(ep, stage, ctx) ? 'done' : 'todo';
}

export function partitionTranslateFallbackTargets(episodes = []) {
  const unscripted = [];
  const brokenText = [];

  for (const ep of Array.isArray(episodes) ? episodes : []) {
    if (!checkEpisodeHasScript(ep)) {
      unscripted.push(ep);
    } else if (!isEpisodeOcrOnlyPending(ep) && (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0) > 0) {
      brokenText.push(ep);
    }
  }

  return { unscripted, brokenText };
}

/**
 * Compute uniform counts and ordered ID lists across ALL 5 tabs (including 'all'!).
 */
export function computeUnifiedStageSummary(episodes = [], stageKey = 'all', ctx = {}) {
  const safeEpisodes = sortEpisodesNumerically(episodes);
  const stage = normalizeBatchStageKey(stageKey);
  const allIds = [];
  const doneIds = [];
  const todoIds = [];
  const ocrReadyIds = [];

  for (const ep of safeEpisodes) {
    if (!ep || ep.id === undefined || ep.id === null) continue;
    allIds.push(ep.id);
    const bucket = getEpisodeStageBucket(ep, stage, ctx);
    if (bucket === 'done') {
      doneIds.push(ep.id);
    } else if (bucket === 'ocr_ready') {
      ocrReadyIds.push(ep.id);
    } else {
      todoIds.push(ep.id);
    }
  }

  return {
    stageKey: stage,
    total: allIds.length,
    done: doneIds.length,
    todo: todoIds.length,
    ocrReady: ocrReadyIds.length,
    allIds,
    doneIds,
    todoIds,
    ocrReadyIds,
  };
}

/**
 * Single-source-of-truth sidebar & overview stage stats shared by
 * useDubbingFeature, DubbingStepCardsBar, and BatchStageFocusBar.
 * Uses the exact same stage readiness predicates as computeUnifiedStageSummary
 * so left sidebar counts and top filter bar counts always match 100%.
 */
export function computeBatchSidebarStats(episodes = [], ctx = {}) {
  const epList = Array.isArray(episodes) ? episodes : [];
  const total = epList.length;
  const translateSummary = computeUnifiedStageSummary(epList, 'translate', ctx);
  const compactSummary = computeUnifiedStageSummary(epList, 'compact', ctx);
  const voiceSummary = computeUnifiedStageSummary(epList, 'tts', ctx);
  const autofitSummary = computeUnifiedStageSummary(epList, 'autofit', ctx);
  const demucsSummary = computeUnifiedStageSummary(epList, 'demucs', ctx);
  const allSummary = computeUnifiedStageSummary(epList, 'all', ctx);

  const scriptedCount = translateSummary.done;
  const ocrReadyCount = translateSummary.ocrReady;
  const stage1DoneCount = scriptedCount + ocrReadyCount;
  const compactCount = compactSummary.done;
  const voicedCount = voiceSummary.done;
  const anyVoicedCount = epList.filter((ep) => checkEpisodeHasAnyVoiceAudio(ep)).length;
  const autofitCount = autofitSummary.done;
  const cleanBgmCount = demucsSummary.done;
  const allDoneCount = allSummary.done;

  return {
    total,
    scriptedCount,
    ocrReadyCount,
    stage1DoneCount,
    compactCount,
    voicedCount,
    anyVoicedCount,
    autofitCount,
    cleanBgmCount,
    allDoneCount,
    translatePercent: total > 0 ? Math.round((scriptedCount / total) * 100) : 0,
    stage1Percent: total > 0 ? Math.round((stage1DoneCount / total) * 100) : 0,
    compactPercent: total > 0 ? Math.min(100, Math.round((compactCount / total) * 100)) : 0,
    voicePercent: total > 0 ? Math.round((voicedCount / total) * 100) : 0,
    autofitPercent: anyVoicedCount > 0 ? Math.round((autofitCount / anyVoicedCount) * 100) : (total > 0 && anyVoicedCount === 0 ? 0 : 100),
    cleanBgmPercent: total > 0 ? Math.round((cleanBgmCount / total) * 100) : 0,
    allDonePercent: total > 0 ? Math.round((allDoneCount / total) * 100) : 0,
  };
}

/**
 * Filter Episode Queue entries uniformly for ALL 5 tabs (including 'all').
 * Keeps legacy `episodeFilterMode === 'incomplete'` compatibility when `stageStatusFilter === 'all'` on `'all'`.
 */
export function filterUnifiedVisibleEpisodes(
  episodes = [],
  { stageKey = 'all', statusFilter = 'all', episodeFilterMode = 'all', ctx = {} } = {}
) {
  const safeEpisodes = sortEpisodesNumerically(episodes);
  const stage = normalizeBatchStageKey(stageKey);
  const normalizedFilter = normalizeStageStatusFilter(statusFilter, stage);
  const allEntries = safeEpisodes.map((ep, origIdx) => ({ ep, origIdx }));

  if (normalizedFilter !== 'all') {
    return allEntries.filter(({ ep }) => getEpisodeStageBucket(ep, stage, ctx) === normalizedFilter);
  }
  if (stage === 'all' && episodeFilterMode === 'incomplete') {
    return allEntries.filter(({ ep }) => getEpisodeStageBucket(ep, 'all', ctx) === 'todo');
  }
  return allEntries;
}

/**
 * Compute the exact Set of episode IDs to select for a filter or quick-select action:
 * - 'all'       -> ALL episodes in the active tab (INCLUDING already-done episodes — Select All for Redo!)
 * - 'done'      -> ALL completed episodes for the active tab (Select Done for Redo!)
 * - 'todo'      -> ONLY pending/not-done episodes for the active tab (Safe for normal Run!)
 * - 'ocr_ready' -> Step 1 Chinese .SRT episodes
 * - 'none'      -> empty Set (Deselect All)
 */
export function computeSelectionForStageMode(episodes = [], stageKey = 'all', mode = 'all', ctx = {}) {
  if (mode === 'none' || mode === 'clear') {
    return new Set();
  }
  const summary = computeUnifiedStageSummary(episodes, stageKey, ctx);
  if (mode === 'todo' || mode === 'pending') {
    return new Set(summary.todoIds);
  }
  if (mode === 'done' || mode === 'completed') {
    return new Set(summary.doneIds);
  }
  if (mode === 'ocr_ready') {
    return new Set(summary.ocrReadyIds);
  }
  // 'all' / 'all_for_redo': explicitly selects ALL episodes including already-done episodes
  return new Set(summary.allIds);
}

/**
 * Compute filter + selection transition when clicking a filter pill or quick-select button
 * inside the Episode Queue toolbar.
 */
export function buildStageFilterTransition({
  episodes = [],
  stageKey = 'all',
  targetFilter = 'all',
  syncSelection = true,
  ctx = {},
} = {}) {
  const stage = normalizeBatchStageKey(stageKey);
  const nextStatusFilter = normalizeStageStatusFilter(targetFilter, stage);
  const nextEpisodeFilterMode = stage === 'all' && nextStatusFilter === 'todo' ? 'incomplete' : 'all';
  const nextSelectedIds = syncSelection
    ? computeSelectionForStageMode(episodes, stage, nextStatusFilter, ctx)
    : null;

  return {
    cardStageView: stage,
    stageStatusFilter: nextStatusFilter,
    episodeFilterMode: nextEpisodeFilterMode,
    selectedIds: nextSelectedIds,
  };
}

function getValidSelectedIdSet(episodes, currentSelectedIds) {
  const safeSelected = currentSelectedIds instanceof Set
    ? currentSelectedIds
    : new Set(currentSelectedIds || []);
  const validEpIdSet = new Set((Array.isArray(episodes) ? episodes : []).map((ep) => ep?.id).filter(Boolean));
  const result = new Set();
  for (const id of safeSelected) {
    if (validEpIdSet.has(id)) result.add(id);
  }
  return result;
}

function setsHaveSameIds(idSet, idList) {
  if (!Array.isArray(idList) || idSet.size !== idList.length) return false;
  for (const id of idList) {
    if (!idSet.has(id)) return false;
  }
  return true;
}

function isSupersetOfNonEmptyIds(idSet, idList) {
  if (!Array.isArray(idList) || idList.length === 0 || idSet.size < idList.length) return false;
  for (const id of idList) {
    if (!idSet.has(id)) return false;
  }
  return true;
}

function resolveNextStageOnTabClick(currentStageKey, targetStageKey, toggleToAllOnSameStage) {
  const curStage = normalizeBatchStageKey(currentStageKey);
  const rawTarget = normalizeBatchStageKey(targetStageKey);
  if (rawTarget === 'all') return 'all';
  return toggleToAllOnSameStage && curStage === rawTarget ? 'all' : rawTarget;
}

/**
 * Compute next state when switching between any of the 5 left-sidebar tabs.
 * Preserves an intentional manual non-empty subset selection when coming from 'all' filter,
 * while refreshing selection to the target stage's pending episodes (or all episodes when 100% done)
 * whenever the previous selection was empty, came from a non-'all' filter, or matched the previous
 * stage's own bucket selection (e.g. switching from Step 2 Voice's 80 pending EPs to Step 4 Clean BGM's
 * 118 pending EPs must NOT keep Step 2's subset and skip earlier unfinished Clean BGM episodes).
 */
export function buildStageTabSwitchTransition(params = {}) {
  const episodes = params.episodes || [];
  const curStage = normalizeBatchStageKey(params.currentStageKey);
  const nextStage = resolveNextStageOnTabClick(
    params.currentStageKey,
    params.targetStageKey,
    params.toggleToAllOnSameStage !== false
  );
  const previousStatusFilter = params.previousStatusFilter || 'all';
  const ctx = params.ctx || {};
  const validSelectedSet = getValidSelectedIdSet(episodes, params.currentSelectedIds);
  const validSelectedCount = validSelectedSet.size;

  let matchesPreviousStageBucket = false;
  if (curStage !== nextStage && validSelectedCount > 0) {
    const prevSummary = computeUnifiedStageSummary(episodes, curStage, ctx);
    matchesPreviousStageBucket = Boolean(
      setsHaveSameIds(validSelectedSet, prevSummary.allIds) ||
      setsHaveSameIds(validSelectedSet, prevSummary.todoIds) ||
      setsHaveSameIds(validSelectedSet, prevSummary.doneIds) ||
      setsHaveSameIds(validSelectedSet, prevSummary.ocrReadyIds) ||
      isSupersetOfNonEmptyIds(validSelectedSet, prevSummary.todoIds)
    );
  }

  let nextSelectedIds = null;
  if (previousStatusFilter !== 'all' || validSelectedCount === 0 || matchesPreviousStageBucket) {
    const nextSummary = computeUnifiedStageSummary(episodes, nextStage, ctx);
    nextSelectedIds = nextSummary.todoIds.length > 0
      ? new Set(nextSummary.todoIds)
      : new Set(nextSummary.allIds);
  }

  return {
    cardStageView: nextStage,
    stageStatusFilter: 'all',
    episodeFilterMode: 'all',
    selectedIds: nextSelectedIds,
  };
}

/**
 * Technical prerequisite check for whether a selected episode can execute a given step at all.
 * Note: Already-done episodes ALWAYS pass this check so Redo NEVER skips completed episodes.
 */
export function isEpisodeEligibleForStageExecution(ep, stageKey = 'all') {
  if (!ep) return false;
  const stage = normalizeBatchStageKey(stageKey);
  if (stage === 'tts' || stage === 'compact') {
    return checkEpisodeHasScript(ep);
  }
  if (stage === 'autofit') {
    return Boolean(checkEpisodeHasScript(ep) && checkEpisodeHasAnyVoiceAudio(ep));
  }
  return true;
}

function partitionEpisodesByBucket(episodes, stage, ctx) {
  const done = [];
  const todo = [];
  const ocrReady = [];
  for (const ep of episodes) {
    const bucket = getEpisodeStageBucket(ep, stage, ctx);
    if (bucket === 'done') done.push(ep);
    else if (bucket === 'ocr_ready') ocrReady.push(ep);
    else todo.push(ep);
  }
  return { done, todo, ocrReady };
}

/**
 * Resolve exact target episode arrays for BOTH Normal Run (pending-only) and Redo (force: true)
 * uniformly across ALL 5 tabs ('all', 'translate', 'tts', 'autofit', 'demucs') plus 'compact'.
 *
 * Key guarantees:
 * 1. Normal Run (`runPendingTargets`) NEVER includes already-done episodes.
 * 2. Redo (`redoTargets`) uses the explicitly selected episodes (including completed ones from 'all' or 'done')
 *    and NEVER drops already-done episodes — even when mixed with pending episodes.
 * 3. When 0 episodes are selected, `canRedo` is false and `redoTargets` is `[]` (no silent fallback to all episodes).
 */
export function resolveStageActionTargets(params = {}) {
  const safeEpisodes = sortEpisodesNumerically(params.episodes);
  const stage = normalizeBatchStageKey(params.stageKey);
  const ctx = params.ctx || {};
  const selectedSet = params.selectedEpIds instanceof Set
    ? params.selectedEpIds
    : new Set(params.selectedEpIds || []);

  const summary = computeUnifiedStageSummary(safeEpisodes, stage, ctx);
  const selectedEpisodes = safeEpisodes.filter((ep) => ep && selectedSet.has(ep.id));
  const hasSelection = selectedEpisodes.length > 0;
  const selectedBuckets = partitionEpisodesByBucket(selectedEpisodes, stage, ctx);

  // Redo targets: ONLY explicitly selected episodes that meet hard step prerequisites (never skips done!)
  const redoTargets = selectedEpisodes.filter((ep) => isEpisodeEligibleForStageExecution(ep, stage));
  const redoBuckets = partitionEpisodesByBucket(redoTargets, stage, ctx);

  // Normal Run targets: STRICTLY pending episodes (never re-runs done episodes)
  const runScope = hasSelection ? selectedEpisodes : safeEpisodes;
  const runPendingTargets = runScope.filter(
    (ep) => getEpisodeStageBucket(ep, stage, ctx) === 'todo' && isEpisodeEligibleForStageExecution(ep, stage)
  );
  const runUnscriptedTargets = stage === 'translate'
    ? runScope.filter((ep) => !checkEpisodeHasScript(ep))
    : [];
  const runBrokenTextTargets = stage === 'translate'
    ? runScope.filter((ep) => !isEpisodeOcrOnlyPending(ep) && (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0) > 0)
    : [];
  const seriesPendingTargets = safeEpisodes.filter(
    (ep) => getEpisodeStageBucket(ep, stage, ctx) === 'todo' && isEpisodeEligibleForStageExecution(ep, stage)
  );

  return {
    stageKey: stage,
    runnerStep: resolveRunnerStepForStage(stage),
    summary,
    hasSelection,
    selectedCount: selectedEpisodes.length,
    selectedEpisodes,
    selectedDoneEpisodes: selectedBuckets.done,
    selectedTodoEpisodes: selectedBuckets.todo,
    selectedOcrReadyEpisodes: selectedBuckets.ocrReady,
    runPendingTargets,
    runUnscriptedTargets,
    runBrokenTextTargets,
    seriesPendingTargets,
    redoTargets,
    redoDoneCount: redoBuckets.done.length,
    redoTodoCount: redoBuckets.todo.length,
    redoOcrReadyCount: redoBuckets.ocrReady.length,
    canRunPending: runPendingTargets.length > 0,
    canRedo: redoTargets.length > 0,
  };
}

/**
 * Build the exact dispatch payload `{ stepType, episodes, options }` for Redo (`ធ្វើឡើងវិញ`)
 * across ALL 5 tabs. Returns `null` when nothing eligible is selected.
 */
export function buildStageRedoDispatch(params = {}) {
  const setupOptions = params.setupOptions || {};
  const ctx = params.ctx || {};
  const resolvedPreset = params.separationPreset || setupOptions.separationPreset || ctx.separationPreset || 'turbo';
  const plan = resolveStageActionTargets({
    episodes: params.episodes || [],
    stageKey: params.stageKey || 'all',
    selectedEpIds: params.selectedEpIds || new Set(),
    ctx: { ...ctx, separationPreset: resolvedPreset },
  });

  if (!plan.canRedo) return null;

  return {
    stageKey: plan.stageKey,
    stepType: plan.runnerStep,
    episodes: plan.redoTargets,
    options: {
      ...setupOptions,
      separationPreset: resolvedPreset,
      force: true,
      forceRegen: true,
      confirmed: true,
      overwriteEditedClips: true,
    },
    counts: {
      total: plan.redoTargets.length,
      done: plan.redoDoneCount,
      todo: plan.redoTodoCount,
      ocrReady: plan.redoOcrReadyCount,
    },
  };
}

function formatRedoBreakdownText(plan) {
  const parts = [];
  if (plan.redoDoneCount > 0) parts.push(`${plan.redoDoneCount} ភាគបានធ្វើ`);
  if (plan.redoOcrReadyCount > 0) parts.push(`${plan.redoOcrReadyCount} ភាគមាន SRT ចិន`);
  if (plan.redoTodoCount > 0) parts.push(`${plan.redoTodoCount} ភាគមិនទាន់ធ្វើ`);
  return parts.length > 0 ? ` (${parts.join(' + ')})` : '';
}

function resolveRedoDialogCopy(stageKey, { count, breakdownText, isOcrOnly, presetLabel }) {
  const copyByStage = {
    all: {
      badge: 'REDO ALL STEPS',
      title: 'ធ្វើឡើងវិញទាំងអស់ (Script + សំឡេង AI + Clean BGM)?',
      message: `នឹងដំណើរការធ្វើឡើងវិញ (Force) លើទាំង ${count} ភាគដែលបានជ្រើស${breakdownText} — ទិន្នន័យចាស់នៃភាគទាំងនេះ (រួមទាំងឃ្លាដែលបានកែដោយដៃ) នឹងត្រូវបង្កើតជាន់ឡើងវិញ។`,
    },
    translate: {
      badge: isOcrOnly ? 'RE-RUN .SRT' : 'RE-TRANSLATE',
      title: isOcrOnly ? 'ចាប់ Subtitle ចិន (.SRT) ឡើងវិញ?' : 'បកប្រែ Script ឡើងវិញ?',
      message: `នឹង${isOcrOnly ? 'ចាប់ Subtitle ចិន (.SRT)' : 'បកប្រែ Script'}ឡើងវិញលើទាំង ${count} ភាគដែលបានជ្រើស${breakdownText}។ Script ចាស់នៃភាគដែលបានជ្រើស (រួមទាំងឃ្លាដែលបានកែដោយដៃ) នឹងត្រូវសរសេរជាន់ឡើងវិញ។`,
    },
    tts: {
      badge: 'RE-VOICE',
      title: 'បង្កើតសំឡេង AI ឡើងវិញ?',
      message: `នឹងបង្កើតសំឡេង AI ឡើងវិញលើទាំង ${count} ភាគដែលបានជ្រើស${breakdownText}។ សំឡេងចាស់នឹងត្រូវលុបចេញ ដើម្បីបង្កើតសំឡេងថ្មី ដោយរក្សាទុក Script ដដែល។`,
    },
    autofit: {
      badge: 'RE-AUTOFIT',
      title: 'Auto-Fit Speed ឡើងវិញ?',
      message: `នឹងគណនា និងតម្រៀប Auto-Fit Speed ឡើងវិញលើទាំង ${count} ភាគដែលបានជ្រើស${breakdownText}។`,
    },
    demucs: {
      badge: 'RE-CLEAN BGM',
      title: `បំបែក Clean BGM (${presetLabel}) ឡើងវិញ?`,
      message: `នឹងបំបែក Clean BGM (${presetLabel}) ឡើងវិញ (Force) លើទាំង ${count} ភាគដែលបានជ្រើស${breakdownText}។`,
    },
    compact: {
      badge: 'RE-COMPACT',
      title: 'បម្លែង Script ខ្លីចំអត្ថន័យឡើងវិញ?',
      message: `នឹងបម្លែង Script ខ្លីចំអត្ថន័យឡើងវិញលើទាំង ${count} ភាគដែលបានជ្រើស${breakdownText}។`,
    },
  };
  return copyByStage[stageKey] || copyByStage.all;
}

/**
 * Build a uniform Khmer confirmation dialog config for Redo (`ធ្វើឡើងវិញ`) across ALL 5 tabs.
 */
export function buildStageRedoConfirmDialog(plan, opts = {}) {
  const targets = plan?.redoTargets;
  if (!Array.isArray(targets) || targets.length === 0) return null;
  const count = targets.length;
  const meta = resolveRedoDialogCopy(plan.stageKey, {
    count,
    breakdownText: formatRedoBreakdownText(plan),
    isOcrOnly: opts.pipelineMode === 'ocr_only',
    presetLabel: opts.separationPreset === 'fight_sfx' ? 'Fight SFX' : (opts.separationPreset === 'ffmpeg_fast' ? 'FFmpeg Fast' : 'Demucs Turbo'),
  });
  return {
    variant: 'warning',
    badge: meta.badge,
    title: meta.title,
    message: meta.message,
    confirmLabel: `ធ្វើឡើងវិញទាំង ${count} ភាគ`,
    cancelLabel: 'បោះបង់',
  };
}

// Keep repairs separate so a mixed selection never regenerates valid dialogue.
export async function runPendingScriptGroups(unscripted, broken, options, run) {
  if (unscripted.length) {
    const result = await run('translate', unscripted, options);
    if (!result?.completed || options.generationMode !== 'fast_ocr') return result;
  }
  if (broken.length && !options.ocrOnly) return run('repair', broken, options);
}

/**
 * Build a minimal episode state patch that clears old output/status for a forced rerun ("Again / ធ្វើឡើងវិញ")
 * of the selected step BEFORE execution begins, so done counts drop immediately and cards flip to Running/Queued.
 */
export function buildEpisodeForceRerunClearPatch(ep, stepType = 'all3', options = {}) {
  if (!ep || typeof ep !== 'object') return null;
  const normalizedStage = normalizeBatchStageKey(stepType);
  const preset = String(options?.separationPreset || ep.separationPreset || 'turbo').trim().toLowerCase();
  const patch = {};
  const nextSummary = ep.summaryStats && typeof ep.summaryStats === 'object'
    ? { ...ep.summaryStats }
    : null;
  let summaryChanged = false;

  const applyDemucsClear = () => {
    const prevArtifacts = ep.separationArtifacts && typeof ep.separationArtifacts === 'object'
      ? { ...ep.separationArtifacts }
      : null;
    if (prevArtifacts) {
      delete prevArtifacts[preset];
      patch.separationArtifacts = prevArtifacts;
    }
    const prevReady = Array.isArray(ep.separationPresetsReady) ? ep.separationPresetsReady : [];
    const remainingPresets = prevReady.filter((p) => String(p || '').trim().toLowerCase() !== preset);
    patch.separationPresetsReady = remainingPresets;
    const activePreset = String(ep.separationPreset || 'turbo').trim().toLowerCase();
    if (remainingPresets.length === 0 || activePreset === preset) {
      const fallbackPreset = remainingPresets[0] || null;
      const fallbackArt = (fallbackPreset && prevArtifacts && prevArtifacts[fallbackPreset]) || null;
      patch.bgmAudioUrl = fallbackArt?.bgmAudioUrl || null;
      patch.cleanBgmUrl = fallbackArt?.bgmAudioUrl || null;
      patch.cleanBgmPath = fallbackArt?.cleanBgmPath || null;
      patch.isDemucsDone = Boolean(fallbackArt);
      patch.hasDemucs = Boolean(fallbackArt);
      patch.cleanBgmMode = fallbackArt?.cleanBgmMode || null;
      if (fallbackPreset) {
        patch.separationPreset = fallbackPreset;
      }
    }
  };

  const applyAutoFitClear = () => {
    patch.autoFitted = false;
    patch.autoFitVersion = null;
    patch.autoFitClearedForRerun = true;
    if (ep.scriptData && typeof ep.scriptData === 'object') {
      patch.scriptData = {
        ...(patch.scriptData || ep.scriptData),
        autoFitted: false,
        autoFitVersion: null,
      };
    }
    if (nextSummary) {
      nextSummary.af = 0;
      summaryChanged = true;
    }
  };

  const applyVoiceClear = () => {
    patch.audioGenerated = false;
    patch.hasAudio = false;
    patch.fullAudioUrl = null;
    patch.fullAudioPath = null;
    patch.masterAudioSignature = null;
    patch.audioOutdated = true;
    patch.isAudioOutdated = true;
    patch.autoFitted = false;
    patch.autoFitClearedForRerun = true;
    if (ep.scriptData && typeof ep.scriptData === 'object') {
      const baseScript = patch.scriptData || ep.scriptData;
      const nextSegs = Array.isArray(baseScript.segments)
        ? baseScript.segments.map((seg) => (
            seg && typeof seg === 'object'
              ? { ...seg, audioOutdated: true, ttsStatus: seg.skipTts || seg.skipTTS ? seg.ttsStatus : 'outdated' }
              : seg
          ))
        : undefined;
      patch.scriptData = {
        ...baseScript,
        autoFitted: false,
        ...(nextSegs ? { segments: nextSegs } : {}),
      };
    }
    if (nextSummary) {
      const spokenTotal = Number(nextSummary.sc ?? nextSummary.n ?? 0) || 0;
      nextSummary.ar = 0;
      nextSummary.vr = 0;
      nextSummary.vm = spokenTotal;
      nextSummary.af = 0;
      summaryChanged = true;
    }
  };

  const applyCompactClear = () => {
    patch.autoCompacted = false;
    if (ep.scriptData && typeof ep.scriptData === 'object') {
      patch.scriptData = {
        ...(patch.scriptData || ep.scriptData),
        autoCompacted: false,
      };
    }
    if (nextSummary) {
      nextSummary.cm = 0;
      summaryChanged = true;
    }
  };

  const applyTranslateClear = () => {
    patch.hasScript = false;
    patch.segmentCount = 0;
    patch.scriptData = null;
    patch.scriptSegments = [];
    patch.audioGenerated = false;
    patch.hasAudio = false;
    patch.fullAudioUrl = null;
    patch.fullAudioPath = null;
    patch.autoFitted = false;
    patch.autoFitClearedForRerun = true;
    if (nextSummary) {
      nextSummary.n = 0;
      nextSummary.tb = 0;
      nextSummary.vb = 0;
      nextSummary.b = 0;
      nextSummary.av = 0;
      nextSummary.ar = 0;
      nextSummary.vr = 0;
      nextSummary.sc = 0;
      nextSummary.vm = 0;
      nextSummary.af = 0;
      nextSummary.cm = 0;
      nextSummary.ocr = 0;
      summaryChanged = true;
    }
  };

  if (normalizedStage === 'demucs') {
    applyDemucsClear();
  } else if (normalizedStage === 'tts') {
    applyVoiceClear();
  } else if (normalizedStage === 'autofit') {
    applyAutoFitClear();
  } else if (normalizedStage === 'compact') {
    applyCompactClear();
  } else if (normalizedStage === 'translate') {
    applyTranslateClear();
  } else if (normalizedStage === 'all') {
    applyTranslateClear();
    applyDemucsClear();
  } else {
    return null;
  }

  if (summaryChanged && nextSummary) {
    patch.summaryStats = nextSummary;
  }
  return patch;
}

export function applyEpisodeForceRerunClear(ep, stepType = 'all3', options = {}) {
  const patch = buildEpisodeForceRerunClearPatch(ep, stepType, options);
  if (!patch) return ep;
  return { ...ep, ...patch };
}
