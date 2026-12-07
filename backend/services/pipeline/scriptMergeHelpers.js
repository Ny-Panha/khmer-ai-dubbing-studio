'use strict';

const { Type } = require('@google/genai');
const { parseTimeToSeconds } = require('./pipelineTypes');
const { computeKhmerSimilarity } = require('./stages/stage6PromptAndConsistency');
const { validateKhmerTranslationQuality } = require('../../utils/translationQuality');
const { isPlaceholderSpeakerName, isGenericSpeakerName } = require('../../models/speakerRegistry');
const { GEMINI_SAFETY_SETTINGS_BLOCK_NONE } = require('../geminiKeyManager');

const DEFAULT_SEMANTIC_TIMEOUT_MS = 12000;

const CN_STRIP_RE = /[，。！？；：、,.!?;:'"“”‘’()（）【】[\]「」『』《》<>…—–\-·•~`@#$%^&*+=|\\/\s]+/g;
const KH_STRIP_RE = /[\u200B-\u200D\uFEFF។៕៖៘៙៚,.;:!?'“”‘’"()（）【】[\]「」『』《》<>…—–\-·•~`@#$%^&*+=|\\/\s]+/g;
const CN_NEGATION_RE = /(?:不是|没有|不要|不能|不会|别|勿|莫|休想|不|没|无|非)/g;
const KH_NEGATION_RE = /(?:មិនមែន|មិនបាន|មិនដែល|មិនអាច|មិន|អត់|កុំ|គ្មាន|ពុំ)/g;
const KH_NEG_SUFFIX_RE = /ទេ$/g;

const SEMANTIC_DEDUP_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    results: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          pairId: { type: Type.STRING },
          sameMeaning: { type: Type.BOOLEAN },
          confidence: { type: Type.NUMBER },
        },
        required: ['pairId', 'sameMeaning'],
      },
    },
  },
  required: ['results'],
};

function getSegmentStartSec(seg) {
  const raw = seg?.startSec ?? seg?.sourceStartSec;
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw);
  const parsed = parseTimeToSeconds(raw ?? seg?.startTime ?? seg?.start, 0);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function getSegmentEndSec(seg, startSec = getSegmentStartSec(seg)) {
  const raw = seg?.endSec ?? seg?.sourceEndSec;
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(startSec, raw);
  const fallback = startSec + Math.max(0, Number(seg?.duration || 0));
  const parsed = parseTimeToSeconds(raw ?? seg?.endTime ?? seg?.end, fallback);
  return Number.isFinite(parsed) ? Math.max(startSec, parsed) : startSec;
}

function getChineseText(seg) {
  return String(
    seg?.originalChineseText ?? seg?.chineseText ?? seg?.originalText ?? seg?.original ?? seg?.textZh ?? ''
  ).trim();
}

function getKhmerText(seg) {
  return String(
    seg?.khmerTranslatedText ?? seg?.khmerText ?? seg?.khmer ?? seg?.textKh ?? ''
  ).trim();
}

function normalizeChineseForMatch(text = '') {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(CN_STRIP_RE, '')
    .trim();
}

function normalizeKhmerForMatch(text = '') {
  return String(text || '')
    .normalize('NFC')
    // Unify interchangeable Khmer subscript Ta (\u17D2\u178F) and Da (\u17D2\u178D)
    .replace(/\u17D2\u178D/g, '\u17D2\u178F')
    .toLowerCase()
    .replace(KH_STRIP_RE, '')
    .trim();
}

function isOrderedSubsequence(shortStr, longStr) {
  if (!shortStr || !longStr || shortStr.length > longStr.length) return false;
  let si = 0;
  for (let li = 0; li < longStr.length && si < shortStr.length; li++) {
    if (longStr[li] === shortStr[si]) si += 1;
  }
  return si === shortStr.length;
}

function countCommonCharacters(strA, strB) {
  const counts = new Map();
  for (const ch of strA) counts.set(ch, (counts.get(ch) || 0) + 1);
  let common = 0;
  for (const ch of strB) {
    const left = counts.get(ch) || 0;
    if (left > 0) {
      common += 1;
      counts.set(ch, left - 1);
    }
  }
  return common;
}

