'use strict';

/**
 * Subtitle OCR Safe-Zone ROI Resolver.
 * Default tightened bottom-center subtitle safe zone excludes corner watermarks,
 * side brand stamps, and upper UI bars.
 * When an episode or series defines a saved bottom subtitle blur/delogo/mask region
 * (`y >= 0.65`, `height <= 0.30`), derives a padded OCR ROI (`±0.02` vertical, `±0.04` horizontal).
 */
const DEFAULT_OCR_ROI = Object.freeze({
  roiYMin: 0.80,
  roiYMax: 0.97,
  roiXMin: 0.12,
  roiXMax: 0.88,
});

const SUBTITLE_BLUR_MIN_Y = 0.65;
const SUBTITLE_BLUR_MAX_HEIGHT = 0.30;
const ROI_PAD_VERTICAL = 0.02;
const ROI_PAD_HORIZONTAL = 0.04;
const PREVIEW_REF_WIDTH = 750;
const PREVIEW_REF_HEIGHT_16_9 = 421.875;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, Number(val) || 0));
}

function round4(val) {
  return parseFloat(clamp(val, 0, 1).toFixed(4));
}

function pickProp(obj, keys) {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

function toNormalizedCoord(raw) {
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return n > 1 && n <= 100 ? n / 100 : n;
}

function normalizeBlurRegionBox(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled === false) {
    return null;
  }

  const y = toNormalizedCoord(pickProp(raw, ['y', 'yMin', 'top', 'yPercent']));
  if (y === null) return null;

  const hDirect = toNormalizedCoord(pickProp(raw, ['height', 'h', 'heightPercent']));
  const yMax = toNormalizedCoord(pickProp(raw, ['yMax', 'bottom']));
  const height = hDirect !== null ? hDirect : (yMax !== null ? yMax - y : null);
  if (height === null || height <= 0) return null;

  const xRaw = toNormalizedCoord(pickProp(raw, ['x', 'xMin', 'left', 'xPercent']));
  const x = xRaw !== null ? xRaw : DEFAULT_OCR_ROI.roiXMin;
  const wDirect = toNormalizedCoord(pickProp(raw, ['width', 'w', 'widthPercent']));
  const xMax = toNormalizedCoord(pickProp(raw, ['xMax', 'right']));
  const defaultWidth = DEFAULT_OCR_ROI.roiXMax - DEFAULT_OCR_ROI.roiXMin;
  const width = wDirect !== null ? wDirect : (xMax !== null ? xMax - x : defaultWidth);
  if (width <= 0) return null;

  return { x, y, width, height };
}

function deriveRoiFromSubtitleBlurRegion(rawRegion, defaults = DEFAULT_OCR_ROI) {
  const box = normalizeBlurRegionBox(rawRegion);
  if (!box || box.y < SUBTITLE_BLUR_MIN_Y || box.height > SUBTITLE_BLUR_MAX_HEIGHT) return null;
  if (box.y >= 1.0 || box.y + box.height <= 0) return null;

  const roiYMin = round4(box.y - ROI_PAD_VERTICAL);
  const roiYMax = round4(box.y + box.height + ROI_PAD_VERTICAL);
  const roiXMin = round4(box.x - ROI_PAD_HORIZONTAL);
  const roiXMax = round4(box.x + box.width + ROI_PAD_HORIZONTAL);

  if (roiYMax <= roiYMin + 0.02 || roiXMax <= roiXMin + 0.05) {
    return { ...defaults };
  }
  return { roiYMin, roiYMax, roiXMin, roiXMax, source: 'blur_region' };
}

function extractCornerMaskBlurBox(settings) {
  if (!settings || typeof settings !== 'object') return null;
  const enabled = Boolean(pickProp(settings, ['enableCornerMask', 'enabled']));
  const style = String(pickProp(settings, ['cornerMaskStyle', 'style']) || '').toLowerCase();
  const pos = String(pickProp(settings, ['cornerMaskPosition', 'position']) || '').toLowerCase();
  if (!enabled || style !== 'blur' || pos !== 'custom') return null;

  const xPct = Number(pickProp(settings, ['cornerMaskXPercent', 'xPercent']));
  const yPct = Number(pickProp(settings, ['cornerMaskYPercent', 'yPercent']));
  if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) return null;

  const rawW = Number(pickProp(settings, ['cornerMaskWidth', 'width'])) || 220;
  const rawH = Number(pickProp(settings, ['cornerMaskHeight', 'height'])) || 54;
  const width = Math.min(1, clamp(rawW, 60, 500) / PREVIEW_REF_WIDTH);
  const height = Math.min(1, clamp(rawH, 20, 200) / PREVIEW_REF_HEIGHT_16_9);
  if (width < 0.25) return null;

  return {
    x: Math.max(0, 1 - width) * (clamp(xPct, 0, 100) / 100),
    y: Math.max(0, 1 - height) * (clamp(yPct, 0, 100) / 100),
    width,
    height,
  };
}

