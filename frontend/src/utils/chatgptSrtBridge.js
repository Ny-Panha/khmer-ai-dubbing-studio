/**
 * ChatGPT 1-Click SRT Bridge Engine
 *
 * Splits long episode scripts or external .srt files (e.g. 700+ cues / 1-hour video)
 * into clean 60–120 cue chunks bundled with the DragonDub Khmer Dubbing Master Prompt
 * (Short Spoken Khmer + English Brand/Tech + Spaced Hanyu Pinyin + 1:1 Index/Timecode Lock),
 * parses & validates ChatGPT Web replies, and merges them back losslessly with 0 API calls.
 */

import { validateKhmerTranslationQuality } from './translationQuality.js';

export const DEFAULT_BRIDGE_CHUNK_SIZE = 90;
export const AUTO_SINGLE_CHUNK_MAX_CUES = 200;
export const BRIDGE_CHUNK_SIZE_OPTIONS = Object.freeze(['all', 60, 80, 90, 100, 120, 150, 200]);

/**
 * Format float seconds to standard SRT timecode "HH:MM:SS,mmm".
 * @param {number} rawSec
 * @returns {string}
 */
export function formatSecondsToSrtTimecode(rawSec = 0) {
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
 * @param {string} timeStr
 * @returns {number}
 */
export function parseSrtTimecodeToSeconds(timeStr = '') {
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

/**
 * Extract raw SRT content from a ChatGPT reply (strips markdown ```srt code fences
 * and any conversational prose before/after the code block).
 * @param {string} rawText
 * @returns {string}
 */
export function extractSrtFromChatGptOutput(rawText = '') {
  const cleaned = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!cleaned.trim()) return '';

  // Prefer fenced code blocks that contain "-->" timestamps
  const fenceRegex = /```(?:srt|subrip|text|txt)?\s*\n([\s\S]*?)```/gi;
  const matchedBlocks = [];
  let match;
  while ((match = fenceRegex.exec(cleaned)) !== null) {
    if (match[1] && match[1].includes('-->')) {
      matchedBlocks.push(match[1].trim());
    }
  }
  if (matchedBlocks.length > 0) {
    return matchedBlocks.join('\n\n');
  }

  return cleaned.trim();
}

const BRIDGE_GENDER_TAG_REGEX =
  /^\s*[[\u3010]\s*(តួស្រី|ស្រី|female|woman|girl|f|女|តួប្រុស|ប្រុស|male|man|boy|m|男|mixed|ប្រុស\s*\/\s*ស្រី|ស្រី\s*\/\s*ប្រុស|ចម្រុះ|unknown|មិនច្បាស់)\s*(?:([0-9\u17E0-\u17E9]+))?\s*[\]\u3011]\s*(?:[:：៖\-–—]\s*)?/i;
const BRIDGE_FEMALE_TOKENS = new Set(['តួស្រី', 'ស្រី', 'female', 'woman', 'girl', 'f', '女']);
const BRIDGE_MALE_TOKENS = new Set(['តួប្រុស', 'ប្រុស', 'male', 'man', 'boy', 'm', '男']);

export function extractBridgeLeadingGenderTag(rawText = '') {
  const input = String(rawText || '').trim();
  const match = input.match(BRIDGE_GENDER_TAG_REGEX);
  if (!match) return { text: input, voiceGender: '', speaker: '' };
  const token = String(match[1] || '').trim().toLowerCase().replace(/\s+/g, '');
  const suffix = String(match[2] || '').trim();
  const text = input.slice(match[0].length).trim();
  if (BRIDGE_FEMALE_TOKENS.has(token)) {
    return { text, voiceGender: 'female', speaker: suffix ? `តួស្រី ${suffix}` : 'តួស្រី' };
  }
  if (BRIDGE_MALE_TOKENS.has(token)) {
    return { text, voiceGender: 'male', speaker: suffix ? `តួប្រុស ${suffix}` : 'តួប្រុស' };
  }
  return { text, voiceGender: '', speaker: '' };
}

/**
 * Parse raw .srt text (or ChatGPT SRT output) into structured bridge cues.
 * @param {string} rawText
 * @returns {{ cues: Array<object>, warnings: Array<string> }}
 */
export function parseBridgeSrt(rawText = '') {
  const extracted = extractSrtFromChatGptOutput(rawText);
  if (!extracted) {
    return { cues: [], warnings: ['SRT content is empty.'] };
  }

  const linesAll = extracted.split('\n');
  const cues = [];
  const warnings = [];

  // Robust block splitter: supports missing blank lines between cues too
  let i = 0;
  let seqFallback = 1;
  while (i < linesAll.length) {
    // Skip blank lines
    while (i < linesAll.length && !linesAll[i].trim()) i++;
    if (i >= linesAll.length) break;

    // Look ahead for timestamp line ("-->") within next 2 lines
    let timeLineIdx = -1;
    let parsedIndex = null;

    if (linesAll[i].includes('-->')) {
      timeLineIdx = i;
    } else if (i + 1 < linesAll.length && linesAll[i + 1].includes('-->')) {
      const idxCandidate = parseInt(linesAll[i].trim().replace(/^#/, ''), 10);
      if (Number.isInteger(idxCandidate) && idxCandidate > 0) {
        parsedIndex = idxCandidate;
      }
      timeLineIdx = i + 1;
    } else {
      // Non-SRT prose line (e.g. ChatGPT intro sentence) -> skip cleanly
      i++;
      continue;
    }

    const timeParts = linesAll[timeLineIdx].split('-->').map((p) => p.trim());
    if (timeParts.length !== 2) {
      warnings.push(`Malformed timecode at line ${timeLineIdx + 1}`);
      i = timeLineIdx + 1;
      continue;
    }

    const startSec = parseSrtTimecodeToSeconds(timeParts[0]);
    let endSec = parseSrtTimecodeToSeconds(timeParts[1]);
    if (Number.isNaN(startSec) || startSec < 0) {
      warnings.push(`Invalid start timestamp "${timeParts[0]}" at line ${timeLineIdx + 1}`);
      i = timeLineIdx + 1;
      continue;
    }
    if (Number.isNaN(endSec) || endSec <= startSec) {
      endSec = parseFloat((startSec + 1.5).toFixed(3));
    }

    // Collect text lines until blank line OR next cue header (number + next line has "-->") OR direct "-->"
    const textLines = [];
    let j = timeLineIdx + 1;
    while (j < linesAll.length) {
      const cur = linesAll[j].trim();
      if (!cur) {
        j++;
        break;
      }
      if (cur.includes('-->')) {
        break;
      }
      if (/^#?\d+$/.test(cur) && j + 1 < linesAll.length && linesAll[j + 1].includes('-->')) {
        break;
      }
      textLines.push(cur);
      j++;
    }

    const rawCleanText = textLines
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]+\}/g, '')
      .trim();

    const parsedTag = extractBridgeLeadingGenderTag(rawCleanText);
    const cleanText = parsedTag.text;

    if (!cleanText) {
      warnings.push(`Cue #${parsedIndex ?? seqFallback} has empty text.`);
    } else {
      const cueIndex = parsedIndex ?? seqFallback;
      cues.push({
        index: cueIndex,
        startSec,
        endSec,
        startTimecode: formatSecondsToSrtTimecode(startSec),
        endTimecode: formatSecondsToSrtTimecode(endSec),
        text: cleanText,
        sourceText: cleanText,
        ...(parsedTag.voiceGender ? { voiceGender: parsedTag.voiceGender } : {}),
        ...(parsedTag.speaker ? { speaker: parsedTag.speaker } : {}),
      });
    }

    seqFallback = (parsedIndex ?? seqFallback) + 1;
    i = j;
  }

  return { cues, warnings };
}

