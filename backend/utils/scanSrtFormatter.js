const UTF8_BOM = '\uFEFF';
const SCAN_ONLY_SRT_FILENAME = 'scan-only.zh.srt';

/**
 * Normalize requested pipelineMode to 'fast_ocr' or 'standard'.
 * @param {string} [rawMode]
 * @returns {'fast_ocr'|'standard'}
 */
function normalizeScanPipelineMode(rawMode) {
  const norm = String(rawMode || 'fast_ocr').trim().toLowerCase();
  if (norm === 'standard' || norm === 'full' || norm === 'dialogue') {
    return 'standard';
  }
  return 'fast_ocr';
}

function parsePositiveIntMatch(str, regex) {
  const match = String(str || '').match(regex);
  if (!match) return null;
  const parsed = parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Resolve positive integer episode number from episode metadata or ID/title.
 * @param {object} ep
 * @param {number} [fallback=1]
 * @returns {number}
 */
function resolveEpisodeNumber(ep, fallback = 1) {
  const explicit = Number(ep?.episodeNumber);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  const fromId = parsePositiveIntMatch(ep?.id, /^ep_(\d+)/i);
  if (fromId) return fromId;
  const fromTitle = parsePositiveIntMatch(ep?.title, /(?:ភាគ|ភាគទី|EP|Episode)\s*[:#\s]*(\d+)/i);
  if (fromTitle) return fromTitle;
  return Math.max(1, Number(fallback) || 1);
}

/**
 * Format zero-padded episode SRT download filename (3+ digits), e.g. EP001.zh.srt.
 * @param {number} episodeNumber
 * @param {number} [padWidth=3]
 * @returns {string}
 */
function formatEpisodeSrtFileName(episodeNumber, padWidth = 3) {
  const num = Math.max(1, parseInt(episodeNumber, 10) || 1);
  const width = Math.max(3, parseInt(padWidth, 10) || 3);
  return `EP${String(num).padStart(width, '0')}.zh.srt`;
}

/**
 * Format seconds as SRT timestamp HH:MM:SS,mmm.
 * @param {number} sec
 * @returns {string}
 */
function formatSrtTimestamp(sec = 0) {
  const totalMs = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Extract canonical Chinese text from a Stage 3/5 cue object.
 * @param {object} cue
 * @returns {string}
 */
function extractCueChineseText(cue) {
  return String(
    cue?.originalChineseText ??
    cue?.chineseText ??
    cue?.textZh ??
    cue?.text ??
    ''
  ).trim();
}

/**
 * Normalize raw Stage 3/5 cues into clean scan-only cue records,
 * skipping empty cues while preserving timing and cue splitting 1:1.
 * @param {Array<object>} rawCues
 * @returns {Array<{ id: number, startSec: number, endSec: number, text: string, originalChineseText: string, evidenceSource: string|null }>}
 */
function normalizeScanCues(rawCues = []) {
  if (!Array.isArray(rawCues)) return [];
  const normalized = [];
  for (const cue of rawCues) {
    if (!cue || typeof cue !== 'object') continue;
    const text = extractCueChineseText(cue);
    if (!text) continue;
    const rawStart = Number(cue.sourceStartSec ?? cue.startSec ?? 0);
    const startSec = Number.isFinite(rawStart) ? Math.max(0, parseFloat(rawStart.toFixed(3))) : 0;
    const rawEnd = Number(cue.sourceEndSec ?? cue.endSec ?? (startSec + 1.2));
    const safeEnd = Number.isFinite(rawEnd) ? rawEnd : (startSec + 1.2);
    const endSec = parseFloat(Math.max(startSec + 0.35, safeEnd).toFixed(3));
    normalized.push({
      id: normalized.length + 1,
      startSec,
      endSec,
      text,
      originalChineseText: text,
      evidenceSource: cue.evidenceSource || cue.evidenceType || null,
    });
  }
  return normalized;
}

/**
 * Build UTF-8 BOM Chinese SRT string from normalized cues.
 * @param {Array<object>} cues
 * @returns {string}
 */
function buildChineseSrtContent(cues = []) {
  const normalized = normalizeScanCues(cues);
  const blocks = normalized.map((cue, idx) => (
    `${idx + 1}\n${formatSrtTimestamp(cue.startSec)} --> ${formatSrtTimestamp(cue.endSec)}\n${cue.text}`
  ));
  return UTF8_BOM + blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

module.exports = {
  UTF8_BOM,
  SCAN_ONLY_SRT_FILENAME,
  normalizeScanPipelineMode,
  resolveEpisodeNumber,
  formatEpisodeSrtFileName,
  formatSrtTimestamp,
  extractCueChineseText,
  normalizeScanCues,
  buildChineseSrtContent,
};