function extractAntiTheftBlurBox(settings) {
  if (!settings || typeof settings !== 'object' || !settings.enableAntiTheft) return null;
  const bgStyle = String(pickProp(settings, ['antiTheftBgStyle', 'bgStyle']) || '').toLowerCase();
  const pos = String(pickProp(settings, ['marqueePosition', 'position']) || 'bottom').toLowerCase();
  if (bgStyle !== 'blur' || pos !== 'bottom') return null;

  const bottomPct = clamp(pickProp(settings, ['antiTheftBottomPercent']) ?? 2, 0, 35) / 100;
  const heightPx = Number(pickProp(settings, ['antiTheftHeight', 'ribbonHeight']));
  const refPx = Number.isFinite(heightPx) && heightPx > 0 ? clamp(heightPx, 18, 120) : 44;
  const height = Math.min(0.30, refPx / PREVIEW_REF_HEIGHT_16_9);
  return {
    x: DEFAULT_OCR_ROI.roiXMin,
    y: Math.max(0, 1 - bottomPct - height),
    width: DEFAULT_OCR_ROI.roiXMax - DEFAULT_OCR_ROI.roiXMin,
    height,
  };
}

function collectCandidateRegionsFromContainer(container) {
  if (!container || typeof container !== 'object') return [];
  const list = [];
  const singleKeys = ['subtitleBlurRegion', 'subtitleBlurBox', 'subtitleMaskRegion', 'blurRegion', 'delogoRegion', 'maskRegion'];
  for (const k of singleKeys) {
    if (container[k]) list.push(container[k]);
  }
  const arrayKeys = ['blurRegions', 'delogoRegions', 'maskRegions', 'blurBoxes', 'delogoBoxes'];
  for (const k of arrayKeys) {
    if (Array.isArray(container[k])) list.push(...container[k]);
  }
  const cornerBox = extractCornerMaskBlurBox(container.cornerMask || container);
  if (cornerBox) list.push(cornerBox);
  const antiTheftBox = extractAntiTheftBlurBox(container.antiTheft || container);
  if (antiTheftBox) list.push(antiTheftBox);
  return list;
}

function findEpisodeInSeries(series, episodeId) {
  if (!series || !Array.isArray(series.episodes) || !episodeId) return null;
  return series.episodes.find(
    (ep) => ep && (String(ep.id) === String(episodeId) || String(ep.episodeId) === String(episodeId))
  ) || null;
}

function resolveExplicitRoi(options) {
  const roiKeys = ['roiYMin', 'roiYMax', 'roiXMin', 'roiXMax'];
  if (!roiKeys.some((k) => typeof options[k] === 'number')) return null;
  return {
    roiYMin: typeof options.roiYMin === 'number' ? round4(options.roiYMin) : DEFAULT_OCR_ROI.roiYMin,
    roiYMax: typeof options.roiYMax === 'number' ? round4(options.roiYMax) : DEFAULT_OCR_ROI.roiYMax,
    roiXMin: typeof options.roiXMin === 'number' ? round4(options.roiXMin) : DEFAULT_OCR_ROI.roiXMin,
    roiXMax: typeof options.roiXMax === 'number' ? round4(options.roiXMax) : DEFAULT_OCR_ROI.roiXMax,
    source: 'explicit',
  };
}

function loadSeriesObject(options) {
  if (options.series) return options.series;
  if (!options.seriesId || typeof options.loadSeriesMetadataFn !== 'function') return null;
  try {
    return options.loadSeriesMetadataFn(options.seriesId) || null;
  } catch (_err) {
    return null;
  }
}

function resolveSubtitleOcrRoi(options = {}) {
  const explicit = resolveExplicitRoi(options);
  if (explicit) return explicit;

  const seriesObj = loadSeriesObject(options);
  const episodeObj = options.episode || findEpisodeInSeries(seriesObj, options.episodeId);
  const containers = [
    options,
    episodeObj,
    episodeObj?.voiceSettings,
    episodeObj?.videoEditSettings,
    seriesObj,
    seriesObj?.videoEditSettings,
    seriesObj?.customizeSettings,
  ];

  for (const container of containers) {
    for (const cand of collectCandidateRegionsFromContainer(container)) {
      const derived = deriveRoiFromSubtitleBlurRegion(cand, DEFAULT_OCR_ROI);
      if (derived) return derived;
    }
  }

  return { ...DEFAULT_OCR_ROI, source: 'default' };
}

module.exports = {
  DEFAULT_OCR_ROI,
  normalizeBlurRegionBox,
  deriveRoiFromSubtitleBlurRegion,
  resolveSubtitleOcrRoi,
};
