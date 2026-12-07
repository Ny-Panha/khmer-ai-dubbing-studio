import React, { useState, useRef, useEffect } from 'react';
import {
  getAutoOcrZoneForAspect,
  normalizeOcrZoneRegion,
  computeVideoContentRect,
  clampCoord,
  roundCoord,
} from '../../utils/ocrZoneUtils';
import './OcrZoneOverlay.css';

const MIN_BOX_WIDTH = 0.10;
const MIN_BOX_HEIGHT = 0.04;
const EDGE_HANDLES = ['n', 's', 'w', 'e'];
const CORNER_HANDLES = ['nw', 'ne', 'sw', 'se'];

function computeNextOcrBox(init, mode, dx, dy) {
  let { ymin, ymax, xmin, xmax } = init;
  if (mode === 'move') {
    const w = xmax - xmin;
    const h = ymax - ymin;
    xmin = clampCoord(init.xmin + dx, 0, Math.max(0, 1 - w));
    ymin = clampCoord(init.ymin + dy, 0, Math.max(0, 1 - h));
    xmax = xmin + w;
    ymax = ymin + h;
  } else {
    if (mode.includes('n')) ymin = clampCoord(init.ymin + dy, 0, init.ymax - MIN_BOX_HEIGHT);
    if (mode.includes('s')) ymax = clampCoord(init.ymax + dy, init.ymin + MIN_BOX_HEIGHT, 1);
    if (mode.includes('w')) xmin = clampCoord(init.xmin + dx, 0, init.xmax - MIN_BOX_WIDTH);
    if (mode.includes('e')) xmax = clampCoord(init.xmax + dx, init.xmin + MIN_BOX_WIDTH, 1);
  }
  return {
    enabled: true,
    ymin: roundCoord(ymin),
    ymax: roundCoord(ymax),
    xmin: roundCoord(xmin),
    xmax: roundCoord(xmax),
  };
}

function attachOcrZoneDrag({ event, mode, boundsEl, initialBox, onActiveChange, onDraft, onCommit }) {
  if (event.button !== 0 || !boundsEl) return;
  event.stopPropagation();
  event.preventDefault();

  const rect = boundsEl.getBoundingClientRect();
  const cw = Math.max(1, rect.width);
  const ch = Math.max(1, rect.height);
  const startX = event.clientX;
  const startY = event.clientY;
  const init = {
    ymin: initialBox.ymin,
    ymax: initialBox.ymax,
    xmin: initialBox.xmin,
    xmax: initialBox.xmax,
  };
  let latest = { enabled: true, ...init };
  let moved = false;

  onActiveChange(mode);

  const onMouseMove = (moveEvt) => {
    if (Math.hypot(moveEvt.clientX - startX, moveEvt.clientY - startY) >= 2) {
      moved = true;
    }
    latest = computeNextOcrBox(init, mode, (moveEvt.clientX - startX) / cw, (moveEvt.clientY - startY) / ch);
    onDraft(latest);
  };

  const onMouseUp = () => {
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    onActiveChange(null);
    onDraft(null);
    if (moved) onCommit(latest);
  };

  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);
}

function useObservedSize(ref, active) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = active ? ref.current : null;
    if (!el) return undefined;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.floor(rect.width || el.clientWidth || 0);
      const h = Math.floor(rect.height || el.clientHeight || 0);
      setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro) ro.observe(el);
    return () => { if (ro) ro.disconnect(); };
  }, [ref, active]);
  return size;
}

