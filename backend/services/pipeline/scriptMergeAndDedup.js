'use strict';

const { computeKhmerSimilarity } = require('./stages/stage6PromptAndConsistency');
const {
  DEFAULT_SEMANTIC_TIMEOUT_MS,
  getSegmentStartSec,
  getSegmentEndSec,
  getChineseText,
  getKhmerText,
  normalizeChineseForMatch,
  normalizeKhmerForMatch,
  computeChineseOverlap,
  computeKhmerTokenOverlap,
  hasNegationPolarityMismatch,
  hasSameStemNegationFlip,
  computeTimeRelation,
  extractPairTexts,
  stripInternalMergeFields,
  compareEntriesChronologically,
  reindexSegmentsChronologically,
  buildDuplicateClusters,
  collectClusterReasons,
  scoreSegmentForKeep,
  createGeminiSemanticEquivalenceChecker,
} = require('./scriptMergeHelpers');

const DEFAULT_MERGE_TIME_PROXIMITY_SEC = 1.35;
const DEFAULT_MERGE_TIGHT_PROXIMITY_SEC = 0.6;
const DEFAULT_MERGE_MIN_OVERLAP_SEC = 0.25;
const DEFAULT_MERGE_MIN_OVERLAP_RATIO = 0.25;
const DEFAULT_MERGE_TEXT_WINDOW_SEC = 5.0;
const DEFAULT_MERGE_LONG_TEXT_WINDOW_SEC = 10.0;
const DEFAULT_DEDUP_MAX_GAP_SEC = 3.0;
const DEFAULT_DEDUP_MAX_CLUSTER_SPAN_SEC = 12.0;
const DEFAULT_SEMANTIC_CONFIDENCE_THRESHOLD = 0.75;
const DEFAULT_SEMANTIC_MAX_PAIRS = 60;

function hasStrongOverlap(rel, opts) {
  return rel.overlapSec >= opts.minOverlapSec || (rel.overlapSec > 0 && rel.overlapRatio >= opts.minOverlapRatio);
}

function checkExactTextMatchInWindow(t, rel, opts) {
  const exactCn = Boolean(t.normCnA && t.normCnB && t.normCnA === t.normCnB);
  const exactKh = Boolean(t.normKhA && t.normKhB && t.normKhA === t.normKhB);
  if (!exactCn && !exactKh) return null;
  const maxLen = Math.max(t.normCnA.length, t.normKhA.length);
  const windowSec = maxLen >= 10 ? opts.longTextMatchWindowSec : opts.textMatchWindowSec;
  if (opts.globalTextMatch || rel.gapSec <= windowSec || rel.startDiffSec <= windowSec) {
    return exactCn ? 'exact_chinese' : 'exact_khmer';
  }
  return null;
}

function isCloseTimeTextMatch(t, rel) {
  if (rel.overlapSec > 0) return true;
  if ((!t.normCnA || !t.normCnB) && (!t.normKhA || !t.normKhB)) return true;
  if (computeChineseOverlap(t.cnA, t.cnB).score >= 0.55) return true;
  return Boolean(t.normKhA && t.normKhB && computeKhmerSimilarity(t.normKhA, t.normKhB) >= 0.55);
}

function matchesExistingSegment(existingSeg, scannedSeg, opts) {
  const rel = computeTimeRelation(existingSeg, scannedSeg);
  if (hasStrongOverlap(rel, opts)) return { matched: true, reason: 'timestamp_overlap', rel };

  const t = extractPairTexts(existingSeg, scannedSeg);
  const exactReason = checkExactTextMatchInWindow(t, rel, opts);
  if (exactReason) return { matched: true, reason: exactReason, rel };

  if (rel.startDiffSec <= opts.tightProximitySec || rel.midDiffSec <= opts.tightProximitySec) {
    return { matched: true, reason: 'tight_time_proximity', rel };
  }
  if (rel.startDiffSec > opts.timeProximitySec && rel.midDiffSec > opts.timeProximitySec) {
    return { matched: false, reason: null, rel };
  }
  const matched = isCloseTimeTextMatch(t, rel);
  return { matched, reason: matched ? 'time_proximity' : null, rel };
}

