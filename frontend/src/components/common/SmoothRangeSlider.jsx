import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  calculateSliderValueFromPointer,
  dispatchDraftPreview,
  clearDraftPreview,
} from '../../utils/sliderDraftPreview';
import './SmoothRangeSlider.css';

/**
 * Pointer-captured slider with local frame-batched drafts and one release commit.
 */
export default function SmoothRangeSlider({
  value,
  min,
  max,
  step = 1,
  disabled = false,
  className = '',
  style,
  title,
  previewKey = null,
  onDraftChange = null,
  onCommit,
  ...rest
}) {
  const [draftValue, setDraftValue] = useState(null);
  const rootRef = useRef(null);
  const trackRef = useRef(null);
  const isDraggingRef = useRef(false);
  const dirtyRef = useRef(false);
  const latestDraftRef = useRef(null);
  const dragStartValueRef = useRef(null);
  const activePointerIdRef = useRef(null);
  const pendingDraftRef = useRef(null);
  const animationFrameRef = useRef(null);
  const cleanupWindowRef = useRef(null);

  const onCommitRef = useRef(onCommit);
  const onDraftChangeRef = useRef(onDraftChange);
  const previewKeyRef = useRef(previewKey);

  useEffect(() => {
    onCommitRef.current = onCommit;
    onDraftChangeRef.current = onDraftChange;
    previewKeyRef.current = previewKey;
  }, [onCommit, onDraftChange, previewKey]);

  const detachWindowListeners = useCallback(() => {
    if (cleanupWindowRef.current) {
      cleanupWindowRef.current();
      cleanupWindowRef.current = null;
    }
  }, []);

  const applyDraftValue = useCallback((nextValue) => {
    if (!Number.isFinite(nextValue)) return;
    latestDraftRef.current = nextValue;
    dirtyRef.current = Math.abs(nextValue - dragStartValueRef.current) > 1e-9;
    setDraftValue(nextValue);
    onDraftChangeRef.current?.(nextValue);
    if (previewKeyRef.current) {
      dispatchDraftPreview(previewKeyRef.current, nextValue);
    }
  }, []);

  const finishDrag = useCallback((event) => {
    if (
      event &&
      activePointerIdRef.current !== null &&
      event.pointerId !== activePointerIdRef.current
    ) {
      return;
    }
    detachWindowListeners();
    if (!isDraggingRef.current) return;

    if (animationFrameRef.current !== null) {
      window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    if (pendingDraftRef.current !== null) {
      applyDraftValue(pendingDraftRef.current);
      pendingDraftRef.current = null;
    }

    const shouldCommit = dirtyRef.current && Number.isFinite(latestDraftRef.current);
    const finalValue = latestDraftRef.current;
    const pointerId = activePointerIdRef.current;
    isDraggingRef.current = false;
    dirtyRef.current = false;
    latestDraftRef.current = null;
    dragStartValueRef.current = null;
    activePointerIdRef.current = null;

    if (pointerId !== null && rootRef.current?.hasPointerCapture?.(pointerId)) {
      rootRef.current.releasePointerCapture(pointerId);
    }
    if (shouldCommit) onCommitRef.current?.(finalValue);

    setDraftValue(null);
    onDraftChangeRef.current?.(null);
    if (previewKeyRef.current) clearDraftPreview(previewKeyRef.current);
  }, [applyDraftValue, detachWindowListeners]);

  const handlePointerMove = useCallback((event) => {
    if (!isDraggingRef.current || event.pointerId !== activePointerIdRef.current) return;
    if (event.cancelable) event.preventDefault();
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect) return;

    pendingDraftRef.current = calculateSliderValueFromPointer(
      event.clientX,
      rect,
      min,
      max,
      step
    );
    if (animationFrameRef.current === null) {
      animationFrameRef.current = window.requestAnimationFrame(() => {
        animationFrameRef.current = null;
        const nextValue = pendingDraftRef.current;
        pendingDraftRef.current = null;
        if (nextValue !== null) applyDraftValue(nextValue);
      });
    }
  }, [applyDraftValue, max, min, step]);

  useEffect(() => {
    return () => {
      detachWindowListeners();
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current);
      }
      if (isDraggingRef.current && previewKeyRef.current) {
        clearDraftPreview(previewKeyRef.current);
      }
      isDraggingRef.current = false;
    };
  }, [detachWindowListeners]);

  const handlePointerDown = (event) => {
    if (disabled || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });

    detachWindowListeners();
    isDraggingRef.current = true;
    dirtyRef.current = false;
    const currentValue = Number(value);
    const startValue = Number.isFinite(currentValue) ? currentValue : Number(min) || 0;
    dragStartValueRef.current = startValue;
    latestDraftRef.current = startValue;
    activePointerIdRef.current = event.pointerId;
    pendingDraftRef.current = null;

    event.currentTarget.setPointerCapture?.(event.pointerId);
    const onWindowMove = (moveEvent) => handlePointerMove(moveEvent);
    const onWindowUp = (upEvent) => finishDrag(upEvent);
    const onWindowCancel = (cancelEvent) => finishDrag(cancelEvent);
    window.addEventListener('pointermove', onWindowMove, { passive: false });
    window.addEventListener('pointerup', onWindowUp, { passive: true });
    window.addEventListener('pointercancel', onWindowCancel, { passive: true });
    cleanupWindowRef.current = () => {
      window.removeEventListener('pointermove', onWindowMove);
      window.removeEventListener('pointerup', onWindowUp);
      window.removeEventListener('pointercancel', onWindowCancel);
    };

    const rect = trackRef.current?.getBoundingClientRect();
    if (rect) {
      applyDraftValue(calculateSliderValueFromPointer(event.clientX, rect, min, max, step));
    }
  };

  const handleKeyDown = (event) => {
    const current = Number(draftValue ?? value);
    const lower = Number(min);
    const upper = Number(max);
    const stepSize = Number(step);
    if (!Number.isFinite(current) || !Number.isFinite(lower) || !Number.isFinite(upper)) return;

    let next;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next = current - stepSize;
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next = current + stepSize;
    else if (event.key === 'PageDown') next = current - stepSize * 10;
    else if (event.key === 'PageUp') next = current + stepSize * 10;
    else if (event.key === 'Home') next = lower;
    else if (event.key === 'End') next = upper;
    else return;

    event.preventDefault();
    const nextValue = calculateSliderValueFromPointer(
      Number.isFinite(next) ? next : current,
      { left: lower, width: upper - lower },
      lower,
      upper,
      stepSize
    );
    setDraftValue(null);
    onDraftChangeRef.current?.(null);
    if (previewKeyRef.current) clearDraftPreview(previewKeyRef.current);
    onCommitRef.current?.(nextValue);
  };

  const numericMin = Number(min);
  const numericMax = Number(max);
  const numericValue = Number(draftValue ?? value);
  const safeValue = Number.isFinite(numericValue) ? numericValue : numericMin;
  const ratio = Number.isFinite(numericMin) && Number.isFinite(numericMax) && numericMax > numericMin
    ? Math.max(0, Math.min(1, (safeValue - numericMin) / (numericMax - numericMin)))
    : 0;
  const thumbCorrection = 7 - (14 * ratio);
  const thumbLeft = `calc(${ratio * 100}% ${thumbCorrection < 0 ? '-' : '+'} ${Math.abs(thumbCorrection)}px)`;
  const {
    onKeyDown: onKeyDownProp,
    ...sliderProps
  } = rest;

  return (
    <div
      {...sliderProps}
      ref={rootRef}
      role="slider"
      tabIndex={disabled ? -1 : (rest.tabIndex ?? 0)}
      aria-label={rest['aria-label'] || title || 'Range slider'}
      aria-valuemin={numericMin}
      aria-valuemax={numericMax}
      aria-valuenow={safeValue}
      aria-disabled={disabled || undefined}
      aria-orientation="horizontal"
      draggable={false}
      onDragStart={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        handleKeyDown(event);
        onKeyDownProp?.(event);
      }}
      onPointerDown={handlePointerDown}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      className={`smooth-range-slider ${className}`.trim()}
      style={{
        ...style,
        ...(style?.accentColor ? { '--smooth-slider-accent': style.accentColor } : {}),
        height: 24,
        touchAction: 'none',
        userSelect: 'none',
        WebkitUserSelect: 'none',
        cursor: disabled ? 'not-allowed' : 'pointer',
        background: 'transparent',
      }}
      title={title}
      aria-valuetext={rest['aria-valuetext']}
    >
      <div ref={trackRef} className="smooth-range-slider__track" aria-hidden="true">
        <div
          className="smooth-range-slider__fill"
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
      <div
        className="smooth-range-slider__thumb"
        aria-hidden="true"
        style={{ left: thumbLeft }}
      />
    </div>
  );
}
