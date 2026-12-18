'use strict';

/**
 * Subtitle OCR Safe-Zone ROI Resolver.
 * Priority order:
 *  1. Manual custom `ocrRegion` (`{ enabled: true, ymin, ymax, xmin, xmax }`)
 *  2. Saved bottom blur/delogo/mask region (`y >= 0.50` for portrait, `y >= 0.65` for landscape)
 *  3. Aspect-ratio-aware auto default (`9:16` portrait vs `1:1` square vs `16:9` landscape)
 */
const DEFAULT_OCR_ROI = Object.freeze({
  roiYMin: 0.80,
  roiYMax: 0.97,
  roiXMin: 0.12,
  roiXMax: 0.88,
});

const PORTRAIT_OCR_ROI = Object.freeze({
  roiYMin: 0.58,
  roiYMax: 0.88,
  roiXMin: 0.04,
  roiXMax: 0.96,
});

const SQUARE_OCR_ROI = Object.freeze({
  roiYMin: 0.70,
  roiYMax: 0.96,
  roiXMin: 0.08,
  roiXMax: 0.92,
});

const LANDSCAPE_OCR_ROI = DEFAULT_OCR_ROI;

const PORTRAIT_MAX_ASPECT = 0.85;
const SQUARE_MAX_ASPECT = 1.15;
const SUBTITLE_BLUR_MIN_Y = 0.65;
const PORTRAIT_SUBTITLE_BLUR_MIN_Y = 0.50;
const SUBTITLE_BLUR_MAX_HEIGHT = 0.30;
const PORTRAIT_SUBTITLE_BLUR_MAX_HEIGHT = 0.35;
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

function parseResolutionDims(resStr) {
  if (typeof resStr !== 'string') return null;
  const m = resStr.trim().match(/^(\d+)\s*[xX×]\s*(\d+)$/);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  return w > 0 && h > 0 ? { width: w, height: h } : null;
}

function extractDimsRatio(src) {
  if (!src || typeof src !== 'object') return null;
  const w = Number(src.videoWidth ?? src.width);
  const h = Number(src.videoHeight ?? src.height);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return w / h;
  }
  const parsed = parseResolutionDims(src.resolution);
  return parsed ? parsed.width / parsed.height : null;
}

function resolveAspectRatio(options = {}, episodeObj = null, seriesObj = null) {
  const directRatio = Number(options.aspectRatio);
  if (Number.isFinite(directRatio) && directRatio > 0) return directRatio;

  const dimSources = [
    { width: options.videoWidth ?? options.width, height: options.videoHeight ?? options.height },
    episodeObj?.video,
    episodeObj?.videoMetadata,
    episodeObj,
    seriesObj?.videoMetadata,
  ];
  for (const src of dimSources) {
    const ratio = extractDimsRatio(src);
    if (ratio !== null) return ratio;
  }
  return null;
}

function getAspectDefaultRoi(aspectRatio) {
  if (Number.isFinite(aspectRatio) && aspectRatio > 0) {
    if (aspectRatio <= PORTRAIT_MAX_ASPECT) {
      return { ...PORTRAIT_OCR_ROI, aspectProfile: 'portrait' };
    }
    if (aspectRatio < SQUARE_MAX_ASPECT) {
      return { ...SQUARE_OCR_ROI, aspectProfile: 'square' };
    }
  }
  return { ...LANDSCAPE_OCR_ROI, aspectProfile: 'landscape' };
}

function toUnitCoord(raw) {
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return n;
}

function resolveUnitAxisBounds(raw, minKeys, maxKeys, sizeKeys, minSpan) {
  const rawMin = toUnitCoord(pickProp(raw, minKeys));
  let rawMax = toUnitCoord(pickProp(raw, maxKeys));
  if (rawMax === null && rawMin !== null) {
    const size = toUnitCoord(pickProp(raw, sizeKeys));
    if (size !== null && size > 0) rawMax = rawMin + size;
  }
  if (rawMin === null || rawMax === null) return null;
  let a = round4(rawMin);
  let b = round4(rawMax);
  if (b < a) [a, b] = [b, a];
  return b - a >= minSpan ? [a, b] : null;
}

function normalizeCustomOcrRegion(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled === false) {
    return null;
  }
  const yBounds = resolveUnitAxisBounds(raw, ['ymin', 'yMin', 'roiYMin', 'top', 'y'], ['ymax', 'yMax', 'roiYMax', 'bottom'], ['height', 'h'], 0.02);
  const xBounds = resolveUnitAxisBounds(raw, ['xmin', 'xMin', 'roiXMin', 'left', 'x'], ['xmax', 'xMax', 'roiXMax', 'right'], ['width', 'w'], 0.05);
  if (!yBounds || !xBounds) return null;

  return {
    roiYMin: yBounds[0],
    roiYMax: yBounds[1],
    roiXMin: xBounds[0],
    roiXMax: xBounds[1],
    source: 'custom_ocr_region',
  };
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