function buildMergeOptions(options = {}) {
  return {
    timeProximitySec: Number(options.timeProximitySec ?? DEFAULT_MERGE_TIME_PROXIMITY_SEC),
    tightProximitySec: Number(options.tightProximitySec ?? DEFAULT_MERGE_TIGHT_PROXIMITY_SEC),
    minOverlapSec: Number(options.minOverlapSec ?? DEFAULT_MERGE_MIN_OVERLAP_SEC),
    minOverlapRatio: Number(options.minOverlapRatio ?? DEFAULT_MERGE_MIN_OVERLAP_RATIO),
    textMatchWindowSec: Number(options.textMatchWindowSec ?? DEFAULT_MERGE_TEXT_WINDOW_SEC),
    longTextMatchWindowSec: Number(options.longTextMatchWindowSec ?? DEFAULT_MERGE_LONG_TEXT_WINDOW_SEC),
    globalTextMatch: Boolean(options.globalTextMatch),
    markNewAudioOutdated: Boolean(options.markNewAudioOutdated),
  };
}

function mergeMissingSegments(existingSegments = [], scannedSegments = [], options = {}) {
  const safeExisting = Array.isArray(existingSegments) ? existingSegments.filter(Boolean) : [];
  const safeScanned = Array.isArray(scannedSegments) ? scannedSegments.filter(Boolean) : [];
  const opts = buildMergeOptions(options);
  const entries = safeExisting.map((seg, idx) => ({ seg: { ...seg }, origin: 'existing', originalIndex: idx }));
  const skippedMatches = [];
  let addedCount = 0;

  for (let i = 0; i < safeScanned.length; i++) {
    const candidate = safeScanned[i];
    const matchIdx = safeExisting.findIndex((oldSeg) => matchesExistingSegment(oldSeg, candidate, opts).matched);
    if (matchIdx !== -1) {
      const check = matchesExistingSegment(safeExisting[matchIdx], candidate, opts);
      skippedMatches.push({ scannedIndex: i, existingIndex: matchIdx, reason: check.reason, startSec: getSegmentStartSec(candidate) });
      continue;
    }
    const preparedNew = opts.markNewAudioOutdated
      ? { ...candidate, audioFile: null, audioUrl: null, audioPath: null, audioGenerated: false, audioOutdated: true, ttsStatus: 'pending' }
      : { ...candidate };
    entries.push({ seg: preparedNew, origin: 'new', originalIndex: safeExisting.length + i });
    addedCount += 1;
  }

  const sortedEntries = [...entries].sort(compareEntriesChronologically);
  return {
    segments: reindexSegmentsChronologically(sortedEntries),
    originByIndex: sortedEntries.map((e) => e.origin),
    existingCount: safeExisting.length,
    scannedCount: safeScanned.length,
    keptExistingCount: safeExisting.length,
    addedCount,
    skippedMatchedCount: skippedMatches.length,
    skippedMatches,
  };
}

function classifyNearKhmer(normKhA, normKhB, khSim) {
  const minKh = Math.min(normKhA.length, normKhB.length);
  const maxKh = Math.max(normKhA.length, normKhB.length);
  if ((minKh >= 6 && khSim >= 0.78) || (minKh >= 4 && khSim >= 0.85)) {
    return { status: 'duplicate', reason: 'near_khmer', confidence: khSim };
  }
  const contains = normKhA.includes(normKhB) || normKhB.includes(normKhA);
  if (minKh >= 8 && maxKh > 0 && contains && minKh / maxKh >= 0.72) {
    return { status: 'duplicate', reason: 'near_khmer_containment', confidence: 0.86 };
  }
  return null;
}

function classifyNearChinese(normCnA, normCnB, cnOverlap) {
  const minCn = Math.min(normCnA.length, normCnB.length);
  const maxCn = Math.max(normCnA.length, normCnB.length);
  if (minCn >= 3 && cnOverlap.score >= 0.78) {
    return { status: 'duplicate', reason: 'near_chinese', confidence: cnOverlap.score };
  }
  if (minCn >= 3 && maxCn > 0 && cnOverlap.isSubsequence && minCn / maxCn >= 0.7) {
    return { status: 'duplicate', reason: 'near_chinese_subseq', confidence: 0.84 };
  }
  if (minCn >= 4 && maxCn > 0 && cnOverlap.containment >= 0.85 && minCn / maxCn >= 0.65) {
    return { status: 'duplicate', reason: 'near_chinese_containment', confidence: 0.82 };
  }
  return null;
}