function OcrZoneBox({ displayBox, isCustom, autoModeLabel, activeAction, onStartInteraction }) {
  const leftPct = displayBox.xmin * 100;
  const topPct = displayBox.ymin * 100;
  const widthPct = Math.max(MIN_BOX_WIDTH * 100, (displayBox.xmax - displayBox.xmin) * 100);
  const heightPct = Math.max(MIN_BOX_HEIGHT * 100, (displayBox.ymax - displayBox.ymin) * 100);

  return (
    <div
      className={`ocr-zone-box ${isCustom ? 'is-custom' : 'is-auto'} ${activeAction ? 'is-interacting' : ''}`}
      data-testid="ocr-zone-box"
      onMouseDown={(e) => onStartInteraction(e, 'move')}
      style={{
        left: `${leftPct}%`,
        top: `${topPct}%`,
        width: `${widthPct}%`,
        height: `${heightPct}%`,
      }}
      title="អូសប្រអប់ដើម្បីផ្លាស់ទី ឬទាញគែម/ជ្រុងដើម្បីពង្រីកបង្រួមជួរអក្សរចិន"
    >
      <div className="ocr-zone-label-pill">
        <span>🎯 OCR</span>
        <span className="ocr-zone-label-mode">{isCustom ? 'Custom' : autoModeLabel}</span>
        <span className="ocr-zone-label-coords">
          Y {Math.round(displayBox.ymin * 100)}–{Math.round(displayBox.ymax * 100)}%
        </span>
      </div>

      {EDGE_HANDLES.map((edge) => (
        <div key={edge} className={`ocr-zone-edge edge-${edge}`} onMouseDown={(e) => onStartInteraction(e, edge)} />
      ))}
      {CORNER_HANDLES.map((corner) => (
        <div key={corner} className={`ocr-zone-handle handle-${corner}`} onMouseDown={(e) => onStartInteraction(e, corner)} />
      ))}
    </div>
  );
}

/**
 * Preview-only interactive OCR subtitle scan zone guide.
 * Visible ONLY while the `🎯 OCR Zone` popover is open so normal video playback stays 100% unobstructed.
 * Never burned into Proxy Preview or FFmpeg Export.
 */
export default function OcrZoneOverlay({
  visible = false,
  ocrRegion = null,
  onUpdateOcrRegion = null,
  onDraftChange = null,
  srcWidth = 0,
  srcHeight = 0,
  aspectRatio = '16:9',
  videoObjectFit = 'contain',
}) {
  const hostRef = useRef(null);
  const contentRef = useRef(null);
  const hostSize = useObservedSize(hostRef, visible);
  const [draftBox, setDraftBox] = useState(null);
  const [activeAction, setActiveAction] = useState(null);

  useEffect(() => {
    if (!visible) onDraftChange?.(null);
  }, [visible, onDraftChange]);

  if (!visible) return null;

  const autoZone = getAutoOcrZoneForAspect(srcWidth, srcHeight, aspectRatio);
  const customZone = normalizeOcrZoneRegion(ocrRegion);
  const displayBox = draftBox || customZone || autoZone;
  const isCustom = Boolean(customZone || draftBox);
  const contentRect = computeVideoContentRect(
    hostSize.width,
    hostSize.height,
    srcWidth,
    srcHeight,
    videoObjectFit
  );

  const startInteraction = (e, mode) => {
    if (!onUpdateOcrRegion) return;
    attachOcrZoneDrag({
      event: e,
      mode,
      boundsEl: contentRef.current || hostRef.current,
      initialBox: displayBox,
      onActiveChange: setActiveAction,
      onDraft: (next) => {
        setDraftBox(next);
        onDraftChange?.(next);
      },
      onCommit: onUpdateOcrRegion,
    });
  };

  return (
    <div
      ref={hostRef}
      className="ocr-zone-overlay-host"
      data-ocr-zone-overlay="true"
      data-testid="ocr-zone-overlay"
      onClick={(e) => e.stopPropagation()}
    >
      <div
        ref={contentRef}
        className="ocr-zone-video-bounds"
        style={{
          left: `${contentRect.leftPct}%`,
          top: `${contentRect.topPct}%`,
          width: `${contentRect.widthPct}%`,
          height: `${contentRect.heightPct}%`,
        }}
      >
        <OcrZoneBox
          displayBox={displayBox}
          isCustom={isCustom}
          autoModeLabel={autoZone.modeLabel}
          activeAction={activeAction}
          onStartInteraction={startInteraction}
        />
      </div>
    </div>
  );
}