/**
 * Convert existing episode scriptData.segments into canonical Bridge cues.
 * Uses original Chinese text when available so ChatGPT translates directly from source.
 * @param {Array<object>} segments
 * @returns {Array<object>}
 */
export function segmentsToBridgeCues(segments = []) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  return segments.map((seg, idx) => {
    const startSec = Number.isFinite(Number(seg.startSec))
      ? Number(seg.startSec)
      : (parseSrtTimecodeToSeconds(String(seg.start || '0')) || 0);
    const rawEnd = Number.isFinite(Number(seg.endSec))
      ? Number(seg.endSec)
      : (parseSrtTimecodeToSeconds(String(seg.end || '')) || (startSec + 2.0));
    const endSec = rawEnd > startSec ? rawEnd : parseFloat((startSec + 1.5).toFixed(3));

    const origZh = String(
      seg.originalChineseText || seg.chineseText || seg.textZh || seg.originalText || seg.original || seg.spokenAudioText || ''
    ).trim();
    const existingKhmer = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
    const sourceText = origZh || existingKhmer || String(seg.text || '').trim();

    return {
      index: idx + 1,
      segmentId: seg.id ?? seg.segmentId ?? (idx + 1),
      sourceCueId: seg.sourceCueId || null,
      startSec,
      endSec,
      startTimecode: formatSecondsToSrtTimecode(startSec),
      endTimecode: formatSecondsToSrtTimecode(endSec),
      text: sourceText,
      sourceText,
      existingKhmer,
      speaker: String(seg.speakerName || seg.speaker || '').trim(),
      voiceGender: String(seg.voiceGender || seg.gender || seg.speakerGender || '').toLowerCase(),
    };
  });
}

