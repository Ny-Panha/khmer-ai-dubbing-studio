const UTF8_BOM = '\uFEFF';
const SCAN_ONLY_SRT_FILENAME = 'scan-only.zh.srt';
const KHMER_SCRIPT_RE = /[\u1780-\u17FF\u19E0-\u19FF]/;
const CJK_HANZI_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;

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

function resolveEpisodeNumber(ep, fallback = 1) {
  const explicit = Number(ep?.episodeNumber);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  const fromId = parsePositiveIntMatch(ep?.id, /^ep_(\d+)/i);
  if (fromId) return fromId;
  const fromTitle = parsePositiveIntMatch(ep?.title, /(?:ភាគ|ភាគទី|EP|Episode)\s*[:#\s]*(\d+)/i);
  if (fromTitle) return fromTitle;
  return Math.max(1, Number(fallback) || 1);
}

function formatEpisodeSrtFileName(episodeNumber, padWidth = 3) {
  const num = Math.max(1, parseInt(episodeNumber, 10) || 1);
  const width = Math.max(3, parseInt(padWidth, 10) || 3);
  return `EP${String(num).padStart(width, '0')}.zh.srt`;
}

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

function parseSrtTimestamp(ts) {
  const m = String(ts || '').trim().match(/^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const s = parseInt(m[3], 10);
  const ms = parseInt(m[4].padEnd(3, '0'), 10);
  return (h * 3600) + (min * 60) + s + (ms / 1000);
}

function isPureChineseSubtitleText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return false;
  if (KHMER_SCRIPT_RE.test(text)) return false;
  return CJK_HANZI_RE.test(text);
}

function extractCueChineseText(cue) {
  const raw = String(
    cue?.originalChineseText ??
    cue?.chineseText ??
    cue?.textZh ??
    cue?.text ??
    ''
  ).trim();
  return KHMER_SCRIPT_RE.test(raw) ? '' : raw;
}

/**
 * Extract ONLY Chinese source text from a translated `scriptData.segments` item.
 * NEVER reads Khmer fields and strictly rejects any Khmer-script or non-Chinese text.
 */
function extractChineseOnlyFromScriptSegment(seg) {
  if (!seg || typeof seg !== 'object') return '';
  const candidates = [
    seg.originalChineseText,
    seg.chineseText,
    seg.textZh,
    seg.originalText,
    seg.original,
  ];
  for (const cand of candidates) {
    const clean = String(cand || '').trim();
    if (isPureChineseSubtitleText(clean)) {
      return clean;
    }
  }
  return '';
}

function normalizeSingleScanCue(cue, index, fromScriptSegments) {
  if (!cue || typeof cue !== 'object') return null;
  const text = fromScriptSegments
    ? extractChineseOnlyFromScriptSegment(cue)
    : extractCueChineseText(cue);
  if (!text) return null;
  const rawStart = Number(cue.sourceStartSec ?? cue.startSec ?? 0);
  const startSec = Number.isFinite(rawStart) ? Math.max(0, parseFloat(rawStart.toFixed(3))) : 0;
  const rawEnd = Number(cue.sourceEndSec ?? cue.endSec ?? (startSec + 1.2));
  const endSec = parseFloat(Math.max(startSec + 0.35, Number.isFinite(rawEnd) ? rawEnd : (startSec + 1.2)).toFixed(3));
  return {
    id: index,
    startSec,
    endSec,
    text,
    originalChineseText: text,
    evidenceSource: cue.evidenceSource || cue.evidenceType || null,
  };
}

function normalizeScanCues(rawCues = [], options = {}) {
  if (!Array.isArray(rawCues)) return [];
  const fromScriptSegments = options.fromScriptSegments === true;
  const normalized = [];
  for (const cue of rawCues) {
    const item = normalizeSingleScanCue(cue, normalized.length + 1, fromScriptSegments);
    if (item) normalized.push(item);
  }
  return normalized;
}

function parseChineseSrtContent(rawSrt = '') {
  const cleaned = String(rawSrt || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];
  const cues = [];
  for (const block of cleaned.split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;
    const [rawStart, rawEnd] = lines[timeIdx].split('-->').map((s) => s.trim());
    const startSec = parseSrtTimestamp(rawStart);
    const endSec = parseSrtTimestamp(rawEnd);
    const text = lines.slice(timeIdx + 1).join('\n').trim();
    if (startSec === null || endSec === null || !text || KHMER_SCRIPT_RE.test(text)) continue;
    cues.push({
      id: cues.length + 1,
      startSec: parseFloat(startSec.toFixed(3)),
      endSec: parseFloat(Math.max(startSec + 0.35, endSec).toFixed(3)),
      text,
      originalChineseText: text,
      evidenceSource: 'scan_only_srt_file',
    });
  }
  return cues;
}

function buildChineseSrtContent(cues = []) {
  const normalized = normalizeScanCues(cues);
  const blocks = normalized.map((cue, idx) => (
    `${idx + 1}\n${formatSrtTimestamp(cue.startSec)} --> ${formatSrtTimestamp(cue.endSec)}\n${cue.text}`
  ));
  return UTF8_BOM + blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

function resolveEpisodeDurationSec(ep, cues = []) {
  const safeEp = ep || {};
  const meta = safeEp.metadata || {};
  const video = safeEp.video || {};
  const scan = safeEp.scanOnlySrt || {};
  const maxCueEndSec = Array.isArray(cues)
    ? cues.reduce((max, c) => Math.max(max, Number(c?.endSec) || 0), 0)
    : 0;
  const candidates = [
    safeEp.duration, safeEp.durationSec, meta.durationSec, meta.duration,
    video.durationSec, video.duration, safeEp.sourceEndSec, scan.durationSec, maxCueEndSec,
  ];
  for (const val of candidates) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return parseFloat(num.toFixed(3));
  }
  return 0;
}

/**
 * Merge multiple sorted episodes' Chinese cues into ONE continuous UTF-8 BOM `.zh.srt`
 * with sequential cue indices 1..Total and cumulative episode timestamp offsets.
 */
function buildMergedChineseSrt(episodeEntries = []) {
  const blocks = [];
  let cumulativeOffsetSec = 0;
  let globalIndex = 1;

  for (const entry of episodeEntries) {
    const cues = normalizeScanCues(entry?.cues || []);
    if (cues.length === 0) continue;
    let maxCueEnd = 0;
    for (const cue of cues) {
      const startSec = cue.startSec + cumulativeOffsetSec;
      const endSec = Math.max(startSec + 0.35, cue.endSec + cumulativeOffsetSec);
      blocks.push(`${globalIndex}\n${formatSrtTimestamp(startSec)} --> ${formatSrtTimestamp(endSec)}\n${cue.text}`);
      globalIndex += 1;
      if (cue.endSec > maxCueEnd) maxCueEnd = cue.endSec;
    }
    const epDur = Number(entry?.durationSec) || 0;
    cumulativeOffsetSec += Math.max(epDur, maxCueEnd);
  }

  return {
    content: UTF8_BOM + blocks.join('\n\n') + (blocks.length > 0 ? '\n' : ''),
    totalCues: blocks.length,
  };
}

function buildContentDisposition(asciiFallbackName, utf8FileName = asciiFallbackName) {
  const safeAscii = String(asciiFallbackName || 'all_episodes_zh.srt')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_');
  const encodedUtf8 = encodeURIComponent(String(utf8FileName || safeAscii))
    .replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodedUtf8}`;
}

module.exports = {
  UTF8_BOM,
  SCAN_ONLY_SRT_FILENAME,
  KHMER_SCRIPT_RE,
  CJK_HANZI_RE,
  normalizeScanPipelineMode,
  resolveEpisodeNumber,
  formatEpisodeSrtFileName,
  formatSrtTimestamp,
  parseSrtTimestamp,
  isPureChineseSubtitleText,
  extractCueChineseText,
  extractChineseOnlyFromScriptSegment,
  normalizeScanCues,
  parseChineseSrtContent,
  buildChineseSrtContent,
  resolveEpisodeDurationSec,
  buildMergedChineseSrt,
  buildContentDisposition,
};
