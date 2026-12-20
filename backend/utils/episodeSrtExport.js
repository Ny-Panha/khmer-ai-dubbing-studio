'use strict';

/**
 * Shared Episode SRT Serialization & Naming Helpers
 * Ensures single-episode SRT download and Batch "Download All SRT" ZIP entries
 * are 100% byte-identical and reuse canonical UTF-8 BOM + HH:MM:SS,mmm formatting.
 */

const { getSegmentKhmerText } = require('../models/segmentModel');

const HANZI_REGEX = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const KHMER_REGEX = /[\u1780-\u17FF]/;

/**
 * Format float seconds to standard SRT timecode "HH:MM:SS,mmm".
 * Mirrors `formatSecondsToSrtTimecode` in frontend/src/utils/chatgptSrtBridge.js byte-for-byte.
 */
function formatSecondsToSrtTimecode(rawSec = 0) {
  const safe = Number.isFinite(Number(rawSec)) ? Math.max(0, Number(rawSec)) : 0;
  const totalMs = Math.round(safe * 1000);
  const hours = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Parse an SRT timestamp string ("HH:MM:SS,mmm", "HH:MM:SS.mmm", or "MM:SS,mmm") to float seconds.
 * Mirrors `parseSrtTimecodeToSeconds` in frontend/src/utils/chatgptSrtBridge.js.
 */
function parseSrtTimecodeToSeconds(timeStr = '') {
  if (!timeStr || typeof timeStr !== 'string') return NaN;
  const clean = timeStr.trim().split(/\s+/)[0].replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    const h = parseFloat(parts[0]);
    const m = parseFloat(parts[1]);
    const s = parseFloat(parts[2]);
    if (Number.isNaN(h) || Number.isNaN(m) || Number.isNaN(s)) return NaN;
    return parseFloat((h * 3600 + m * 60 + s).toFixed(3));
  }
  if (parts.length === 2) {
    const m = parseFloat(parts[0]);
    const s = parseFloat(parts[1]);
    if (Number.isNaN(m) || Number.isNaN(s)) return NaN;
    return parseFloat((m * 60 + s).toFixed(3));
  }
  const val = parseFloat(clean);
  return Number.isNaN(val) ? NaN : parseFloat(val.toFixed(3));
}

function getEpisodeStoredSegments(ep) {
  if (!ep || typeof ep !== 'object') return [];
  if (ep.scriptData && Array.isArray(ep.scriptData.segments)) return ep.scriptData.segments;
  if (Array.isArray(ep.scriptSegments)) return ep.scriptSegments;
  if (Array.isArray(ep.segments)) return ep.segments;
  return [];
}

function isEpisodeOcrOnlyPending(ep) {
  if (!ep || typeof ep !== 'object') return false;
  const markedOcrOnly = Boolean(
    ep.generationMode === 'ocr_only' ||
    ep.scriptData?.ocrOnly === true ||
    ep.scriptData?.generationMode === 'ocr_only' ||
    ep.scriptData?.source === 'ocr_only_srt' ||
    ep.status === 'ocr_ready'
  );
  if (!markedOcrOnly) return false;
  const segs = getEpisodeStoredSegments(ep);
  if (segs.length === 0) return false;
  return !segs.some((seg) => {
    const km = getSegmentKhmerText(seg);
    return KHMER_REGEX.test(km);
  });
}

function getSegmentCueText(seg, lang = 'km') {
  if (!seg || typeof seg !== 'object') return '';
  if (lang === 'source') {
    const origZh = String(
      seg.originalChineseText || seg.chineseText || seg.textZh || seg.originalText || seg.original || seg.spokenAudioText || ''
    ).trim();
    const existingKhmer = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
    return origZh || existingKhmer || String(seg.text || '').trim();
  }
  // Default: Khmer dubbing SRT (`lang === 'km'`)
  const khmer = getSegmentKhmerText(seg);
  if (khmer) return khmer;
  const isSkipped = Boolean(
    seg.skipTts === true ||
    seg.skipTTS === true ||
    seg.ttsStatus === 'skipped_non_speech' ||
    seg.status === 'skipped_non_speech' ||
    seg.ttsStatus === 'empty_text'
  );
  if (isSkipped) return '';
  const fallback = String(seg.text || '').trim();
  if (fallback && !HANZI_REGEX.test(fallback)) return fallback;
  return '';
}

function hasEpisodeKhmerSrtReady(ep) {
  const segs = getEpisodeStoredSegments(ep);
  if (segs.length === 0) return false;
  if (isEpisodeOcrOnlyPending(ep)) return false;
  return segs.some((seg) => {
    const km = getSegmentKhmerText(seg);
    if (!km) return false;
    return KHMER_REGEX.test(km) || !HANZI_REGEX.test(km);
  });
}

/**
 * Serialize episode segments into exact SRT text matching frontend `cuesToSrtString`.
 */
