/**
 * Frontend OCR Zone helpers — mirrors backend `ocrRoiResolver.js` thresholds
 * so the player's dashed cyan/emerald preview box matches Stage 3 RapidOCR / Vision
 * cropping coordinates 1:1.
 */

export const PORTRAIT_MAX_ASPECT = 0.85;
export const SQUARE_MAX_ASPECT = 1.15;

export const AUTO_OCR_ZONES = Object.freeze({
  portrait: Object.freeze({
    ymin: 0.58,
    ymax: 0.88,
    xmin: 0.04,
    xmax: 0.96,
    modeLabel: 'Auto 9:16',
    aspectProfile: 'portrait',
  }),
  square: Object.freeze({
    ymin: 0.70,
    ymax: 0.96,
    xmin: 0.08,
    xmax: 0.92,
    modeLabel: 'Auto 1:1',
    aspectProfile: 'square',
  }),
  landscape: Object.freeze({
    ymin: 0.80,
    ymax: 0.97,
    xmin: 0.12,
    xmax: 0.88,
    modeLabel: 'Auto 16:9',
    aspectProfile: 'landscape',
  }),
});

const PREVIEW_REF_WIDTH = 750;
const PREVIEW_REF_HEIGHT_16_9 = 421.875;
const ROI_PAD_VERTICAL = 0.02;
const ROI_PAD_HORIZONTAL = 0.04;

export function clampCoord(val, min = 0, max = 1) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function roundCoord(val) {
  return parseFloat(clampCoord(val, 0, 1).toFixed(4));
}

export function getAutoOcrZoneForAspect(srcW = 0, srcH = 0, fallbackAspectRatio = '16:9') {
  const w = Number(srcW);
  const h = Number(srcH);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    const ratio = w / h;
    if (ratio <= PORTRAIT_MAX_ASPECT) return { ...AUTO_OCR_ZONES.portrait };
    if (ratio < SQUARE_MAX_ASPECT) return { ...AUTO_OCR_ZONES.square };
    return { ...AUTO_OCR_ZONES.landscape };
  }
  if (fallbackAspectRatio === '9:16') return { ...AUTO_OCR_ZONES.portrait };
  if (fallbackAspectRatio === '1:1') return { ...AUTO_OCR_ZONES.square };
  return { ...AUTO_OCR_ZONES.landscape };
}

