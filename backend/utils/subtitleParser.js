/**
 * Subtitle Parser Utility for Khmer AI Dubbing Studio
 * Parses standard .srt and .json subtitle files into Canonical Segments.
 * Robust against Windows \r\n, comma/dot millisecond formats, and malformed blocks.
 */

const { createCanonicalSegment, parseTimeToSeconds, GENERATION_MODES } = require('../services/pipeline/pipelineTypes');

const KHMER_UNICODE_REGEX = /[\u1780-\u17FF]/;

/**
 * Check if text contains Khmer Unicode characters
 * @param {string} str
 * @returns {boolean}
 */
function isKhmerText(str = '') {
  return KHMER_UNICODE_REGEX.test(String(str || ''));
}

/**
 * Parse an SRT timestamp string (e.g. "00:01:23,456" or "00:01:23.456") into float seconds.
 * 
 * @param {string} timeStr
 * @returns {number}
 */
function parseSrtTimestamp(timeStr = '') {
  if (!timeStr || typeof timeStr !== 'string') return NaN;
  const clean = timeStr.trim().split(/\s+/)[0].replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    const hours = parseFloat(parts[0]);
    const mins = parseFloat(parts[1]);
    const secs = parseFloat(parts[2]);
    if (isNaN(hours) || isNaN(mins) || isNaN(secs)) return NaN;
    return parseFloat((hours * 3600 + mins * 60 + secs).toFixed(2));
  }
  if (parts.length === 2) {
    const mins = parseFloat(parts[0]);
    const secs = parseFloat(parts[1]);
    if (isNaN(mins) || isNaN(secs)) return NaN;
    return parseFloat((mins * 60 + secs).toFixed(2));
  }
  const val = parseFloat(clean);
  return isNaN(val) ? NaN : parseFloat(val.toFixed(2));
}

/**
 * Parse .srt subtitle text content into an array of canonical segments.
 * 
 * @param {string} srtText - Raw SRT text
 * @param {string} [mode=GENERATION_MODES.FAST_OCR]
 * @param {object} [options={}] - { importMode: 'auto'|'khmer_direct'|'chinese_translate'|'import_only', subtitleLanguage: 'auto'|'khmer'|'chinese', skipTranslation: boolean }
 * @returns {{ success: boolean, segments: Array<object>, warnings: Array<string> }}
 */