function detectExactDuplicate(t) {
  if (t.normKhA && t.normKhB && t.normKhA === t.normKhB) {
    return { status: 'duplicate', reason: 'exact_khmer', confidence: 1.0 };
  }
  if (t.normCnA && t.normCnB && t.normCnA === t.normCnB) {
    return { status: 'duplicate', reason: 'exact_chinese', confidence: 1.0 };
  }
  return null;
}

function detectNearDuplicate(t, khSim, cnOverlap) {
  if (hasNegationPolarityMismatch(t.cnA, t.cnB, t.khA, t.khB)) return null;
  const near = classifyNearKhmer(t.normKhA, t.normKhB, khSim) || classifyNearChinese(t.normCnA, t.normCnB, cnOverlap);
  if (near) return near;
  if (cnOverlap.score >= 0.55 && khSim >= 0.5) {
    return { status: 'duplicate', reason: 'combined_cn_kh_similarity', confidence: (cnOverlap.score + khSim) / 2 };
  }
  return null;
}

function shouldCheckSemantically(t, rel, entryA, entryB, khSim, cnOverlap, isAdjacent) {
  const hasKhPair = t.normKhA.length >= 3 && t.normKhB.length >= 3;
  const hasCnPair = t.normCnA.length >= 2 && t.normCnB.length >= 2;
  if (!hasKhPair && !hasCnPair) return false;
  if (isAdjacent || entryA.origin !== entryB.origin) return true;
  if (rel.overlapSec > 0 || rel.gapSec <= 1.8 || rel.startDiffSec <= 2.5) return true;
  return khSim >= 0.3 || cnOverlap.score >= 0.3 || computeKhmerTokenOverlap(t.khA, t.khB) >= 0.3;
}

function classifyDuplicatePair(entryA, entryB, opts, isAdjacent = false) {
  const rel = computeTimeRelation(entryA.seg, entryB.seg);
  if (rel.overlapSec <= 0 && rel.gapSec > opts.maxGapSec) return { status: 'outside_window', rel };

  const t = extractPairTexts(entryA.seg, entryB.seg);
  const exact = detectExactDuplicate(t);
  if (exact) return { ...exact, rel };
  if (hasSameStemNegationFlip(t.cnA, t.cnB, t.khA, t.khB)) {
    return { status: 'distinct', reason: 'negation_mismatch', rel };
  }

  const khSim = (t.normKhA && t.normKhB) ? computeKhmerSimilarity(t.normKhA, t.normKhB) : 0;
  const cnOverlap = computeChineseOverlap(t.cnA, t.cnB);
  const near = detectNearDuplicate(t, khSim, cnOverlap);
  if (near) return { ...near, rel };

  if (shouldCheckSemantically(t, rel, entryA, entryB, khSim, cnOverlap, isAdjacent)) {
    return { status: 'borderline', khSim, cnScore: cnOverlap.score, rel };
  }
  return { status: 'distinct', rel };
}

function normalizeEntriesForDedup(segments = [], options = {}) {
  const safe = Array.isArray(segments) ? segments.filter(Boolean) : [];
  const originByIndex = Array.isArray(options.originByIndex) ? options.originByIndex : null;
  const existingIdSet = options.existingIdSet instanceof Set ? options.existingIdSet : null;
  return safe
    .map((seg, idx) => {
      const isOld = (originByIndex && originByIndex[idx] === 'existing') ||
        seg._mergeOrigin === 'existing' ||
        seg._isExisting === true ||
        Boolean(existingIdSet && (existingIdSet.has(seg.id) || existingIdSet.has(seg.segmentId)));
      return { seg: { ...seg }, origin: isOld ? 'existing' : 'new', originalIndex: idx };
    })
    .sort(compareEntriesChronologically);
}

function finalizeDedupClusters(entries, edges, maxClusterSpanSec) {
  const clusters = buildDuplicateClusters(entries, edges, maxClusterSpanSec);
  const edgeReasonsByPair = new Map(edges.map((e) => [`${Math.min(e.i, e.j)}:${Math.max(e.i, e.j)}`, e.reason]));
  const keptEntries = [];
  const removedSegments = [];
  const duplicateGroups = [];

  for (const memberIndices of clusters) {
    const members = memberIndices
      .map((idx) => ({ idx, entry: entries[idx], score: scoreSegmentForKeep(entries[idx]) }))
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : compareEntriesChronologically(a.entry, b.entry)));
    keptEntries.push(members[0].entry);
    if (members.length > 1) {
      const dropped = members.slice(1).map((m) => stripInternalMergeFields(m.entry.seg));
      removedSegments.push(...dropped);
      duplicateGroups.push({
        size: members.length,
        keptOrigin: members[0].entry.origin,
        keptStartSec: getSegmentStartSec(members[0].entry.seg),
        keptKhmer: getKhmerText(members[0].entry.seg),
        removedCount: dropped.length,
        reasons: collectClusterReasons(memberIndices, edgeReasonsByPair),
      });
    }
  }

  const sortedKept = [...keptEntries].sort(compareEntriesChronologically);
  return {
    segments: reindexSegmentsChronologically(sortedKept),
    originByIndex: sortedKept.map((e) => e.origin),
    removedSegments,
    duplicateGroups,
    removedCount: removedSegments.length,
  };
}

