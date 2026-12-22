/**
 * Pure playback engine helpers & diagnostics for Studio video/playhead stability.
 * Zero React dependencies so every invariant can be verified directly under `node --test`.
 */

const MAX_DEBUG_EVENTS = 50;

function finiteOrNull(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function finiteOrZero(val) {
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

/**
 * Classify whether an actively playing <video> element is genuinely stalled or frame-frozen.
 * - Normal short buffering (< 3500ms) is NOT recovered via seek; after 1200ms it sets `isStalled: true`
 *   so playhead/audio hold position without racing ahead.
 * - Decoded-frame freeze: video clock advances >= 0.6s while decoded frame count stays unchanged for >= 2000ms.
 * - Sustained non-seeking media stall: zero time progress (< 0.05s) for >= 3500ms.
 * - Bounded to at most 1 recovery attempt per stall episode (`attempts < 1`).
 */
export function classifyVideoStall({
  isPlaying = false,
  paused = true,
  ended = false,
  seeking = false,
  hasError = false,
  readyState = 0,
  currentTime = 0,
  lastHealthyTime = 0,
  stuckElapsedMs = 0,
  decodedFrames = null,
  lastDecodedFrames = null,
  lastFrameProgressMs = 0,
  timeAtLastDecodedFrame = 0,
  nowMs = 0,
  lastStallEventReason = null,
  attempts = 0,
  frameFreezeMs = 2000,
  frameFreezeClockAdvanceSec = 0.6,
  stallRecoverMs = 3500,
  stallHoldMs = 1200,
} = {}) {
  if (!isPlaying || paused || ended) {
    return { shouldRecover: false, reason: null, isStalled: false };
  }

  if (hasError) {
    return {
      shouldRecover: attempts < 1,
      reason: 'media-error',
      isStalled: true,
    };
  }

  if (seeking) {
    return {
      shouldRecover: false,
      reason: null,
      isStalled: stuckElapsedMs >= stallHoldMs,
    };
  }

  const curT = finiteOrZero(currentTime);
  const healthyT = finiteOrZero(lastHealthyTime);
  const timeDelta = Math.abs(curT - healthyT);

  // 1. Decoded video frame freeze while video clock / playhead keeps advancing
  const framesNow = finiteOrNull(decodedFrames);
  const framesPrev = finiteOrNull(lastDecodedFrames);
  if (framesNow !== null && framesPrev !== null && framesNow === framesPrev) {
    const frozenMs = Math.max(0, finiteOrZero(nowMs) - finiteOrZero(lastFrameProgressMs));
    const clockAdvanceWhileFrozen = curT - finiteOrZero(timeAtLastDecodedFrame);
    if (frozenMs >= frameFreezeMs && clockAdvanceWhileFrozen >= frameFreezeClockAdvanceSec) {
      return {
        shouldRecover: attempts < 1,
        reason: 'frame-freeze',
        isStalled: true,
      };
    }
  }

  // 2. Sustained non-seeking stall with no media time progress
  if (timeDelta < 0.05) {
    if (stuckElapsedMs >= stallRecoverMs) {
      const reason = lastStallEventReason || (readyState < 3 ? 'buffer-stall' : 'decoder-stall');
      return {
        shouldRecover: attempts < 1,
        reason,
        isStalled: true,
      };
    }
    if ((readyState < 3 || lastStallEventReason === 'waiting' || lastStallEventReason === 'stalled') && stuckElapsedMs >= stallHoldMs) {
      return {
        shouldRecover: false,
        reason: lastStallEventReason || 'buffering',
        isStalled: true,
      };
    }
  }

  return { shouldRecover: false, reason: null, isStalled: false };
}

/**
 * Compute a strictly forward-safe recovery target timestamp for a stalled/frozen video.
 * NEVER returns a timestamp earlier than `Math.max(currentTime, playheadTime, lastHealthyTime)`.
 * Returns `null` if already at the physical end of the media.
 */
export function computeForwardRecoveryTarget({
  currentTime = 0,
  playheadTime = 0,
  lastHealthyTime = 0,
  duration = 0,
  nudgeSec = 0.05,
} = {}) {
  const base = Math.max(
    0,
    finiteOrZero(currentTime),
    finiteOrZero(playheadTime),
    finiteOrZero(lastHealthyTime)
  );
  const dur = finiteOrNull(duration);
  const safeNudge = Math.max(0, finiteOrZero(nudgeSec));

  if (dur !== null && dur > 0) {
    if (base >= dur - 0.15) {
      return null;
    }
    const maxAllowed = Math.max(base, dur - 0.05);
    const target = Math.min(maxAllowed, base + safeNudge);
    return Number(Math.max(base, target).toFixed(3));
  }

  return Number((base + safeNudge).toFixed(3));
}

/**
 * Guard against premature/spurious HTMLMediaElement `ended` events caused by decoder resets,
 * truncated byte ranges, or network stalls well before the real end of the episode.
 */
export function isRealEpisodeEnd({
  currentTime = 0,
  duration = 0,
  timelineTime = null,
  timelineDuration = null,
  toleranceSec = 1.5,
} = {}) {
  const mediaDur = finiteOrNull(duration);
  const tlDur = finiteOrNull(timelineDuration);
  const effDur = (mediaDur !== null && mediaDur > 0)
    ? mediaDur
    : ((tlDur !== null && tlDur > 0) ? tlDur : null);

  if (effDur === null || effDur <= 2.0) {
    return true;
  }

  const effTime = Math.max(
    finiteOrZero(currentTime),
    finiteOrZero(timelineTime)
  );
  const tol = Math.max(0.25, finiteOrZero(toleranceSec));
  return effTime >= effDur - tol;
}

/**
 * Resolve next monotonic timeline playhead value, resetting the monotonic clamp
 * whenever `seekEpoch` advances (explicit user seek, replay-from-0, or episode switch).
 */
export function resolveMonotonicPlayhead({
  mappedTime,
  lastMappedTime = 0,
  seekEpoch = 0,
  lastSeenSeekEpoch = 0,
  backwardToleranceSec = 0.02,
} = {}) {
  const validMapped = finiteOrNull(mappedTime);
  const prevMapped = finiteOrZero(lastMappedTime);
  const epochChanged = seekEpoch !== lastSeenSeekEpoch;

  if (validMapped === null) {
    return {
      nextTime: epochChanged ? 0 : prevMapped,
      didResetClamp: epochChanged,
      monotonicViolation: false,
      deltaSec: 0,
    };
  }

  if (epochChanged) {
    return {
      nextTime: Math.max(0, validMapped),
      didResetClamp: true,
      monotonicViolation: false,
      deltaSec: 0,
    };
  }

  const deltaSec = validMapped - prevMapped;
  if (deltaSec < -Math.max(0, finiteOrZero(backwardToleranceSec))) {
    return {
      nextTime: prevMapped,
      didResetClamp: false,
      monotonicViolation: true,
      deltaSec: Number(deltaSec.toFixed(4)),
    };
  }

  return {
    nextTime: Math.max(prevMapped, validMapped),
    didResetClamp: false,
    monotonicViolation: false,
    deltaSec: 0,
  };
}

function createInitialDebugState() {
  return {
    isPlaying: false,
    playheadTime: 0,
    videoCurrentTime: 0,
    duration: 0,
    seekEpoch: 0,
    isVideoStalled: false,
    decodedFrames: 0,
    readyState: 0,
    playbackRate: 1,
    currentSrc: null,
    monotonicViolationCount: 0,
    monotonicViolations: [],
    stallRecoveryCount: 0,
    stallRecoveries: [],
    srcSwitchCount: 0,
    srcSwitches: [],
    prematureEndedCount: 0,
    lastUpdatedMs: 0,
  };
}

let fallbackDebugState = null;

export function getStudioPlaybackDebug() {
  if (typeof window !== 'undefined') {
    if (!window.__studioPlaybackDebug || typeof window.__studioPlaybackDebug !== 'object') {
      window.__studioPlaybackDebug = createInitialDebugState();
    }
    return window.__studioPlaybackDebug;
  }
  if (!fallbackDebugState) {
    fallbackDebugState = createInitialDebugState();
  }
  return fallbackDebugState;
}

export function resetStudioPlaybackDebug() {
  const fresh = createInitialDebugState();
  if (typeof window !== 'undefined') {
    window.__studioPlaybackDebug = fresh;
    return window.__studioPlaybackDebug;
  }
  fallbackDebugState = fresh;
  return fallbackDebugState;
}

export function updateStudioPlaybackDebug(patch) {
  if (!patch || typeof patch !== 'object') return getStudioPlaybackDebug();
  const state = getStudioPlaybackDebug();
  Object.assign(state, patch);
  state.lastUpdatedMs = Date.now();
  return state;
}

export function recordMonotonicViolation(details = {}) {
  const state = getStudioPlaybackDebug();
  state.monotonicViolationCount += 1;
  state.monotonicViolations.push({
    at: Date.now(),
    ...details,
  });
  if (state.monotonicViolations.length > MAX_DEBUG_EVENTS) {
    state.monotonicViolations.splice(0, state.monotonicViolations.length - MAX_DEBUG_EVENTS);
  }
  state.lastUpdatedMs = Date.now();
  return state;
}

export function recordStallRecovery(details = {}) {
  const state = getStudioPlaybackDebug();
  state.stallRecoveryCount += 1;
  state.stallRecoveries.push({
    at: Date.now(),
    ...details,
  });
  if (state.stallRecoveries.length > MAX_DEBUG_EVENTS) {
    state.stallRecoveries.splice(0, state.stallRecoveries.length - MAX_DEBUG_EVENTS);
  }
  state.lastUpdatedMs = Date.now();
  return state;
}

export function recordSrcSwitch(details = {}) {
  const state = getStudioPlaybackDebug();
  state.srcSwitchCount += 1;
  state.srcSwitches.push({
    at: Date.now(),
    ...details,
  });
  if (state.srcSwitches.length > MAX_DEBUG_EVENTS) {
    state.srcSwitches.splice(0, state.srcSwitches.length - MAX_DEBUG_EVENTS);
  }
  state.lastUpdatedMs = Date.now();
  return state;
}