function parseSrtContent(srtText = '', mode = GENERATION_MODES.FAST_OCR, options = {}) {
  const {
    importMode = 'auto',
    subtitleLanguage = 'auto',
    skipTranslation = false,
  } = options;
  const warnings = [];
  if (!srtText || typeof srtText !== 'string' || srtText.trim().length === 0) {
    return { success: false, segments: [], warnings: ['SRT file is empty or invalid.'] };
  }

  // Strip UTF-8 BOM and normalize line endings
  const normalized = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n\s*\n+/);
  const fileHasKhmer = blocks.some((block) => {
    const lines = block.trim().split('\n').map((line) => line.trim()).filter(Boolean);
    const timeLineIdx = lines.findIndex((line) => line.includes('-->'));
    if (timeLineIdx === -1) return false;
    const text = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]+\}/g, '')
      .trim();
    return isKhmerText(text);
  });
  const rawSegments = [];

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const block = blocks[bIdx].trim();
    if (!block) continue;

    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) {
      warnings.push(`Block ${bIdx + 1} skipped: insufficient lines (${lines.length}).`);
      continue;
    }

    // Identify timestamp line (contains '-->')
    let timeLineIdx = -1;
    for (let l = 0; l < lines.length; l++) {
      if (lines[l].includes('-->')) {
        timeLineIdx = l;
        break;
      }
    }

    if (timeLineIdx === -1) {
      warnings.push(`Block ${bIdx + 1} skipped: missing "-->" timecode separator.`);
      continue;
    }

    const timeParts = lines[timeLineIdx].split('-->').map((p) => p.trim());
    if (timeParts.length !== 2) {
      warnings.push(`Block ${bIdx + 1} skipped: malformed timecode line "${lines[timeLineIdx]}".`);
      continue;
    }

    const startSec = parseSrtTimestamp(timeParts[0]);
    let endSec = parseSrtTimestamp(timeParts[1]);

    if (isNaN(startSec) || startSec < 0) {
      warnings.push(`Block ${bIdx + 1} skipped: invalid start timestamp "${timeParts[0]}".`);
      continue;
    }

    if (isNaN(endSec) || endSec <= startSec) {
      endSec = parseFloat((startSec + 1.5).toFixed(2));
      warnings.push(`Block ${bIdx + 1}: end time adjusted from "${timeParts[1]}" to ${endSec}s.`);
    }

    // Text lines follow the timestamp line
    const textLines = lines.slice(timeLineIdx + 1);
    const text = textLines
      .join(' ')
      .replace(/<[^>]+>/g, '') // Strip HTML tags like <i>, <font>
      .replace(/\{\\[^}]+\}/g, '') // Strip ASS/SRT override tags like {\an8}
      .trim();

    if (!text) {
      warnings.push(`Block ${bIdx + 1} skipped: text line is empty.`);
      continue;
    }

    const hasKhmerChars = isKhmerText(text);
    const isKhmer = importMode === 'khmer_direct' ||
      subtitleLanguage === 'khmer' ||
      (importMode !== 'chinese_translate' && (hasKhmerChars || fileHasKhmer));

    if (isKhmer) {
      rawSegments.push({
        startSec,
        endSec,
        khmerTranslatedText: text,
        khmerText: text,
        khmer: text,
        originalChineseText: text, // Fallback
        chineseText: text,
        text,
        source: 'external_srt',
        translationStatus: 'translated',
        status: 'translated',
        detectedLanguage: 'km',
      });
    } else {
      rawSegments.push({
        startSec,
        endSec,
        originalChineseText: text,
        chineseText: text,
        text,
        source: 'external_srt',
        translationStatus: skipTranslation || importMode === 'import_only' ? 'imported' : 'review_needed',
        status: skipTranslation || importMode === 'import_only' ? 'imported' : 'needs_translation',
        detectedLanguage: 'zh',
      });
    }
  }

  if (rawSegments.length === 0) {
    return {
      success: false,
      segments: [],
      validationErrors: warnings.length > 0 ? warnings : ['No valid subtitle segments could be parsed from SRT.'],
      warnings: warnings.length > 0 ? warnings : ['No valid subtitle segments could be parsed from SRT.'],
    };
  }

  // Convert to Canonical Segments
  const canonicalSegments = rawSegments.map((raw, idx) =>
    createCanonicalSegment(raw, idx, mode)
  );

  return {
    success: true,
    segments: canonicalSegments,
    validationErrors: warnings,
    warnings,
    count: canonicalSegments.length,
  };
}

/**
 * Parse .json subtitle text or object into an array of canonical segments.
 * 
 * @param {string|Array<object>} jsonInput
 * @param {string} [mode=GENERATION_MODES.FAST_OCR]
 * @param {object} [options={}] - { importMode: 'auto'|'khmer_direct'|'chinese_translate'|'import_only', subtitleLanguage: 'auto'|'khmer'|'chinese', skipTranslation: boolean }
 * @returns {{ success: boolean, segments: Array<object>, warnings: Array<string> }}
 */