function compareBorderlinePriority(a, b) {
  const crossDiff = Number(b.originA !== b.originB) - Number(a.originA !== a.originB);
  if (crossDiff !== 0) return crossDiff;
  const overlapDiff = Number(b.overlapSec > 0) - Number(a.overlapSec > 0);
  if (overlapDiff !== 0) return overlapDiff;
  const simDiff = Math.max(b.khSim, b.cnScore) - Math.max(a.khSim, a.cnScore);
  return Math.abs(simDiff) > 0.05 ? simDiff : a.gapSec - b.gapSec;
}

function collectPairwiseCandidates(entries, opts) {
  const edges = [];
  const borderline = [];
  for (let i = 0; i < entries.length; i++) {
    const endI = getSegmentEndSec(entries[i].seg);
    for (let j = i + 1; j < entries.length; j++) {
      const startJ = getSegmentStartSec(entries[j].seg);
      if (startJ - endI > opts.maxGapSec) break;
      const verdict = classifyDuplicatePair(entries[i], entries[j], opts, j === i + 1);
      if (verdict.status === 'duplicate') {
        edges.push({ i, j, reason: verdict.reason, confidence: verdict.confidence });
      } else if (verdict.status === 'borderline') {
        borderline.push({
          pairId: `${i}_${j}`, i, j,
          startSecA: getSegmentStartSec(entries[i].seg), endSecA: endI,
          startSecB: startJ, endSecB: getSegmentEndSec(entries[j].seg, startJ),
          cnA: getChineseText(entries[i].seg), cnB: getChineseText(entries[j].seg),
          khA: getKhmerText(entries[i].seg), khB: getKhmerText(entries[j].seg),
          originA: entries[i].origin, originB: entries[j].origin,
          gapSec: verdict.rel.gapSec, overlapSec: verdict.rel.overlapSec,
          khSim: verdict.khSim || 0, cnScore: verdict.cnScore || 0,
        });
      }
    }
  }
  borderline.sort(compareBorderlinePriority);
  return { edges, borderline };
}

function emptyDedupResult(entries) {
  return {
    segments: reindexSegmentsChronologically(entries),
    originByIndex: entries.map((e) => e.origin),
    removedSegments: [],
    duplicateGroups: [],
    removedCount: 0,
    semanticChecksCount: 0,
    semanticMatchesCount: 0,
  };
}

function resolveSemanticChecker(options) {
  if (typeof options.semanticEquivalenceFn === 'function') return options.semanticEquivalenceFn;
  if (!options.aiClient) return null;
  return createGeminiSemanticEquivalenceChecker({
    aiClient: options.aiClient,
    modelName: options.modelName,
    timeoutMs: options.semanticTimeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS,
    signal: options.signal,
  });
}

function appendMatchingSemanticEdges(verdicts, pairById, edges, minConfidence) {
  if (!Array.isArray(verdicts)) return 0;
  let matches = 0;
  for (const item of verdicts) {
    if (!item || item.sameMeaning !== true) continue;
    const pair = pairById.get(String(item.pairId || ''));
    const conf = typeof item.confidence === 'number' ? item.confidence : 1.0;
    if (pair && conf >= minConfidence) {
      edges.push({ i: pair.i, j: pair.j, reason: 'semantic_same_meaning', confidence: conf });
      matches += 1;
    }
  }
  return matches;
}

