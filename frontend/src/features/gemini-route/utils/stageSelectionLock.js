import { normalizeBatchStageKey } from './batchStageSelection.js';

export function isActiveStageSelectionLocked(stageKey = 'all', state = {}) {
  const stage = normalizeBatchStageKey(stageKey);
  const runnerStates = state.runnerStates || {};
  const isRunnerRunning = (key) => runnerStates[key]?.status === 'running';

  if (stage === 'all') return Boolean(state.isBatchExecutionActive);
  if (isRunnerRunning('all3')) return true;

  const stageLockSignals = {
    translate: [
      state.isStartingBatch,
      state.hasActiveTranslateQueue,
      state.isRepairBusy,
      isRunnerRunning('translate'),
      isRunnerRunning('repair'),
    ],
    compact: [isRunnerRunning('compact')],
    tts: [state.isGeneratingBatchTTS, isRunnerRunning('voice')],
    autofit: [isRunnerRunning('autofit')],
    demucs: [state.isSeparatingBatchDemucs, isRunnerRunning('clean_bgm')],
  };

  return (stageLockSignals[stage] || [state.isBatchExecutionActive]).some(Boolean);
}