function deriveRoiFromSubtitleBlurRegion(rawRegion, defaults = DEFAULT_OCR_ROI, opts = {}) {
  const minY = typeof opts.minY === 'number' ? opts.minY : SUBTITLE_BLUR_MIN_Y;
  const maxHeight = typeof opts.maxHeight === 'number' ? opts.maxHeight : SUBTITLE_BLUR_MAX_HEIGHT;
  const box = normalizeBlurRegionBox(rawRegion);
  if (!box || box.y < minY || box.height > maxHeight) return null;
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

function resolveExplicitRoi(options, defaults = DEFAULT_OCR_ROI) {
  const roiKeys = ['roiYMin', 'roiYMax', 'roiXMin', 'roiXMax'];
  if (!roiKeys.some((k) => typeof options[k] === 'number')) return null;
  return {
    roiYMin: typeof options.roiYMin === 'number' ? round4(options.roiYMin) : defaults.roiYMin,
    roiYMax: typeof options.roiYMax === 'number' ? round4(options.roiYMax) : defaults.roiYMax,
    roiXMin: typeof options.roiXMin === 'number' ? round4(options.roiXMin) : defaults.roiXMin,
    roiXMax: typeof options.roiXMax === 'number' ? round4(options.roiXMax) : defaults.roiXMax,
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

function formatOcrRoiCacheTag(roi) {
  if (!roi || typeof roi !== 'object') return '';
  const yMin = Number(roi.roiYMin ?? roi.ymin);
  const yMax = Number(roi.roiYMax ?? roi.ymax);
  const xMin = Number(roi.roiXMin ?? roi.xmin);
  const xMax = Number(roi.roiXMax ?? roi.xmax);
  if (![yMin, yMax, xMin, xMax].every(Number.isFinite)) return '';
  const fmt = (v) => clamp(v, 0, 1).toFixed(2).replace('.', 'p');
  return `roi_y${fmt(yMin)}_${fmt(yMax)}_x${fmt(xMin)}_${fmt(xMax)}`;
}

function buildFfmpegRoiCropFilter(roi) {
  const yMin = clamp(roi?.roiYMin ?? DEFAULT_OCR_ROI.roiYMin, 0, 0.98);
  const yMax = clamp(roi?.roiYMax ?? DEFAULT_OCR_ROI.roiYMax, yMin + 0.02, 1);
  const xMin = clamp(roi?.roiXMin ?? DEFAULT_OCR_ROI.roiXMin, 0, 0.95);
  const xMax = clamp(roi?.roiXMax ?? DEFAULT_OCR_ROI.roiXMax, xMin + 0.05, 1);
  const wRatio = Math.max(0.05, parseFloat((xMax - xMin).toFixed(4)));
  const hRatio = Math.max(0.02, parseFloat((yMax - yMin).toFixed(4)));
  return `crop=w=max(2\\,floor(iw*${wRatio})):h=max(2\\,floor(ih*${hRatio})):x=floor(iw*${xMin}):y=floor(ih*${yMin}):exact=1`;
}

function findFirstCustomOcrRegion(containers) {
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue;
    const custom = normalizeCustomOcrRegion(container.ocrRegion || container.ocrZone);
    if (custom) return custom;
  }
  return null;
}

function findFirstBlurDerivedRoi(containers, aspectDefaults, isPortrait) {
  const blurOpts = {
    minY: isPortrait ? PORTRAIT_SUBTITLE_BLUR_MIN_Y : SUBTITLE_BLUR_MIN_Y,
    maxHeight: isPortrait ? PORTRAIT_SUBTITLE_BLUR_MAX_HEIGHT : SUBTITLE_BLUR_MAX_HEIGHT,
  };
  for (const container of containers) {
    for (const cand of collectCandidateRegionsFromContainer(container)) {
      const derived = deriveRoiFromSubtitleBlurRegion(cand, aspectDefaults, blurOpts);
      if (derived) return derived;
    }
  }
  return null;
}

function resolveDefaultSource(aspectProfile) {
  if (aspectProfile === 'portrait') return 'auto_portrait';
  if (aspectProfile === 'square') return 'auto_square';
  return 'default';
}

function resolveSubtitleOcrRoi(options = {}) {
  const seriesObj = loadSeriesObject(options);
  const episodeObj = options.episode || findEpisodeInSeries(seriesObj, options.episodeId);
  const aspectDefaults = getAspectDefaultRoi(resolveAspectRatio(options, episodeObj, seriesObj));
  const aspectProfile = aspectDefaults.aspectProfile;

  const explicit = resolveExplicitRoi(options, aspectDefaults);
  if (explicit) return { ...explicit, aspectProfile };

  const containers = [
    options,
    episodeObj,
    episodeObj?.voiceSettings,
    episodeObj?.videoEditSettings,
    seriesObj,
    seriesObj?.videoEditSettings,
    seriesObj?.customizeSettings,
  ];

  // Priority 1: Manual custom ocrRegion saved on episode or series
  const custom = findFirstCustomOcrRegion(containers);
  if (custom) return { ...custom, aspectProfile };

  // Priority 2: Bottom blur / delogo box (y >= 0.50 portrait, y >= 0.65 landscape)
  const derived = findFirstBlurDerivedRoi(containers, aspectDefaults, aspectProfile === 'portrait');
  if (derived) return { ...derived, aspectProfile };

  // Priority 3: Aspect-aware auto default (9:16 portrait vs 1:1 square vs 16:9 landscape)
  return {
    roiYMin: aspectDefaults.roiYMin,
    roiYMax: aspectDefaults.roiYMax,
    roiXMin: aspectDefaults.roiXMin,
    roiXMax: aspectDefaults.roiXMax,
    aspectProfile,
    source: resolveDefaultSource(aspectProfile),
  };
}

module.exports = {
  DEFAULT_OCR_ROI,
  PORTRAIT_OCR_ROI,
  SQUARE_OCR_ROI,
  LANDSCAPE_OCR_ROI,
  normalizeCustomOcrRegion,
  normalizeBlurRegionBox,
  deriveRoiFromSubtitleBlurRegion,
  resolveAspectRatio,
  getAspectDefaultRoi,
  formatOcrRoiCacheTag,
  buildFfmpegRoiCropFilter,
  resolveSubtitleOcrRoi,
  resolveOcrRoi: resolveSubtitleOcrRoi,
};