async function applySemanticVerdicts(checker, borderline, edges, { maxSemanticPairs, minConfidence, signal }) {
  if (!checker || borderline.length === 0 || signal?.aborted) {
    return { semanticChecksCount: 0, semanticMatchesCount: 0 };
  }
  const batch = borderline.slice(0, Math.max(0, maxSemanticPairs));
  let semanticMatchesCount = 0;
  try {
    const verdicts = await checker(batch);
    const pairById = new Map(batch.map((p) => [p.pairId, p]));
    semanticMatchesCount = appendMatchingSemanticEdges(verdicts, pairById, edges, minConfidence);
  } catch (_err) {
    // Fail-open: deterministic dedup results remain intact if semantic API fails
  }
  return { semanticChecksCount: batch.length, semanticMatchesCount };
}

function deduplicateMergedSegmentsSync(segments = [], options = {}) {
  const maxGapSec = Number(options.maxGapSec ?? DEFAULT_DEDUP_MAX_GAP_SEC);
  const maxClusterSpanSec = Number(options.maxClusterSpanSec ?? DEFAULT_DEDUP_MAX_CLUSTER_SPAN_SEC);
  const entries = normalizeEntriesForDedup(segments, options);
  if (entries.length < 2) return emptyDedupResult(entries);
  const { edges } = collectPairwiseCandidates(entries, { maxGapSec });
  return { ...finalizeDedupClusters(entries, edges, maxClusterSpanSec), semanticChecksCount: 0, semanticMatchesCount: 0 };
}

async function deduplicateMergedSegments(segments = [], options = {}) {
  const maxGapSec = Number(options.maxGapSec ?? DEFAULT_DEDUP_MAX_GAP_SEC);
  const maxClusterSpanSec = Number(options.maxClusterSpanSec ?? DEFAULT_DEDUP_MAX_CLUSTER_SPAN_SEC);
  const entries = normalizeEntriesForDedup(segments, options);
  if (entries.length < 2) return emptyDedupResult(entries);

  const { edges, borderline } = collectPairwiseCandidates(entries, { maxGapSec });
  const sem = await applySemanticVerdicts(resolveSemanticChecker(options), borderline, edges, {
    maxSemanticPairs: Number(options.maxSemanticPairs ?? DEFAULT_SEMANTIC_MAX_PAIRS),
    minConfidence: Number(options.semanticConfidenceThreshold ?? DEFAULT_SEMANTIC_CONFIDENCE_THRESHOLD),
    signal: options.signal,
  });
  return { ...finalizeDedupClusters(entries, edges, maxClusterSpanSec), ...sem };
}

async function mergeAndDeduplicateScriptSegments(existingSegments = [], scannedSegments = [], options = {}) {
  const autoDeduplicate = options.autoDeduplicate !== false;
  const merged = mergeMissingSegments(existingSegments, scannedSegments, options);
  const deduped = autoDeduplicate
    ? await deduplicateMergedSegments(merged.segments, { ...options, originByIndex: merged.originByIndex })
    : {
        segments: merged.segments,
        originByIndex: merged.originByIndex,
        removedSegments: [],
        duplicateGroups: [],
        removedCount: 0,
        semanticChecksCount: 0,
        semanticMatchesCount: 0,
      };
  return {
    segments: deduped.segments,
    originByIndex: deduped.originByIndex,
    removedSegments: deduped.removedSegments,
    duplicateGroups: deduped.duplicateGroups,
    report: {
      fillMissing: true,
      autoDeduplicate,
      existingCount: merged.existingCount,
      scannedCount: merged.scannedCount,
      keptExistingCount: deduped.originByIndex.filter((o) => o === 'existing').length,
      addedCount: deduped.originByIndex.filter((o) => o === 'new').length,
      skippedMatchedCount: merged.skippedMatchedCount,
      removedDuplicatesCount: deduped.removedCount,
      finalCount: deduped.segments.length,
      semanticChecksCount: deduped.semanticChecksCount,
      semanticMatchesCount: deduped.semanticMatchesCount,
      duplicateGroupsCount: deduped.duplicateGroups.length,
      duplicateGroups: deduped.duplicateGroups,
    },
  };
}

module.exports = {
  DEFAULT_MERGE_TIME_PROXIMITY_SEC,
  DEFAULT_DEDUP_MAX_GAP_SEC,
  normalizeChineseForMatch,
  normalizeKhmerForMatch,
  computeChineseOverlap,
  computeTimeRelation,
  hasNegationPolarityMismatch,
  hasSameStemNegationFlip,
  mergeMissingSegments,
  deduplicateMergedSegmentsSync,
  deduplicateMergedSegments,
  mergeAndDeduplicateScriptSegments,
  createGeminiSemanticEquivalenceChecker,
};