/**
 * Split bridge cues into ordered chunks (or 1 single All-in-One chunk when chunkSize === 'all').
 * @param {Array<object>} cues
 * @param {number|'all'} [chunkSize=90]
 * @returns {Array<object>}
 */
export function buildBridgeChunks(cues = [], chunkSize = DEFAULT_BRIDGE_CHUNK_SIZE) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  if (chunkSize === 'all' || chunkSize === Infinity || Number(chunkSize) <= 0) {
    return [{
      chunkIndex: 0,
      chunkNumber: 1,
      startPos: 0,
      endPos: cues.length - 1,
      startIndex: cues[0].index,
      endIndex: cues[cues.length - 1].index,
      cues: [...cues],
      prevContextCues: [],
    }];
  }
  const safeSize = Math.max(10, Math.min(500, Number(chunkSize) || DEFAULT_BRIDGE_CHUNK_SIZE));
  const chunks = [];

  for (let start = 0; start < cues.length; start += safeSize) {
    const slice = cues.slice(start, start + safeSize);
    const prevContextCues = start > 0 ? cues.slice(Math.max(0, start - 2), start) : [];
    chunks.push({
      chunkIndex: chunks.length,
      chunkNumber: chunks.length + 1,
      startPos: start,
      endPos: start + slice.length - 1,
      startIndex: slice[0].index,
      endIndex: slice[slice.length - 1].index,
      cues: slice,
      prevContextCues,
    });
  }
  return chunks;
}

/**
 * Serialize a list of cues into clean SRT text.
 * @param {Array<object>} cues
 * @param {function} [textSelector]
 * @returns {string}
 */
export function cuesToSrtString(cues = [], textSelector = (c) => c.sourceText || c.text || '') {
  return cues
    .map((cue) => {
      const startTc = cue.startTimecode || formatSecondsToSrtTimecode(cue.startSec);
      const endTc = cue.endTimecode || formatSecondsToSrtTimecode(cue.endSec);
      const lineText = String(textSelector(cue) || '').trim();
      return `${cue.index}\n${startTc} --> ${endTc}\n${lineText}`;
    })
    .join('\n\n');
}

/**
 * Extract locked Series Glossary character Pinyin names for prompt consistency across all chunks.
 * @param {object|null} activeSeries
 * @param {Array<object>} segments
 * @returns {Array<string>}
 */