function computeChineseOverlap(cnA = '', cnB = '') {
  const normA = normalizeChineseForMatch(cnA);
  const normB = normalizeChineseForMatch(cnB);
  if (!normA || !normB) {
    return { exact: false, dice: 0, charDice: 0, containment: 0, isSubsequence: false, score: 0 };
  }
  if (normA === normB) {
    return { exact: true, dice: 1, charDice: 1, containment: 1, isSubsequence: true, score: 1 };
  }
  const dice = computeKhmerSimilarity(normA, normB);
  const common = countCommonCharacters(normA, normB);
  const minLen = Math.min(normA.length, normB.length);
  const charDice = (2 * common) / (normA.length + normB.length);
  const containment = common / minLen;
  const isSubseq = minLen >= 2 && (
    normA.length <= normB.length ? isOrderedSubsequence(normA, normB) : isOrderedSubsequence(normB, normA)
  );
  const score = minLen <= 2 ? dice : Math.max(dice, charDice * (isSubseq ? 0.98 : 0.85));
  return { exact: false, dice, charDice, containment, isSubsequence: isSubseq, score };
}

function computeKhmerTokenOverlap(khA = '', khB = '') {
  const tokA = String(khA || '').trim().split(/\s+/).map(normalizeKhmerForMatch).filter((t) => t.length >= 2);
  const tokB = String(khB || '').trim().split(/\s+/).map(normalizeKhmerForMatch).filter((t) => t.length >= 2);
  if (tokA.length < 2 || tokB.length < 2) return 0;
  const setA = new Set(tokA);
  const setB = new Set(tokB);
  let common = 0;
  for (const t of setA) {
    if (setB.has(t)) common += 1;
  }
  return (2 * common) / (setA.size + setB.size);
}

function hasRegexMatch(re, str) {
  re.lastIndex = 0;
  return re.test(str);
}

function hasNegationPolarityMismatch(cnA = '', cnB = '', khA = '', khB = '') {
  const normCnA = normalizeChineseForMatch(cnA);
  const normCnB = normalizeChineseForMatch(cnB);
  if (normCnA && normCnB && hasRegexMatch(CN_NEGATION_RE, normCnA) !== hasRegexMatch(CN_NEGATION_RE, normCnB)) {
    return true;
  }
  const normKhA = normalizeKhmerForMatch(khA);
  const normKhB = normalizeKhmerForMatch(khB);
  return Boolean(
    normKhA && normKhB && hasRegexMatch(KH_NEGATION_RE, normKhA) !== hasRegexMatch(KH_NEGATION_RE, normKhB)
  );
}

/**
 * True only when A and B have opposite negation polarity on the SAME core stem
 * (e.g. "我去医院" vs "我不去医院", "ខ្ញុំទៅ" vs "ខ្ញុំមិនទៅទេ").
 * Allows antonym-negation paraphrases like "别走" ("don't go") vs "留下来" ("stay")
 * to proceed to semantic equivalence checking.
 */
function hasSingleLangNegationFlip(normA, normB, negRe, simFn, suffixRe = null) {
  if (!normA || !normB) return false;
  if (hasRegexMatch(negRe, normA) === hasRegexMatch(negRe, normB)) return false;
  const strip = (s) => (suffixRe ? s.replace(negRe, '').replace(suffixRe, '') : s.replace(negRe, ''));
  const stemA = strip(normA);
  const stemB = strip(normB);
  return Boolean(stemA && stemB && (stemA === stemB || simFn(stemA, stemB) >= 0.55));
}

function hasSameStemNegationFlip(cnA = '', cnB = '', khA = '', khB = '') {
  const cnFlip = hasSingleLangNegationFlip(
    normalizeChineseForMatch(cnA),
    normalizeChineseForMatch(cnB),
    CN_NEGATION_RE,
    (a, b) => computeChineseOverlap(a, b).score
  );
  if (cnFlip) return true;
  return hasSingleLangNegationFlip(
    normalizeKhmerForMatch(khA),
    normalizeKhmerForMatch(khB),
    KH_NEGATION_RE,
    computeKhmerSimilarity,
    KH_NEG_SUFFIX_RE
  );
}

