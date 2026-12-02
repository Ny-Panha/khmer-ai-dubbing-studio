/**
 * Batch Merge All .SRT Bridge Engine
 *
 * Merges multiple episode Chinese .SRT scripts (e.g. EP6..EP29) into ONE combined
 * copy-paste block or single downloadable .SRT file with explicit `=== EP# ===` markers,
 * then auto-splits pasted text or imported .srt/.txt file(s) back into every episode
 * 1:1 while preserving each episode's Male/Female acoustic voices & timestamps (0 Gemini API).
 */

import {
  segmentsToBridgeCues,
  cuesToSrtString,
  parseBridgeSrt,
  matchAndValidatePastedChunk,
  mergeBridgeTranslationsToSegments,
} from './chatgptSrtBridge.js';

export const BATCH_GROUP_SIZE_OPTIONS = Object.freeze(['all', 3, 5, 10]);

/**
 * Extract numeric episode number safely from episode object.
 * @param {object} ep
 * @param {number} [fallbackIdx=0]
 * @returns {number}
 */
export function getEpisodeNumberSafe(ep, fallbackIdx = 0) {
  const explicit = Number(ep?.episodeNumber);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  const idMatch = String(ep?.id || '').match(/(\d+)/);
  if (idMatch) {
    const parsed = parseInt(idMatch[1], 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  const titleMatch = String(ep?.title || '').match(/(\d+)/);
  if (titleMatch) {
    const parsed = parseInt(titleMatch[1], 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return fallbackIdx + 1;
}

/**
 * Extract stored segments array from an episode object.
 * @param {object} ep
 * @returns {Array<object>}
 */
export function getEpisodeSegmentsSafe(ep) {
  if (!ep) return [];
  if (Array.isArray(ep?.scriptData?.segments)) return ep.scriptData.segments;
  if (Array.isArray(ep?.scriptSegments)) return ep.scriptSegments;
  if (Array.isArray(ep?.segments)) return ep.segments;
  return [];
}

/**
 * Build merged episode payload groups (`'all'` = 1 single merged block/file, or groups of 3/5/10 episodes).
 * @param {Array<object>} episodes
 * @param {'all'|number} [groupSize='all']
 * @returns {Array<object>}
 */
export function buildMergedEpisodeGroups(episodes = [], groupSize = 'all') {
  const prepared = (Array.isArray(episodes) ? episodes : [])
    .map((ep, idx) => {
      const segments = getEpisodeSegmentsSafe(ep);
      const cues = segmentsToBridgeCues(segments);
      const epNum = getEpisodeNumberSafe(ep, idx);
      return {
        ep,
        epId: String(ep?.id || `ep_${epNum}`),
        epNum,
        segments,
        cues,
        totalCues: cues.length,
      };
    })
    .filter((item) => item.totalCues > 0)
    .sort((a, b) => a.epNum - b.epNum);

  if (prepared.length === 0) return [];

  const isAll = groupSize === 'all' || !Number.isFinite(Number(groupSize)) || Number(groupSize) <= 0;
  const size = isAll ? prepared.length : Math.max(1, Math.min(prepared.length, Math.round(Number(groupSize))));

  const groups = [];
  for (let start = 0; start < prepared.length; start += size) {
    const slice = prepared.slice(start, start + size);
    const firstEp = slice[0].epNum;
    const lastEp = slice[slice.length - 1].epNum;
    const rangeLabel = firstEp === lastEp ? `EP${firstEp}` : `EP${firstEp}–EP${lastEp}`;
    const totalCues = slice.reduce((sum, item) => sum + item.totalCues, 0);

    const sections = slice.map((item) => {
      const srtBody = cuesToSrtString(item.cues, (cue) => cue.sourceText || cue.text || '');
      return `=== EP${item.epNum} ===\n${srtBody.trim()}`;
    });

    groups.push({
      groupIndex: groups.length + 1,
      rangeLabel,
      label: isAll ? `ទាំងអស់ (${slice.length} ភាគ · ${rangeLabel})` : `ដុំ ${groups.length + 1} (${rangeLabel})`,
      episodes: slice,
      episodeCount: slice.length,
      totalCues,
      mergedSrt: sections.join('\n\n') + '\n',
    });
  }

  return groups;
}

/**
 * Build Master Prompt for Batch Merged Episodes (for either 1-click Copy All or Uploaded .SRT File).
 * @param {object} group
 * @param {object} [options]
 * @returns {string}
 */
export function buildBatchMergePrompt(group, options = {}) {
  if (!group || !Array.isArray(group.episodes) || group.episodes.length === 0) return '';
  const {
    seriesTitle = '',
    genre = '',
    glossaryEntries = [],
    includeSrtBody = true,
  } = options;

  const epListStr = group.episodes.map((e) => `EP${e.epNum} (${e.totalCues} cues)`).join(', ');

  const glossaryBlock = Array.isArray(glossaryEntries) && glossaryEntries.length > 0
    ? `\n📖 SERIES CHARACTER / TERM GLOSSARY (MUST FOLLOW CONSISTENTLY):\n${glossaryEntries
        .slice(0, 40)
        .map((g) => `- ${g.source || g.chinese || g.original} => ${g.target || g.khmer || g.name}`)
        .join('\n')}\n`
    : '';

  const lines = [
    `អ្នកជាអ្នកបកប្រែ Subtitle រឿងភាគចិន → ភាសាខ្មែរសម្រាប់ពាក្យបញ្ចូលសំឡេង (Khmer Dubbing Studio)។`,
    seriesTitle ? `រឿង: ${seriesTitle}${genre && genre !== 'auto' ? ` | ប្រភេទ: ${genre}` : ''}` : null,
    `វិសាលភាព: ${group.rangeLabel} (${group.episodeCount} ភាគ · សរុប ${group.totalCues} ឃ្លា)`,
    `បញ្ជីភាគ: ${epListStr}`,
    ``,
    `⚠️ ច្បាប់ដាច់ខាត (STRICT RULES — MUST OBEY 100%):`,
    `1. រក្សាស្លាកបែងចែកភាគ "=== EP# ===" (ឧ. === EP${group.episodes[0].epNum} ===), លេខរៀង (1, 2, 3...) និង Timecode (00:00:00,000 --> 00:00:00,000) ដដែល 100% — ហាមលុប ហាមប្តូរ ហាមបូក ឬកាត់ឃ្លាចោលដាច់ខាត!`,
    `2. ប្រែជាភាសាខ្មែរនិយាយធម្មជាតិ ខ្លី ចំអត្ថន័យ ស្រួលអានបញ្ចូលសំឡេង (AI TTS) និងទាន់ចង្វាក់មាត់ (កុំវែងពេក)។`,
    `3. ឈ្មោះតួអង្គចិន / ឈ្មោះទីក្រុងចិន: សរសេរជា Hanyu Pinyin ដកឃ្លាស្អាត (ឧ. Lin Feng, Su Xiu, Chen, Xiyang) — កុំទុកអក្សរចិន!`,
    `4. ពាក្យបច្ចេកទេស / Brand / យីហោ (iPhone, System, VIP, CEO, LVL, Boss...): រក្សាជាភាសាអង់គ្លេសដដែល។`,
    `5. សព្វនាមសមរម្យតាមទំនាក់ទំនងតួអង្គ (បង/អូន, ឯង/អញ, លោក/អ្នកនាង, លោកគ្រូ/សិស្សប្អូន) និងកុំទុកអក្សរចិន Hanzi សល់សូម្បី ១ តួ។`,
    includeSrtBody
      ? `6. ឆ្លើយតបត្រឡប់មកវិញជាទម្រង់ === EP# === + SRT ក្នុង code block \`\`\`srt ... \`\`\` តែប៉ុណ្ណោះ (មិនបាច់ពន្យល់វែងទេ)។`
      : `6. ខ្ញុំបាន Upload File .srt ភ្ជាប់មកជាមួយហើយ — សូមប្រែគ្រប់ភាគក្នុង File នោះជាភាសាខ្មែរ ដោយរក្សាស្លាក "=== EP# ===", លេខរៀង និង Timecode ដដែល 100% រួចបង្កើតជា File .srt ខ្មែរឱ្យខ្ញុំ Download វិញ (ឬឆ្លើយជា \`\`\`srt code block)។`,
    glossaryBlock || null,
  ].filter((line) => line !== null);

  if (includeSrtBody) {
    lines.push('```srt');
    lines.push(group.mergedSrt.trim());
    lines.push('```');
  }

  return lines.join('\n');
}

/**
 * Extract an episode number from a filename such as "EP6_khmer.srt", "ep_12.srt", "ភាគទី 8.txt".
 * @param {string} fileName
 * @returns {number|null}
 */
export function extractEpisodeNumberFromFilename(fileName = '') {
  const clean = String(fileName || '').trim();
  if (!clean) return null;
  const patterns = [
    /(?:^|[\s._\-[(])(?:ep|episode)[\s._-]*0*(\d+)(?=$|[\s._\-)\]]|\.[a-z0-9]+$)/i,
    /ភាគ(?:ទី)?\s*0*(\d+)/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * Parse a single episode marker header line (returns integer EP number or null).
 * Supports:
 *   === EP6 ===, === EP 06 ===, --- EP6 ---, ### EP6, **EP6**, [EP6], EP6:, === ភាគ 6 ===, === ភាគទី 6 ===
 * @param {string} line
 * @returns {number|null}
 */
export function parseEpisodeMarkerLine(line = '') {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.includes('-->')) return null;

  // Strip surrounding markdown / decorative punctuation
  const stripped = trimmed
    .replace(/^[=\-#*•▪▸►[(\s]+/, '')
    .replace(/[=\-#*•▪▸►\]):\s]+$/, '')
    .trim();

  if (!stripped || stripped.length > 48) return null;

  const patterns = [
    /^(?:ep|episode)[\s._\-:#]*0*(\d+)(?:\s*(?:\(.*\)|[-–—:].*)?)?$/i,
    /^ភាគ(?:ទី)?[\s._\-:#]*0*(\d+)(?:\s*(?:\(.*\)|[-–—:].*)?)?$/i,
  ];

  for (const re of patterns) {
    const m = stripped.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * Strip markdown code fences while keeping `=== EP# ===` markers intact (even if markers sit outside or inside fences).
 * @param {string} rawText
 * @returns {string}
 */
function stripFencesPreservingMarkers(rawText = '') {
  return String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/^```(?:srt|subrip|text|txt)?\s*$/gim, '');
}

/**
 * Auto-split pasted text or imported file content back into matched per-episode translations.
 * Supports:
 *   1) Explicit `=== EP# ===` markers (primary — works for partial or full multi-episode output)
 *   2) Single-episode filename match (e.g. uploading `EP6_khmer.srt`, `EP7_khmer.srt` together)
 *   3) Timestamp-reset boundary detection (if ChatGPT stripped all `=== EP# ===` markers)
 *   4) Exact cumulative sequential cue-count split (final fallback if continuous timestamps)
 *
 * @param {string} rawText
 * @param {Array<object>} targetEpisodes - array of prepared episode items `{ ep, epId, epNum, cues, segments, totalCues }` OR raw episode objects
 * @param {{ fileName?: string }} [options]
 * @returns {object}
 */
export function parseMergedEpisodesImport(rawText = '', targetEpisodes = [], options = {}) {
  const preparedTargets = (Array.isArray(targetEpisodes) ? targetEpisodes : [])
    .map((item, idx) => {
      if (item && item.ep && Array.isArray(item.cues)) return item;
      const segments = getEpisodeSegmentsSafe(item);
      const cues = segmentsToBridgeCues(segments);
      const epNum = getEpisodeNumberSafe(item, idx);
      return {
        ep: item,
        epId: String(item?.id || `ep_${epNum}`),
        epNum,
        segments,
        cues,
        totalCues: cues.length,
      };
    })
    .filter((item) => item.totalCues > 0)
    .sort((a, b) => a.epNum - b.epNum);

  const byEpNum = new Map(preparedTargets.map((item) => [item.epNum, item]));
  const cleaned = stripFencesPreservingMarkers(rawText);

  if (!cleaned.trim() || preparedTargets.length === 0) {
    return {
      strategyUsed: 'empty',
      matchedByEpId: {},
      perEpisodeResults: [],
      unmatchedMarkers: [],
      totalMatchedCues: 0,
      totalMatchedEpisodes: 0,
      completeEpisodesCount: 0,
      warningCount: 0,
    };
  }

  // Strategy 1: Scan line-by-line for `=== EP# ===` markers
  const lines = cleaned.split('\n');
  const sectionsByEpNum = new Map();
  const unmatchedMarkers = [];
  let currentEpNum = null;
  let currentBuf = [];

  const flushSection = () => {
    if (currentEpNum === null) return;
    const body = currentBuf.join('\n').trim();
    if (body) {
      if (byEpNum.has(currentEpNum)) {
        const existing = sectionsByEpNum.get(currentEpNum) || '';
        sectionsByEpNum.set(currentEpNum, existing ? `${existing}\n\n${body}` : body);
      } else {
        unmatchedMarkers.push(`EP${currentEpNum}`);
      }
    }
    currentBuf = [];
  };

  let markerHits = 0;
  for (const line of lines) {
    const markerEp = parseEpisodeMarkerLine(line);
    if (markerEp !== null) {
      flushSection();
      currentEpNum = markerEp;
      markerHits++;
      continue;
    }
    if (currentEpNum !== null) {
      currentBuf.push(line);
    }
  }
  flushSection();

  const matchedByEpId = {};
  const perEpisodeResults = [];
  let strategyUsed = 'markers';

  const scoreEpisodeText = (target, textBlock) => {
    const validation = matchAndValidatePastedChunk({ cues: target.cues }, textBlock);
    if (validation.matchedCount > 0) {
      matchedByEpId[target.epId] = { ...validation.translatedByIndex };
    }
    perEpisodeResults.push({
      epId: target.epId,
      epNum: target.epNum,
      expectedCount: target.totalCues,
      matchedCount: validation.matchedCount,
      missingCount: validation.missingIndices.length,
      missingIndices: validation.missingIndices,
      qualityIssues: validation.qualityIssues || [],
      ok: validation.ok,
      renumberedFallback: Boolean(validation.renumberedFallback),
    });
  };

  if (markerHits > 0 && sectionsByEpNum.size > 0) {
    strategyUsed = 'markers';
    for (const [epNum, body] of sectionsByEpNum.entries()) {
      const target = byEpNum.get(epNum);
      if (target) scoreEpisodeText(target, body);
    }
  } else {
    // No explicit `=== EP# ===` markers found — check filename match first
    const fileEpNum = extractEpisodeNumberFromFilename(options?.fileName || '');
    if (fileEpNum !== null && byEpNum.has(fileEpNum)) {
      strategyUsed = 'filename';
      scoreEpisodeText(byEpNum.get(fileEpNum), cleaned);
    } else if (preparedTargets.length === 1) {
      strategyUsed = 'single_target';
      scoreEpisodeText(preparedTargets[0], cleaned);
    } else {
      // Fallback: Parse flat SRT and detect episode boundaries via timestamp resets OR exact cue counts
      const { cues: allParsedCues } = parseBridgeSrt(cleaned);
      if (allParsedCues.length > 0) {
        // Group cues by timestamp reset (e.g. EP6 ends at 00:04:58, EP7 restarts at 00:00:01)
        const resetGroups = [];
        let bucket = [allParsedCues[0]];
        for (let i = 1; i < allParsedCues.length; i++) {
          const prev = allParsedCues[i - 1];
          const cur = allParsedCues[i];
          const isTimestampReset =
            (prev.startSec >= 30 && cur.startSec < 25 && cur.startSec + 10 < prev.startSec) ||
            (cur.index === 1 && prev.index > 5 && cur.startSec <= prev.startSec);
          if (isTimestampReset) {
            resetGroups.push(bucket);
            bucket = [cur];
          } else {
            bucket.push(cur);
          }
        }
        if (bucket.length > 0) resetGroups.push(bucket);

        if (resetGroups.length > 1 && resetGroups.length <= preparedTargets.length) {
          strategyUsed = 'timestamp_resets';
          resetGroups.forEach((grpCues, gIdx) => {
            const target = preparedTargets[gIdx];
            if (!target) return;
            const rebuilt = cuesToSrtString(grpCues, (c) => c.text || '');
            scoreEpisodeText(target, rebuilt);
          });
        } else {
          // Sequential cue-count slice fallback (when ChatGPT flattened numbering #1..#N across episodes)
          strategyUsed = 'sequential_counts';
          let offset = 0;
          for (const target of preparedTargets) {
            if (offset >= allParsedCues.length) break;
            const slice = allParsedCues.slice(offset, offset + target.totalCues);
            offset += slice.length;
            if (slice.length === 0) break;
            const normalizedSlice = slice.map((c, idx) => ({
              ...c,
              index: target.cues[idx]?.index ?? idx + 1,
            }));
            const rebuilt = cuesToSrtString(normalizedSlice, (c) => c.text || '');
            scoreEpisodeText(target, rebuilt);
          }
        }
      }
    }
  }

  perEpisodeResults.sort((a, b) => a.epNum - b.epNum);

  const totalMatchedCues = perEpisodeResults.reduce((sum, r) => sum + r.matchedCount, 0);
  const totalMatchedEpisodes = perEpisodeResults.filter((r) => r.matchedCount > 0).length;
  const completeEpisodesCount = perEpisodeResults.filter((r) => r.ok).length;
  const warningCount = perEpisodeResults.reduce((sum, r) => sum + (r.qualityIssues?.length || 0), 0);

  return {
    strategyUsed,
    matchedByEpId,
    perEpisodeResults,
    unmatchedMarkers: Array.from(new Set(unmatchedMarkers)),
    totalMatchedCues,
    totalMatchedEpisodes,
    completeEpisodesCount,
    warningCount,
  };
}

/**
 * Merge newly imported per-episode translations into previously accumulated translations
 * without losing earlier episodes (ideal when ChatGPT responds across 2-3 turns or multiple files).
 *
 * @param {Record<string, Record<number, string>>} prevByEpId
 * @param {Record<string, Record<number, string>>} incomingByEpId
 * @returns {Record<string, Record<number, string>>}
 */
export function mergeAccumulatedEpisodeTranslations(prevByEpId = {}, incomingByEpId = {}) {
  const next = { ...(prevByEpId || {}) };
  for (const [epId, cueMap] of Object.entries(incomingByEpId || {})) {
    if (!cueMap || typeof cueMap !== 'object') continue;
    next[epId] = {
      ...(next[epId] || {}),
      ...cueMap,
    };
  }
  return next;
}

/**
 * Build final lossless segment array for a single episode from accumulated merged translations.
 * @param {object} preparedEp - `{ ep, epId, epNum, segments, cues, totalCues }`
 * @param {Record<number, string>} translatedMap
 * @returns {Array<object>}
 */
export function buildMergedEpisodeSegmentsForSave(preparedEp, translatedMap = {}) {
  if (!preparedEp || !Array.isArray(preparedEp.segments) || !Array.isArray(preparedEp.cues)) {
    return [];
  }
  return mergeBridgeTranslationsToSegments('episode', preparedEp.segments, preparedEp.cues, translatedMap);
}