function pickFirstNumber(obj, keys) {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) {
      const n = Number(obj[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function normalizeAxisPair(aRaw, bRaw, minSpan) {
  if (aRaw === null || bRaw === null) return null;
  let a = roundCoord(aRaw);
  let b = roundCoord(bRaw);
  if (b < a) [a, b] = [b, a];
  return b - a >= minSpan ? [a, b] : null;
}

export function normalizeOcrZoneRegion(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled !== true) {
    return null;
  }
  const yPair = normalizeAxisPair(
    pickFirstNumber(raw, ['ymin', 'yMin', 'roiYMin']),
    pickFirstNumber(raw, ['ymax', 'yMax', 'roiYMax']),
    0.02
  );
  const xPair = normalizeAxisPair(
    pickFirstNumber(raw, ['xmin', 'xMin', 'roiXMin']),
    pickFirstNumber(raw, ['xmax', 'xMax', 'roiXMax']),
    0.05
  );
  if (!yPair || !xPair) return null;
  return { enabled: true, ymin: yPair[0], ymax: yPair[1], xmin: xPair[0], xmax: xPair[1] };
}

function deriveFromAntiTheftBlur(voiceSettings, auto, minBlurY) {
  const ribbonEnabled = voiceSettings.enableAntiTheft !== false;
  const isBlur = String(voiceSettings.antiTheftBgStyle || '').toLowerCase() === 'blur';
  const isBottom = String(voiceSettings.marqueePosition || 'bottom').toLowerCase() === 'bottom';
  if (!ribbonEnabled || !isBlur || !isBottom) return null;

  const bottomPct = clampCoord(voiceSettings.antiTheftBottomPercent ?? 2, 0, 60) / 100;
  const presetPxMap = { small: 22, medium: 28, large: 36, xlarge: 48, xxlarge: 64 };
  const rawH = Number(voiceSettings.antiTheftHeight);
  const heightPx = rawH > 0 ? rawH : (presetPxMap[voiceSettings.antiTheftSize || 'small'] || 44);
  const height = Math.min(0.35, clampCoord(heightPx, 18, 120) / PREVIEW_REF_HEIGHT_16_9);
  const y = Math.max(0, 1 - bottomPct - height);
  if (y < minBlurY) return null;

  return {
    enabled: true,
    ymin: roundCoord(y - ROI_PAD_VERTICAL),
    ymax: roundCoord(y + height + ROI_PAD_VERTICAL),
    xmin: roundCoord(auto.xmin),
    xmax: roundCoord(auto.xmax),
  };
}

function resolveCornerMaskOrigin(voiceSettings, pos, width, height) {
  if (pos === 'custom') {
    const xPct = Number(voiceSettings.cornerMaskXPercent);
    const yPct = Number(voiceSettings.cornerMaskYPercent);
    if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) return null;
    return {
      x: Math.max(0, 1 - width) * (clampCoord(xPct, 0, 100) / 100),
      y: Math.max(0, 1 - height) * (clampCoord(yPct, 0, 100) / 100),
    };
  }
  if (pos !== 'bottom-left' && pos !== 'bottom-right') return null;
  const offX = clampCoord(voiceSettings.cornerMaskOffsetX ?? 14, 0, 200) / PREVIEW_REF_WIDTH;
  const offY = clampCoord(voiceSettings.cornerMaskOffsetY ?? 14, 0, 200) / PREVIEW_REF_HEIGHT_16_9;
  return {
    x: pos === 'bottom-left' ? offX : Math.max(0, 1 - width - offX),
    y: Math.max(0, 1 - height - offY),
  };
}

function deriveFromCornerMaskBlur(voiceSettings, minBlurY) {
  if (!voiceSettings.enableCornerMask) return null;
  if (String(voiceSettings.cornerMaskStyle || '').toLowerCase() !== 'blur') return null;

  const pos = String(voiceSettings.cornerMaskPosition || 'top-right').toLowerCase();
  const width = Math.min(1, clampCoord(Number(voiceSettings.cornerMaskWidth) || 220, 60, 500) / PREVIEW_REF_WIDTH);
  const height = Math.min(1, clampCoord(Number(voiceSettings.cornerMaskHeight) || 54, 20, 200) / PREVIEW_REF_HEIGHT_16_9);
  const origin = resolveCornerMaskOrigin(voiceSettings, pos, width, height);
  if (!origin || origin.y < minBlurY) return null;

  return {
    enabled: true,
    ymin: roundCoord(origin.y - ROI_PAD_VERTICAL),
    ymax: roundCoord(origin.y + height + ROI_PAD_VERTICAL),
    xmin: roundCoord(origin.x - ROI_PAD_HORIZONTAL),
    xmax: roundCoord(origin.x + width + ROI_PAD_HORIZONTAL),
  };
}

/**
 * Derive a normalized OCR Zone from the currently active bottom Blur box
 * (Anti-Theft bottom Blur banner or Corner Mask blur box placed in the lower half).
 */
export function deriveOcrZoneFromBlurSettings(voiceSettings = {}, srcW = 0, srcH = 0, fallbackAspectRatio = '16:9') {
  if (!voiceSettings || typeof voiceSettings !== 'object') return null;
  const auto = getAutoOcrZoneForAspect(srcW, srcH, fallbackAspectRatio);
  const minBlurY = auto.aspectProfile === 'portrait' ? 0.50 : 0.65;
  return deriveFromAntiTheftBlur(voiceSettings, auto, minBlurY) || deriveFromCornerMaskBlur(voiceSettings, minBlurY);
}

/**
 * Computes the rendered video content box inside the player stage viewport
 * so normalized 0..1 OCR coordinates match the actual video frame even when letterboxed/pillarboxed.
 */
export function computeVideoContentRect(containerW, containerH, videoW, videoH, objectFit = 'contain') {
  const cw = Number(containerW);
  const ch = Number(containerH);
  const vw = Number(videoW);
  const vh = Number(videoH);
  if (objectFit === 'cover' || !cw || !ch || !vw || !vh) {
    return { leftPct: 0, topPct: 0, widthPct: 100, heightPct: 100 };
  }
  const containerRatio = cw / ch;
  const videoRatio = vw / vh;
  if (Math.abs(containerRatio - videoRatio) < 0.01) {
    return { leftPct: 0, topPct: 0, widthPct: 100, heightPct: 100 };
  }
  if (videoRatio > containerRatio) {
    // Letterboxed (black bars top/bottom)
    const renderedH = cw / videoRatio;
    const heightPct = (renderedH / ch) * 100;
    const topPct = (100 - heightPct) / 2;
    return { leftPct: 0, topPct, widthPct: 100, heightPct };
  }
  // Pillarboxed (black bars left/right)
  const renderedW = ch * videoRatio;
  const widthPct = (renderedW / cw) * 100;
  const leftPct = (100 - widthPct) / 2;
  return { leftPct, topPct: 0, widthPct, heightPct: 100 };
}