function parseJsonContent(jsonInput, mode = GENERATION_MODES.FAST_OCR, options = {}) {
  const {
    importMode = 'auto',
    subtitleLanguage = 'auto',
    skipTranslation = false,
  } = options;
  const warnings = [];
  let parsedArray = null;

  try {
    if (typeof jsonInput === 'string') {
      const parsed = JSON.parse(jsonInput.replace(/^\uFEFF/, ''));
      parsedArray = Array.isArray(parsed) ? parsed : (parsed.segments || parsed.subtitles || parsed.items);
    } else if (Array.isArray(jsonInput)) {
      parsedArray = jsonInput;
    } else if (jsonInput && typeof jsonInput === 'object') {
      parsedArray = jsonInput.segments || jsonInput.subtitles || jsonInput.items;
    }
  } catch (err) {
    const errMsg = `JSON parse error: ${err.message}`;
    return { success: false, segments: [], validationErrors: [errMsg], warnings: [errMsg] };
  }

  if (!Array.isArray(parsedArray) || parsedArray.length === 0) {
    const errMsg = 'JSON does not contain a valid array of subtitle segments.';
    return { success: false, segments: [], validationErrors: [errMsg], warnings: [errMsg] };
  }

  const fileHasKhmer = parsedArray.some((item) => {
    if (!item || typeof item !== 'object') return false;
    const text = String(
      item.khmerTranslatedText ?? item.khmerText ?? item.khmer ??
      item.originalChineseText ?? item.chineseText ?? item.text ?? item.originalText ?? item.content ?? ''
    );
    return isKhmerText(text);
  });

  const rawSegments = [];
  for (let i = 0; i < parsedArray.length; i++) {
    const item = parsedArray[i];
    if (!item || typeof item !== 'object') continue;

    const startSec = parseTimeToSeconds(item.startSec ?? item.startTime ?? item.start ?? item.from, i * 2.5);
    let endSec = parseTimeToSeconds(item.endSec ?? item.endTime ?? item.end ?? item.to, startSec + 2.0);
    if (endSec <= startSec) endSec = startSec + 1.5;

    const text = String(
      item.khmerTranslatedText ?? item.khmerText ?? item.khmer ??
      item.originalChineseText ?? item.chineseText ?? item.text ?? item.originalText ?? item.content ?? ''
    ).trim();

    if (!text) {
      warnings.push(`Item #${i + 1} skipped: empty text.`);
      continue;
    }

    const hasKhmerField = Boolean(item.khmerTranslatedText || item.khmerText || item.khmer);
    const isKhmer = importMode === 'khmer_direct' ||
      subtitleLanguage === 'khmer' ||
      hasKhmerField ||
      (importMode !== 'chinese_translate' && (isKhmerText(text) || fileHasKhmer));

    if (isKhmer) {
      rawSegments.push({
        ...item,
        startSec,
        endSec,
        khmerTranslatedText: text,
        khmerText: text,
        khmer: text,
        originalChineseText: item.originalChineseText || item.chineseText || text,
        chineseText: item.chineseText || text,
        text,
        source: 'external_json',
        translationStatus: 'translated',
        status: 'translated',
        detectedLanguage: 'km',
      });
    } else {
      rawSegments.push({
        ...item,
        startSec,
        endSec,
        originalChineseText: text,
        chineseText: text,
        text,
        source: 'external_json',
        translationStatus: skipTranslation || importMode === 'import_only' ? 'imported' : 'review_needed',
        status: skipTranslation || importMode === 'import_only' ? 'imported' : 'needs_translation',
        detectedLanguage: 'zh',
      });
    }
  }

  if (rawSegments.length === 0) {
    return {
      success: false,
      segments: [],
      validationErrors: warnings.length > 0 ? warnings : ['No valid items found in JSON.'],
      warnings: warnings.length > 0 ? warnings : ['No valid items found in JSON.'],
    };
  }

  const canonicalSegments = rawSegments.map((raw, idx) =>
    createCanonicalSegment(raw, idx, mode)
  );

  return {
    success: true,
    segments: canonicalSegments,
    validationErrors: warnings,
    warnings,
    count: canonicalSegments.length,
  };
}

/**
 * Format seconds into SRT timestamp "HH:MM:SS,mmm".
 *
 * @param {number} sec
 * @returns {string}
 */