function computeTimeRelation(segA, segB) {
  const sA = getSegmentStartSec(segA);
  const eA = getSegmentEndSec(segA, sA);
  const sB = getSegmentStartSec(segB);
  const eB = getSegmentEndSec(segB, sB);
  const overlapSec = Math.max(0, Math.min(eA, eB) - Math.max(sA, sB));
  const gapSec = Math.max(0, Math.max(sA, sB) - Math.min(eA, eB));
  const startDiffSec = Math.abs(sA - sB);
  const midDiffSec = Math.abs((sA + eA) / 2 - (sB + eB) / 2);
  const minDur = Math.max(0.01, Math.min(eA - sA, eB - sB));
  return { sA, eA, sB, eB, overlapSec, gapSec, startDiffSec, midDiffSec, overlapRatio: overlapSec / minDur };
}

function stripInternalMergeFields(seg) {
  if (!seg || typeof seg !== 'object') return seg;
  const copy = { ...seg };
  delete copy._isExisting;
  delete copy._mergeOrigin;
  return copy;
}

function compareEntriesChronologically(a, b) {
  const sA = getSegmentStartSec(a.seg);
  const sB = getSegmentStartSec(b.seg);
  if (Math.abs(sA - sB) > 1e-4) return sA - sB;
  if (a.origin !== b.origin) return a.origin === 'existing' ? -1 : 1;
  const eA = getSegmentEndSec(a.seg, sA);
  const eB = getSegmentEndSec(b.seg, sB);
  if (Math.abs(eA - eB) > 1e-4) return eA - eB;
  return a.originalIndex - b.originalIndex;
}

function reindexSegmentsChronologically(entries = []) {
  const sorted = [...entries].sort(compareEntriesChronologically);
  return sorted.map((entry, idx) => {
    const clean = stripInternalMergeFields(entry.seg);
    const seqId = idx + 1;
    return {
      ...clean,
      id: seqId,
      segmentId: seqId,
      ...(Object.prototype.hasOwnProperty.call(clean, 'index') ? { index: seqId } : {}),
    };
  });
}

function extractPairTexts(segA, segB) {
  const cnA = getChineseText(segA);
  const cnB = getChineseText(segB);
  const khA = getKhmerText(segA);
  const khB = getKhmerText(segB);
  return {
    cnA,
    cnB,
    khA,
    khB,
    normCnA: normalizeChineseForMatch(cnA),
    normCnB: normalizeChineseForMatch(cnB),
    normKhA: normalizeKhmerForMatch(khA),
    normKhB: normalizeKhmerForMatch(khB),
  };
}

function parseSemanticJson(rawText = '') {
  const cleaned = String(rawText || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!cleaned) return [];
  const parsed = JSON.parse(cleaned);
  return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.results) ? parsed.results : []);
}

function buildSemanticPrompt(pairs) {
  const payload = pairs.map((p) => ({
    pairId: p.pairId,
    a: { startSec: p.startSecA, endSec: p.endSecA, zh: p.cnA, km: p.khA },
    b: { startSec: p.startSecB, endSec: p.endSecB, zh: p.cnB, km: p.khB },
  }));
  return [
    'You are checking adjacent/overlapping Chinese-to-Khmer drama dubbing subtitle pairs for duplicate meaning.',
    'For each pair, return sameMeaning=true ONLY if A and B express essentially the SAME single utterance/meaning (paraphrase, reworded duplicate translation, or OCR/ASR stutter duplicate).',
    'Return sameMeaning=false if A and B are distinct dialogue lines, follow-up clauses adding new information, question and answer, or opposite polarity/negation.',
    'Return strict JSON: {"results":[{"pairId":"...","sameMeaning":true/false,"confidence":0.0-1.0}]}.',
    JSON.stringify(payload),
  ].join('\n');
}

/**
 * Create a lightweight, fail-open Gemini semantic-equivalence checker for borderline
 * adjacent/overlapping subtitle pairs. Uses 1 batched JSON call per episode.
 */