export function extractSeriesGlossaryLines(activeSeries = null, segments = []) {
  const seen = new Set();
  const lines = [];

  const addEntry = (label) => {
    const clean = String(label || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    lines.push(clean);
  };

  const chars = activeSeries?.glossary?.characters;
  if (Array.isArray(chars)) {
    for (const c of chars) {
      if (!c) continue;
      const zh = String(c.chineseName || c.originalName || '').trim();
      const pinyin = String(c.pinyinName || c.khmerName || c.name || '').trim();
      const gender = String(c.gender || '').trim();
      if (zh && pinyin) {
        addEntry(`${zh} -> ${pinyin}${gender ? ` (${gender})` : ''}`);
      } else if (pinyin) {
        addEntry(`${pinyin}${gender ? ` (${gender})` : ''}`);
      }
    }
  }

  const speakerMap = activeSeries?.seriesSpeakerMap;
  if (speakerMap && typeof speakerMap === 'object') {
    for (const val of Object.values(speakerMap)) {
      if (!val || typeof val !== 'object') continue;
      const name = String(val.speakerName || val.name || '').trim();
      if (!name || /^(តួអង្គ|តួប្រុស|តួស្រី|Speaker|Unknown)/i.test(name)) continue;
      const zh = String(val.chineseName || '').trim();
      const gender = String(val.gender || val.voiceGender || '').trim();
      if (zh && zh !== name) {
        addEntry(`${zh} -> ${name}${gender ? ` (${gender})` : ''}`);
      } else {
        addEntry(`${name}${gender ? ` (${gender})` : ''}`);
      }
    }
  }

  if (Array.isArray(segments) && lines.length < 12) {
    for (const seg of segments) {
      const spk = String(seg?.speakerName || seg?.speaker || '').trim();
      if (!spk || /^(តួអង្គ|តួប្រុស|តួស្រី|Speaker|Unknown)/i.test(spk)) continue;
      addEntry(spk);
      if (lines.length >= 16) break;
    }
  }

  return lines.slice(0, 20);
}

/**
 * Build the ready-to-paste ChatGPT Master Prompt + SRT chunk.
 * @param {object} chunk - Item returned by buildBridgeChunks()
 * @param {object} [options={}]
 * @returns {string}
 */
export function buildChatGptChunkPrompt(chunk, options = {}) {
  if (!chunk || !Array.isArray(chunk.cues) || chunk.cues.length === 0) return '';

  const {
    totalChunks = 1,
    includeMasterPrompt = true,
    includePrevContext = true,
    genre = 'auto',
    customDirection = '',
    glossaryLines = [],
    prevTranslatedMap = null,
  } = options;

  const srtBody = cuesToSrtString(chunk.cues, (c) => c.sourceText || c.text || '');

  if (!includeMasterPrompt) {
    return `\`\`\`srt\n${srtBody}\n\`\`\``;
  }

  const genreHintMap = {
    ancient: 'បុរាណចិន / ក្បាច់គុន / រាជវាំង (ប្រើរាជស័ព្ទ និងសំនួនវោហារសម័យបុរាណសមរម្យ)',
    modern: 'សម័យទំនើប / ស្នេហា / អគ្គនាយក CEO (ប្រើពាក្យសន្ទនាសម័យទំនើបធម្មជាតិ)',
    action: 'វាយប្រហារ / ប្រយុទ្ធ / ភ័យរន្ធត់ (ឃ្លាខ្លី មុត ខ្លាំង រហ័ស)',
    comedy: 'កំប្លែង / សប្បាយរីករាយ (ភាសានិយាយរស់រវើក កំប្លែងធម្មជាតិ)',
  };
  const genreLine = genreHintMap[genre] ? `- ប្រភេទរឿង (Genre): ${genreHintMap[genre]}\n` : '';
  const directionLine = customDirection && String(customDirection).trim()
    ? `- ទិសដៅបន្ថែម (Direction): ${String(customDirection).trim()}\n`
    : '';

  const glossaryBlock = Array.isArray(glossaryLines) && glossaryLines.length > 0
    ? `\nSERIES GLOSSARY (រក្សាអក្ខរាវិរុទ្ធឈ្មោះតួអង្គឱ្យដូចគ្នា ១០០% គ្រប់ដុំ):\n${glossaryLines.map((l) => `- ${l}`).join('\n')}\n`
    : '';

  let prevContextBlock = '';
  if (includePrevContext && Array.isArray(chunk.prevContextCues) && chunk.prevContextCues.length > 0) {
    const ctxLines = chunk.prevContextCues.map((c) => {
      const km = prevTranslatedMap?.[c.index] || c.existingKhmer || '';
      return km ? `#${c.index}: ${c.sourceText}  =>  ${km}` : `#${c.index}: ${c.sourceText}`;
    });
    prevContextBlock = `\nCONTEXT ONLY (២ ឃ្លាមុនសម្រាប់តភ្ជាប់សាច់រឿង — ហាមបញ្ចូលក្នុងចម្លើយ):\n${ctxLines.join('\n')}\n`;
  }

  const isSingleShot = totalChunks <= 1;
  const partIntro = isSingleShot
    ? `សូមបកប្រែ SRT ទាំងអស់ (ឃ្លា #${chunk.startIndex} ដល់ #${chunk.endIndex} — សរុប ${chunk.cues.length} ឃ្លា)`
    : `សូមបកប្រែ SRT ដុំទី ${chunk.chunkNumber}/${totalChunks} (ឃ្លា #${chunk.startIndex} ដល់ #${chunk.endIndex} — សរុប ${chunk.cues.length} ឃ្លា)`;
  const srtHeader = isSingleShot
    ? `SRT ត្រូវបកប្រែ (ទាំងអស់ ${chunk.cues.length} ឃ្លា):`
    : `SRT ត្រូវបកប្រែ (ដុំទី ${chunk.chunkNumber}/${totalChunks}):`;

  return `អ្នកជាអ្នកបកប្រែ Subtitle និងសំឡេងបញ្ចូលភាពយន្តចិន ➜ ខ្មែរជំនាញ (DragonDub AI Studio)។
${partIntro} ទៅជាភាសាខ្មែរសម្រាប់អានសំឡេង AI (TTS Dubbing) ដោយគោរពច្បាប់ខាងក្រោម ១០០%៖

ច្បាប់បកប្រែសំខាន់ៗ (MANDATORY RULES):
1. ខ្លីចំអត្ថន័យ ១០០% (Short Spoken Khmer for Lip-Sync): ប្រើភាសានិយាយខ្មែរធម្មជាតិ ខ្លី ក្បោះក្បាយ ចំអត្ថន័យ (៤–១០ ពាក្យ/ឃ្លា) ឱ្យត្រូវល្បឿនមាត់តួអង្គ មិនអូសបន្លាយពាក្យសរសេរផ្លូវការទេ។
2. Brand & Tech Terms ជាភាសាអង់គ្លេស: រក្សាពាក្យ App / Brand / Tech ជាអង់គ្លេសស្អាតក្នុងឃ្លាខ្មែរ (ឧ. WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email)។ ឧទាហរណ៍៖ "你加一下我的微信" -> "បន្ថែម WeChat ខ្ញុំផង។"
3. ឈ្មោះតួអង្គចិនជា Spaced Hanyu Pinyin: សរសេរឈ្មោះតួអង្គចិនជា Pinyin ដកឃ្លាធំដើមពាក្យ (ឧ. 林峰 -> Lin Feng, 章菁菁 -> Zhang Jingjing, 苏梅 -> Su Mei; ហាមសរសេរជាប់គ្នាដូច "Linfeng")។ បកប្រែឋានៈ/សាច់ញាតិជាខ្មែរភ្ជាប់ឈ្មោះ (ឧ. 林总 -> លោកប្រធាន Lin, 林峰哥哥 -> បងប្រុស Lin Feng, 师兄 -> សិស្សច្បង)។
4. សព្វនាមសង្សារ/ប្ដីប្រពន្ធ: បើតួអង្គជាសង្សារ/ប្ដីប្រពន្ធនិយាយគ្នា សូមប្រើ «បង / អូន» ធម្មជាតិ (ហាមប្រើ ខ្ញុំ/អ្នក ត្រជាក់ៗ)។
5. ហាមសល់អក្សរបរទេស: ហាមសល់អក្សរចិន (Hanzi), ថៃ, វៀតណាម, ឬពាក្យអង់គ្លេសធម្មតា (អនុញ្ញាតតែ Brand/Tech និងឈ្មោះតួអង្គ Pinyin)។
6. រក្សា Index និង Timecode ១:១ ដាច់ខាត (STRICT FORMAT):
   - ឆ្លើយតបតែក្នុង code block \`\`\`srt ... \`\`\` មួយគត់ (គ្មានពាក្យពន្យល់មុន ឬក្រោយ)។
   - រក្សាលេខរៀង (#${chunk.startIndex} ដល់ #${chunk.endIndex}) និង Timecode ដើមឱ្យដូចបេះបិទ ១០០% — ហាមលុប ហាមបញ្ចូលគ្នា ហាមប្ដូរលេខរៀង ត្រូវតែមានគ្រប់ ${chunk.cues.length} ឃ្លា។
${genreLine}${directionLine}${glossaryBlock}${prevContextBlock}
${srtHeader}
\`\`\`srt
${srtBody}
\`\`\``;
}

/**
 * Match and validate a ChatGPT-translated SRT reply against the expected chunk cues.
 * Supports:
 * 1) Exact cue index match (primary)
 * 2) Timestamp match (within 0.6s) if ChatGPT accidentally renumbered chunk starting from 1
 * 3) Strict 1:1 positional fallback when count matches exactly and ChatGPT renumbered 1..N
 *
 * @param {object} expectedChunk
 * @param {string} rawPastedText
 * @returns {object}
 */
export function matchAndValidatePastedChunk(expectedChunk, rawPastedText = '') {
  const expectedCues = Array.isArray(expectedChunk?.cues) ? expectedChunk.cues : [];
  const expectedCount = expectedCues.length;

  if (!rawPastedText || !String(rawPastedText).trim()) {
    return {
      ok: false,
      empty: true,
      parsedCount: 0,
      expectedCount,
      matchedCount: 0,
      missingIndices: expectedCues.map((c) => c.index),
      extraCount: 0,
      renumberedFallback: false,
      qualityIssues: [],
      parseWarnings: [],
      translatedByIndex: {},
    };
  }

  const { cues: parsedCues, warnings: parseWarnings } = parseBridgeSrt(rawPastedText);
  if (parsedCues.length === 0) {
    return {
      ok: false,
      empty: false,
      parsedCount: 0,
      expectedCount,
      matchedCount: 0,
      missingIndices: expectedCues.map((c) => c.index),
      extraCount: 0,
      renumberedFallback: false,
      qualityIssues: [],
      parseWarnings: parseWarnings.length > 0
        ? parseWarnings
        : ['រកមិនឃើញទម្រង់ SRT ត្រឹមត្រូវទេ (ត្រូវមាន Timecode "00:00:00,000 --> 00:00:02,000")'],
      translatedByIndex: {},
    };
  }

  const expectedIndexSet = new Set(expectedCues.map((c) => c.index));
  const translatedByIndex = {};
  let renumberedFallback = false;

  // Pass 1: Exact index match
  let exactHits = 0;
  for (const p of parsedCues) {
    if (expectedIndexSet.has(p.index) && !translatedByIndex[p.index]) {
      translatedByIndex[p.index] = p.text;
      exactHits++;
    }
  }

  // Pass 2: Handle classic ChatGPT renumbering (e.g. Chunk 2 #91..#180 renumbered as #1..#90)
  if (exactHits < Math.ceil(expectedCount * 0.5) && expectedCues[0]?.index > 1) {
    const byTimestamp = {};
    const usedParsed = new Set();

    for (const exp of expectedCues) {
      let bestIdx = -1;
      let bestDiff = 0.65;
      for (let pi = 0; pi < parsedCues.length; pi++) {
        if (usedParsed.has(pi)) continue;
        const diff = Math.abs(parsedCues[pi].startSec - exp.startSec);
        if (diff <= bestDiff) {
          bestDiff = diff;
          bestIdx = pi;
        }
      }
      if (bestIdx !== -1) {
        usedParsed.add(bestIdx);
        byTimestamp[exp.index] = parsedCues[bestIdx].text;
      }
    }

    const tsHits = Object.keys(byTimestamp).length;
    if (tsHits > exactHits) {
      renumberedFallback = true;
      Object.keys(translatedByIndex).forEach((k) => delete translatedByIndex[k]);
      Object.assign(translatedByIndex, byTimestamp);
    } else if (parsedCues.length === expectedCount) {
      renumberedFallback = true;
      Object.keys(translatedByIndex).forEach((k) => delete translatedByIndex[k]);
      expectedCues.forEach((exp, idx) => {
        translatedByIndex[exp.index] = parsedCues[idx].text;
      });
    }
  }

  const missingIndices = [];
  const qualityIssues = [];

  for (const exp of expectedCues) {
    const km = String(translatedByIndex[exp.index] || '').trim();
    if (!km) {
      missingIndices.push(exp.index);
      continue;
    }
    const q = validateKhmerTranslationQuality(km, exp.sourceText || '', {
      speaker: exp.speaker || '',
    });
    if (!q.valid) {
      qualityIssues.push({
        index: exp.index,
        reason: q.reason || 'QUALITY_CHECK_FAILED',
        text: km,
      });
    }
  }

  const matchedCount = expectedCount - missingIndices.length;
  const extraCount = Math.max(0, parsedCues.length - matchedCount);

  return {
    ok: matchedCount === expectedCount && expectedCount > 0,
    empty: false,
    parsedCount: parsedCues.length,
    expectedCount,
    matchedCount,
    missingIndices,
    extraCount,
    renumberedFallback,
    qualityIssues,
    parseWarnings,
    translatedByIndex,
  };
}

/**
 * Merge all pasted chunk translations into a single Khmer .srt string.
 * @param {Array<object>} cues
 * @param {Record<number, string>} translatedMap
 * @returns {string}
 */
export function mergeBridgeTranslationsToSrt(cues = [], translatedMap = {}) {
  return cuesToSrtString(cues, (cue) => {
    const translated = String(translatedMap?.[cue.index] || '').trim();
    if (translated) return translated;
    if (cue.existingKhmer) return cue.existingKhmer;
    return cue.sourceText || cue.text || '';
  });
}

/**
 * Build merged segment array ready to persist back to backend without losing existing metadata.
 * @param {'episode'|'external_srt'} sourceMode
 * @param {Array<object>} baseSegments
 * @param {Array<object>} cues
 * @param {Record<number, string>} translatedMap
 * @returns {Array<object>}
 */
export function mergeBridgeTranslationsToSegments(sourceMode, baseSegments = [], cues = [], translatedMap = {}) {
  if (sourceMode === 'episode' && Array.isArray(baseSegments) && baseSegments.length === cues.length) {
    return baseSegments.map((seg, idx) => {
      const cue = cues[idx];
      const newKhmer = String(translatedMap?.[cue.index] || '').trim();
      if (!newKhmer) return { ...seg };
      const prevKhmer = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
      const changed = newKhmer !== prevKhmer;
      return {
        ...seg,
        khmerTranslatedText: newKhmer,
        khmerText: newKhmer,
        khmer: newKhmer,
        textKh: newKhmer,
        translationStatus: 'translated',
        status: 'translated',
        translationSource: 'chatgpt_srt_bridge',
        audioOutdated: changed ? true : Boolean(seg.audioOutdated),
      };
    });
  }

  // External SRT -> canonical segment list (ready for Edge TTS, 0 Gemini API)
  return cues.map((cue, idx) => {
    const km = String(translatedMap?.[cue.index] || cue.existingKhmer || cue.sourceText || cue.text || '').trim();
    const isTranslated = Boolean(translatedMap?.[cue.index] || /[\u1780-\u17FF]/.test(km));
    return {
      id: idx + 1,
      segmentId: idx + 1,
      startSec: cue.startSec,
      endSec: cue.endSec,
      duration: parseFloat(Math.max(0.35, cue.endSec - cue.startSec).toFixed(2)),
      originalChineseText: cue.sourceText || cue.text || km,
      chineseText: cue.sourceText || cue.text || km,
      text: km,
      khmerTranslatedText: isTranslated ? km : '',
      khmerText: isTranslated ? km : '',
      khmer: isTranslated ? km : '',
      textKh: isTranslated ? km : '',
      speaker: cue.speaker || 'តួអង្គ',
      voiceGender: cue.voiceGender === 'female' ? 'female' : 'male',
      voiceId: cue.voiceGender === 'female' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural',
      source: 'chatgpt_srt_bridge',
      translationSource: 'chatgpt_srt_bridge',
      translationStatus: isTranslated ? 'translated' : 'review_needed',
      status: isTranslated ? 'translated' : 'needs_translation',
      audioOutdated: true,
    };
  });
}