function formatSrtTimestamp(sec) {
  const clamped = Math.max(0, Number(sec) || 0);
  const totalMs = Math.round(clamped * 1000);
  const h = Math.floor(totalMs / 3600000);
  const remH = totalMs % 3600000;
  const min = Math.floor(remH / 60000);
  const remM = remH % 60000;
  const s = Math.floor(remM / 1000);
  const ms = remM % 1000;
  return (
    String(h).padStart(2, '0') + ':' +
    String(min).padStart(2, '0') + ':' +
    String(s).padStart(2, '0') + ',' +
    String(ms).padStart(3, '0')
  );
}

/**
 * Split a full-movie SRT string into per-episode SRT slices using each episode's
 * [startSec, endSec] timeline window and shift timestamps to start at 00:00:00.
 *
 * @param {string} srtText
 * @param {Array<{ episodeId: string, episodeNumber?: number, startSec: number, endSec: number, durationSec?: number }>} episodeRanges
 * @returns {{ success: boolean, totalCues: number, isKhmer: boolean, slices: Array<object>, warnings: Array<string> }}
 */
function splitSrtContentAcrossEpisodes(srtText = '', episodeRanges = []) {
  const warnings = [];
  if (!srtText || typeof srtText !== 'string' || !srtText.trim()) {
    return { success: false, totalCues: 0, isKhmer: false, slices: [], warnings: ['SRT file is empty or invalid.'] };
  }
  if (!Array.isArray(episodeRanges) || episodeRanges.length === 0) {
    return { success: false, totalCues: 0, isKhmer: false, slices: [], warnings: ['No episode ranges provided.'] };
  }

  const normalized = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n\s*\n+/);
  const cues = [];

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const block = blocks[bIdx].trim();
    if (!block) continue;
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const timeParts = lines[timeLineIdx].split('-->').map((p) => p.trim());
    if (timeParts.length !== 2) continue;

    const startSec = parseSrtTimestamp(timeParts[0]);
    let endSec = parseSrtTimestamp(timeParts[1]);
    if (isNaN(startSec) || startSec < 0) continue;
    if (isNaN(endSec) || endSec <= startSec) {
      endSec = parseFloat((startSec + 1.5).toFixed(3));
    }

    const text = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]+\}/g, '')
      .trim();
    if (!text) continue;
    cues.push({ startSec, endSec, text });
  }

  if (cues.length === 0) {
    return {
      success: false,
      totalCues: 0,
      isKhmer: false,
      slices: [],
      warnings: ['File parsing produced 0 valid subtitle cues.'],
    };
  }

  const isKhmer = cues.some((c) => isKhmerText(c.text));
  const slices = episodeRanges.map((range) => {
    const startSec = Number(range.startSec) || 0;
    const endSec = Number(range.endSec) > startSec ? Number(range.endSec) : startSec + (Number(range.durationSec) || 300);
    const epDur = Math.max(1, Number(range.durationSec) || (endSec - startSec));

    const epCues = [];
    for (const cue of cues) {
      const overlapStart = Math.max(cue.startSec, startSec);
      const overlapEnd = Math.min(cue.endSec, endSec);
      if (overlapEnd - overlapStart < 0.12) continue;

      const relStart = Math.max(0, cue.startSec - startSec);
      const relEnd = Math.min(epDur, cue.endSec - startSec);
      if (relEnd - relStart < 0.1) continue;

      epCues.push({ startSec: relStart, endSec: relEnd, text: cue.text });
    }

    const srtContent = epCues.length > 0
      ? epCues
          .map((c, idx) => `${idx + 1}\n${formatSrtTimestamp(c.startSec)} --> ${formatSrtTimestamp(c.endSec)}\n${c.text}`)
          .join('\n\n') + '\n'
      : '';

    return {
      episodeId: range.episodeId,
      episodeNumber: range.episodeNumber,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      durationSec: Number(epDur.toFixed(3)),
      cueCount: epCues.length,
      srtContent,
    };
  });

  return {
    success: true,
    totalCues: cues.length,
    isKhmer,
    slices,
    warnings,
  };
}

module.exports = {
  isKhmerText,
  parseSrtTimestamp,
  formatSrtTimestamp,
  parseSrtContent,
  parseJsonContent,
  splitSrtContentAcrossEpisodes,
};