function createGeminiSemanticEquivalenceChecker({
  aiClient = null,
  modelName = 'gemini-3.5-flash-lite',
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  signal = null,
} = {}) {
  if (!aiClient?.models?.generateContent) return null;

  return async function checkSemanticEquivalenceBatch(pairs = []) {
    if (!Array.isArray(pairs) || pairs.length === 0 || signal?.aborted) return [];
    const config = {
      temperature: 0,
      responseMimeType: 'application/json',
      ...(!aiClient.isOpenAI
        ? { responseSchema: SEMANTIC_DEDUP_RESPONSE_SCHEMA, safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE }
        : { timeoutMs }),
      ...(signal ? { abortSignal: signal } : {}),
    };
    let timer = null;
    try {
      const req = Promise.resolve().then(() =>
        aiClient.models.generateContent({
          model: modelName || 'gemini-3.5-flash-lite',
          contents: buildSemanticPrompt(pairs),
          config,
        })
      );
      req.catch(() => {});
      const resp = await Promise.race([
        req,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Semantic dedup timeout')), timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      const text = typeof resp?.text === 'function' ? resp.text() : (resp?.text || '');
      return parseSemanticJson(text);
    } catch (_err) {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

function buildDuplicateClusters(entries, edges, maxClusterSpanSec) {
  const parent = entries.map((_, i) => i);
  const bounds = entries.map((e) => {
    const s = getSegmentStartSec(e.seg);
    return { minStart: s, maxEnd: getSegmentEndSec(e.seg, s) };
  });
  const find = (x) => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  for (const edge of edges) {
    const rA = find(edge.i);
    const rB = find(edge.j);
    if (rA === rB) continue;
    const minStart = Math.min(bounds[rA].minStart, bounds[rB].minStart);
    const maxEnd = Math.max(bounds[rA].maxEnd, bounds[rB].maxEnd);
    if (maxEnd - minStart > maxClusterSpanSec) continue;
    parent[rB] = rA;
    bounds[rA] = { minStart, maxEnd };
  }
  const groups = new Map();
  for (let i = 0; i < entries.length; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(i);
  }
  return Array.from(groups.values());
}

function collectClusterReasons(memberIndices, edgeReasonsByPair) {
  const reasons = new Set();
  for (let a = 0; a < memberIndices.length; a++) {
    for (let b = a + 1; b < memberIndices.length; b++) {
      const key = `${Math.min(memberIndices[a], memberIndices[b])}:${Math.max(memberIndices[a], memberIndices[b])}`;
      if (edgeReasonsByPair.has(key)) reasons.add(edgeReasonsByPair.get(key));
    }
  }
  return Array.from(reasons);
}

const hasUsableAudioRef = (s) => Boolean(s.audioUrl || s.audioPath || s.audioFile) && s.audioGenerated !== false;
const isNamedSpeaker = (s) => {
  const spk = String(s.speakerName || s.speaker || '').trim();
  return Boolean(spk && !isPlaceholderSpeakerName(spk) && !isGenericSpeakerName(spk));
};

function scoreSegmentFlags(seg, origin) {
  const isManual = Boolean(seg.manualTextOverridden || seg.userOverridden || seg.userAdded);
  const isClean = !seg.reviewNeeded && !seg.translationWarning && seg.translationStatus !== 'review_needed';
  const isFused = seg.evidenceSource === 'audio_and_ocr' || seg.evidenceType === 'audio_and_ocr';
  return (
    (origin === 'existing' ? 100000 : 0) +
    (isManual ? 1000 : 0) +
    (hasUsableAudioRef(seg) ? 500 : 0) +
    (isClean ? 200 : 0) +
    (isFused ? 40 : 0) +
    (isNamedSpeaker(seg) ? 25 : 0) +
    (getSegmentEndSec(seg) - getSegmentStartSec(seg) >= 0.6 ? 20 : 0)
  );
}

function scoreSegmentForKeep(entry) {
  const seg = entry.seg || {};
  const cn = getChineseText(seg);
  const kh = getKhmerText(seg);
  const normCn = normalizeChineseForMatch(cn);
  const normKh = normalizeKhmerForMatch(kh);
  const validKh = Boolean(normKh) && (!normCn || validateKhmerTranslationQuality(kh, cn).valid);
  return (
    scoreSegmentFlags(seg, entry.origin) +
    (validKh ? 250 : 0) +
    (normKh ? 150 : 0) +
    (normCn ? 100 : 0) +
    Math.min(120, normKh.length) +
    Math.min(80, normCn.length) * 0.8
  );
}

module.exports = {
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
};