function buildEpisodeSrtText(segments = [], { lang = 'km', startCueIndex = 1, offsetSec = 0 } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return '';
  const safeOffset = Number.isFinite(Number(offsetSec)) ? Math.max(0, Number(offsetSec)) : 0;
  const baseIdx = Number.isInteger(startCueIndex) && startCueIndex > 0 ? startCueIndex : 1;
  return segments
    .map((seg, idx) => {
      const startSec = Number.isFinite(Number(seg?.startSec))
        ? Number(seg.startSec)
        : (parseSrtTimecodeToSeconds(String(seg?.start || '0')) || 0);
      const rawEnd = Number.isFinite(Number(seg?.endSec))
        ? Number(seg.endSec)
        : (parseSrtTimecodeToSeconds(String(seg?.end || '')) || (startSec + 2.0));
      const endSec = rawEnd > startSec ? rawEnd : parseFloat((startSec + 1.5).toFixed(3));
      const startTc = formatSecondsToSrtTimecode(startSec + safeOffset);
      const endTc = formatSecondsToSrtTimecode(endSec + safeOffset);
      const lineText = String(getSegmentCueText(seg, lang) || '').trim();
      return `${baseIdx + idx}\n${startTc} --> ${endTc}\n${lineText}`;
    })
    .join('\n\n');
}

/**
 * Build UTF-8 BOM-prefixed SRT Buffer (byte-identical to frontend Blob(['\uFEFF' + srtText])).
 */
function buildEpisodeSrtBuffer(segments = [], options = {}) {
  const srtText = buildEpisodeSrtText(segments, options);
  if (!srtText) return null;
  return Buffer.from('\uFEFF' + srtText, 'utf8');
}

/**
 * Resolve an episode's duration in seconds for cumulative full-movie SRT timestamp shifting.
 * Prefers actual video duration metadata so merged SRT stays locked with FFmpeg merged video,
 * falling back to the last segment's endSec when video metadata is unavailable.
 */
function resolveEpisodeDurationSec(ep, segments = null) {
  const candidates = [
    ep?.duration,
    ep?.metadata?.durationSec,
    ep?.metadata?.duration,
    ep?.video?.durationSec,
    ep?.video?.duration,
    ep?.sourceEndSec,
  ];
  for (const val of candidates) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      return num;
    }
  }
  const segs = Array.isArray(segments) ? segments : getEpisodeStoredSegments(ep);
  let maxEnd = 0;
  for (const seg of segs) {
    const startSec = Number.isFinite(Number(seg?.startSec))
      ? Number(seg.startSec)
      : (parseSrtTimecodeToSeconds(String(seg?.start || '0')) || 0);
    const rawEnd = Number.isFinite(Number(seg?.endSec))
      ? Number(seg.endSec)
      : (parseSrtTimecodeToSeconds(String(seg?.end || '')) || (startSec + 2.0));
    const endSec = rawEnd > startSec ? rawEnd : startSec + 1.5;
    if (endSec > maxEnd) maxEnd = endSec;
  }
  return maxEnd;
}

function resolveEpisodeNumber(ep, fallbackIndex = 0) {
  const n = Number(ep?.episodeNumber);
  if (Number.isInteger(n) && n > 0) return n;
  const match = String(ep?.id || '').match(/(\d+)/);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return Math.max(1, fallbackIndex + 1);
}

function formatEpisodeSrtFileName(epNumber, { lang = 'km', padWidth = 3 } = {}) {
  const safeNum = Math.max(1, Number(epNumber) || 1);
  const padded = String(safeNum).padStart(padWidth, '0');
  return lang === 'source' ? `EP${padded}.zh.srt` : `EP${padded}.km.srt`;
}

function buildAllSrtFileName(projectName = '') {
  const raw = String(projectName || '').trim();
  const sanitized = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._\s]+|[._\s]+$/g, '')
    .slice(0, 100);

  if (!sanitized) {
    return {
      utf8FileName: 'all_episodes_srt.km.srt',
      asciiFileName: 'all_episodes_srt.km.srt',
    };
  }

  const utf8FileName = `${sanitized}_all_srt.km.srt`;
  const asciiBase = sanitized
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  const asciiFileName = asciiBase ? `${asciiBase}_all_srt.km.srt` : 'all_episodes_srt.km.srt';

  return { utf8FileName, asciiFileName };
}

function buildContentDispositionHeader(utf8FileName, asciiFileName) {
  const safeAscii = String(asciiFileName || 'all_episodes_srt.km.srt').replace(/["\\\r\n]/g, '_');
  const encodedUtf8 = encodeURIComponent(utf8FileName || safeAscii)
    .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodedUtf8}`;
}

module.exports = {
  formatSecondsToSrtTimecode,
  parseSrtTimecodeToSeconds,
  getEpisodeStoredSegments,
  isEpisodeOcrOnlyPending,
  hasEpisodeKhmerSrtReady,
  buildEpisodeSrtText,
  buildEpisodeSrtBuffer,
  resolveEpisodeDurationSec,
  resolveEpisodeNumber,
  formatEpisodeSrtFileName,
  buildAllSrtFileName,
  buildContentDispositionHeader,
};
