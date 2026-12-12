/**
 * Lightweight, zero-App-rerender live preview event bus for Inspector sliders.
 * While dragging a slider, ONLY the target overlay or audio element subscribes
 * to 'inspector:draft-preview' — preventing full-studio re-renders, localStorage
 * writes, backend syncs, and render invalidations on every pointer move.
 */

export const DRAFT_PREVIEW_EVENT = 'inspector:draft-preview';

const activeDrafts = new Map();
let draftPreviewVersion = 0;

export function dispatchDraftPreview(key, value) {
  if (!key) return;
  activeDrafts.set(key, value);
  draftPreviewVersion += 1;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(DRAFT_PREVIEW_EVENT, {
      detail: { key, value, cleared: false },
    }));
  }
}

export function clearDraftPreview(key) {
  if (!key) return;
  if (activeDrafts.delete(key)) {
    draftPreviewVersion += 1;
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(DRAFT_PREVIEW_EVENT, {
      detail: { key, value: undefined, cleared: true },
    }));
  }
}

export function getDraftPreviewVersion() {
  return draftPreviewVersion;
}

export function hasActiveSegmentSpeedDraftPreviews() {
  if (activeDrafts.size === 0) return false;
  for (const key of activeDrafts.keys()) {
    if (key.startsWith('segment-speed:')) return true;
  }
  return false;
}

export function getActiveDraftPreview(key) {
  return activeDrafts.has(key) ? activeDrafts.get(key) : undefined;
}

export function getSegmentSpeedDraftPreviewKey(segment, index) {
  const segmentKey = segment?._uid || (
    segment?.id !== undefined && segment?.id !== null ? segment.id : index
  );
  return `segment-speed:${String(segmentKey)}`;
}

export function calculateSliderValueFromPointer(clientX, trackRect, min, max, step) {
  const lower = Number(min);
  const upper = Number(max);
  const stepSize = Number(step);
  const pointerX = Number(clientX);
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || upper <= lower ||
      !Number.isFinite(pointerX) || !Number.isFinite(trackRect?.left) ||
      !Number.isFinite(trackRect?.width) || trackRect.width <= 0) {
    return Number.isFinite(lower) ? lower : 0;
  }

  const ratio = Math.max(0, Math.min(1, (pointerX - trackRect.left) / trackRect.width));
  const rawValue = lower + ratio * (upper - lower);
  const steppedValue = Number.isFinite(stepSize) && stepSize > 0
    ? lower + Math.round((rawValue - lower) / stepSize) * stepSize
    : rawValue;
  return Number(Math.max(lower, Math.min(upper, steppedValue)).toPrecision(12));
}

export function subscribeDraftPreview(keys, handler) {
  if (typeof window === 'undefined' || typeof handler !== 'function') {
    return () => {};
  }
  const keySet = new Set(Array.isArray(keys) ? keys : [keys]);
  const listener = (evt) => {
    const detail = evt?.detail;
    if (!detail || !keySet.has(detail.key)) return;
    handler(detail);
  };
  window.addEventListener(DRAFT_PREVIEW_EVENT, listener);
  return () => window.removeEventListener(DRAFT_PREVIEW_EVENT, listener);
}

/**
 * Pure state machine helper for smooth-drag range sliders (unit-testable in Node).
 * Guarantees:
 * - Zero commits during pointer drag (pointerdown -> N inputs)
 * - Exactly ONE commit on pointer release (if value changed)
 * - Immediate single commit for keyboard / non-drag changes
 * - Displayed value while dragging always comes strictly from draft, never round-tripped store value
 */
export function createSliderDragController({ onDraft, onCommit }) {
  let isDragging = false;
  let dirty = false;
  let draftValue = null;
  let startValue = null;

  return {
    getState() {
      return { isDragging, dirty, draftValue, startValue };
    },
    startDrag(currentCommittedValue) {
      isDragging = true;
      dirty = false;
      startValue = currentCommittedValue;
      draftValue = currentCommittedValue;
    },
    input(nextValue) {
      if (!Number.isFinite(nextValue)) return;
      if (isDragging) {
        dirty = true;
        draftValue = nextValue;
        onDraft?.(nextValue);
      } else {
        // Keyboard arrows or programmatic non-drag change: single immediate commit
        draftValue = null;
        dirty = false;
        onCommit?.(nextValue);
      }
    },
    endDrag() {
      if (!isDragging) return;
      const shouldCommit = dirty && Number.isFinite(draftValue);
      const finalValue = draftValue;
      isDragging = false;
      dirty = false;
      draftValue = null;
      startValue = null;
      if (shouldCommit) {
        onCommit?.(finalValue);
      }
    },
    cancelDrag() {
      isDragging = false;
      dirty = false;
      draftValue = null;
      startValue = null;
    },
  };
}
