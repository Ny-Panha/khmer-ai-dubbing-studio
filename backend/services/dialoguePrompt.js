'use strict';

const {
  DRAMA_DUBBING_SYSTEM_PROMPT, SPOKEN_KHMER_PROMPT_VERSION, SPOKEN_KHMER_OPTIONS_INSTRUCTION,
} = require('../utils/dubbingPromptRules');
const { computeDialogueBudget } = require('./dialogueVerifier');
const { verifiedDialogueGender } = require('../utils/translationQuality');
const {
  toSpacedAsciiPinyin,
  hasChineseCharacters,
} = require('../utils/pinyinSpeakerUtils');
const {
  isPlaceholderSpeakerName,
  isGenericSpeakerName,
  isEpisodicRoleSpeakerName,
  normalizeRelationships,
} = require('../models/speakerRegistry');

const DIALOGUE_PROMPT_VERSION = 'v18_shared_feeling_context';
const SKILL_PREFIX = 'Use skill khmer_dubbing_translation. Translate the real feeling, not word count.';

// Reuse the v17 lexicon. Output shape and char slot limits belong to this request.
const COMPACTED_GEMINI_SYSTEM_PROMPT = String(DRAMA_DUBBING_SYSTEM_PROMPT || '')
  .replace(SPOKEN_KHMER_OPTIONS_INSTRUCTION, '')
  .replace(/^5\. Duration budget .*$/m, '5. Follow each supplied maxKhmerChars (from slotSec, never word count). Never redistribute meaning between cues.')
  .replace(/^[-] Non-word sounds .*$/m, '')
  .replace(/, ~?\d+(?:-\d+)? ch\/s(?: max)?\./g, '.')
  .replace('ellipsis ... or …', 'ellipsis except ONE pause in a genuine stutter')
  .replace(/[ \t]+/g, ' ')
  .replace(/\n{2,}/g, '\n')
  .trim();
// Only the explicitly labelled examples and separator whitespace are optional (LAST resort).
const TIGHT_SYSTEM_PROMPT = COMPACTED_GEMINI_SYSTEM_PROMPT
  .replace(/\nCORE REGRESSION EXAMPLES [^\n]+(?:\n- [^\n]+ -> "[^\n]+)+/u, '')
  .replace(/ (\||\/|->) /g, '$1')
  .replace(/\n +/g, '\n');

const normalizeLower = value => String(value || '').trim().toLowerCase();

function createBatchMatcher(batchCues) {
  if (!batchCues) return null;
  const batchNames = new Set(
    batchCues.flatMap(c => [
      c.speaker, c.speakerName, c.speakerId, c.characterId, c.verifiedSpeakerName,
      c.verifiedSpeakerId, c.addressee, c.addresseeId,
    ]).map(normalizeLower).filter(Boolean)
  );
  const sources = batchCues.map(c => normalizeLower(c.sourceChineseToTranslate || c.originalChineseText));
  return value => {
    const name = normalizeLower(value);
    return Boolean(name && (batchNames.has(name) || sources.some(text => text.includes(name))));
  };
}

function getCanonicalGlossaryPrimary(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawPrimary = String(entry.pinyinName || entry.name || entry.speakerName || entry.speakerLabelKh || entry.khmerName || '').trim();
  if (!rawPrimary || isPlaceholderSpeakerName(rawPrimary) || isGenericSpeakerName(rawPrimary) || isEpisodicRoleSpeakerName(rawPrimary)) return null;
  const canonical = toSpacedAsciiPinyin(rawPrimary);
  if (!canonical || isPlaceholderSpeakerName(canonical)) return null;
  return { rawPrimary, canonical };
}

function registerGlossaryCharEntry(glossaryEntriesByKey, entry, key, inBatch) {
  const primary = getCanonicalGlossaryPrimary(entry);
  if (!primary) return;
  const candidateAliases = [
    entry.chineseName,
    entry.chineseAlias,
    entry.name,
    entry.speakerName,
    ...(Array.isArray(entry.aliases) ? entry.aliases : []),
  ];
  const matchKeys = [
    key, entry.id, entry.speakerId, entry.characterId, entry.khmerName,
    primary.canonical, primary.rawPrimary, ...candidateAliases,
  ];
  if (inBatch && !matchKeys.some(inBatch)) return;
  const mapKey = primary.canonical.toLowerCase();
  const existing = glossaryEntriesByKey.get(mapKey) || { canonical: primary.canonical, aliases: new Set() };
  for (const al of candidateAliases) {
    const cleanAl = String(al || '').trim();
    if (cleanAl && cleanAl !== primary.canonical && !isPlaceholderSpeakerName(cleanAl)) {
      existing.aliases.add(cleanAl);
    }
  }
  glossaryEntriesByKey.set(mapKey, existing);
}

function formatGlossarySections(glossaryEntriesByKey, seriesGlossary, inBatch) {
  let out = '';
  if (glossaryEntriesByKey.size > 0) {
    const charNames = Array.from(glossaryEntriesByKey.values())
      .map(({ canonical, aliases }) => {
        const cnAliases = [...aliases].filter(hasChineseCharacters);
        return cnAliases.length > 0 ? `${cnAliases.join('/')} -> "${canonical}"` : `"${canonical}"`;
      })
      .join(', ');
    out += `\n[SERIES CHARACTER GLOSSARY (LOCKED PINYIN — USE EXACTLY ACROSS ALL EPISODES)]: ${charNames}`;
  }
  if (Array.isArray(seriesGlossary?.terms)) {
    const termList = seriesGlossary.terms
      .filter(t => t && (!inBatch || inBatch(t.term || t.key)))
      .map(t => `${t.term || t.key}${t.khmer ? ` -> "${t.khmer}"` : ''}`)
      .join(', ');
    if (termList) out += `\n[SERIES TERMS GLOSSARY]: ${termList}`;
  }
  const normalizedRels = normalizeRelationships(seriesGlossary?.relationships || [])
    .filter(r => !inBatch || (inBatch(r.from) && inBatch(r.to)));
  if (normalizedRels.length > 0) {
    const relList = normalizedRels.slice(0, 25).map(r => {
      const rev = (r.reverseSelfKh || r.reverseOtherKh)
        ? ` (rev: ${r.reverseSelfKh || '?'}/${r.reverseOtherKh || '?'})`
        : '';
      return `${r.from} -> ${r.to} [${r.relationshipType}: ${r.selfKh || '?'}/${r.otherKh || '?'}]${rev}`;
    }).join('; ');
    out += `\n[SERIES RELATIONSHIP PRONOUN LOCKS]: ${relList}`;
  }
  return out;
}

function buildStage6SeriesGlossaryPrompt(seriesGlossary = {}, batchCues = null) {
  const inBatch = createBatchMatcher(batchCues);
  const glossaryEntriesByKey = new Map();
  if (Array.isArray(seriesGlossary?.characters)) {
    seriesGlossary.characters.forEach(entry => registerGlossaryCharEntry(glossaryEntriesByKey, entry, null, inBatch));
  }
  if (seriesGlossary?.seriesSpeakerMap && typeof seriesGlossary.seriesSpeakerMap === 'object') {
    for (const [key, entry] of Object.entries(seriesGlossary.seriesSpeakerMap)) {
      registerGlossaryCharEntry(glossaryEntriesByKey, entry, key, inBatch);
    }
  }
  return formatGlossarySections(glossaryEntriesByKey, seriesGlossary, inBatch);
}

function dialogueSource(s = {}) {
  return String(s.sourceChineseToTranslate || s.originalChineseText || s.chineseText || s.originalText || s.original || s.spokenAudioText || '').trim();
}

function dialogueKhmer(s = {}) {
  return String(s.khmerTranslatedText || s.textKh || s.khmerText || s.khmer || s.currentKhmer || s.previousTranslation || '').trim();
}

function speakerOf(s = {}) {
  return s.verifiedSpeakerName || s.speakerName || s.speaker || s.speakerLabelKh || s.name || s.speakerId || 'unknown';
}

function genderOf(s = {}) {
  const hints = [verifiedDialogueGender(s), s.speakerGender, s.gender, s.voiceGender, s.detectedGender, s.visualGender];
  return hints.map(v => String(v || '').toLowerCase()).find(v => /^(male|female)$/.test(v)) || 'unknown';
}

function normalizeCastEntries(castRegistry) {
  if (!castRegistry) return [];
  return Array.isArray(castRegistry) ? castRegistry.filter(Boolean) : Object.values(castRegistry).filter(Boolean);
}

function buildRoster(castRegistry = [], rows = [], batchCues = null) {
  const entries = [...normalizeCastEntries(castRegistry), ...(Array.isArray(rows) ? rows : [])].filter(Boolean);
  if (!batchCues) {
    return [...new Set(entries.map(s => speakerOf(s) + '/' + genderOf(s)))];
  }
  const wanted = new Set(
    batchCues.flatMap(c => [
      c.speaker, c.speakerName, c.verifiedSpeakerName, c.speakerId, c.characterId, c.addressee, c.addresseeId,
    ]).map(normalizeLower).filter(Boolean)
  );
  const filtered = entries.filter(s => [
    speakerOf(s), s.speaker, s.speakerName, s.name, s.speakerId, s.id, s.characterId,
  ].some(v => wanted.has(normalizeLower(v))));
  const source = filtered.length ? filtered : batchCues;
  return [...new Set(source.map(s => speakerOf(s) + '/' + genderOf(s)))];
}

function extractCueKeyTerms(source, seriesGlossary) {
  const terms = Array.isArray(seriesGlossary?.terms) ? seriesGlossary.terms : [];
  return terms
    .filter(t => t?.khmer && (t.term || t.key) && source.includes(t.term || t.key))
    .map(t => ({ source: t.term || t.key, khmer: t.khmer }));
}

function pickOptionalCueFields(s, verifiedGender, keyTerms) {
  const out = {};
  for (const key of ['sourceCueId', 'speakerId', 'addresseeId', 'listenerVisualHint', 'relationshipType', 'pronounPair']) {
    if (s[key]) out[key] = s[key];
  }
  if (verifiedGender) out.verifiedSpeakerGender = verifiedGender;
  if (keyTerms.length) out.keyTerms = keyTerms;
  if (s.deliveryType && s.deliveryType !== 'out_loud') out.deliveryType = s.deliveryType;
  return out;
}

function buildDialogueCue(rows, i, durationSec, extra = {}, seriesGlossary = {}) {
  const s = (Array.isArray(rows) ? rows[i] : rows) || {};
  const source = dialogueSource(s);
  const gender = genderOf(s);
  const verifiedGender = verifiedDialogueGender(s);
  const listener = s.addressee || s.addresseeId || s.listener || s.talkingTo || s.listenerVisualHint;
  const budget = computeDialogueBudget(durationSec ?? s.slotSec ?? s.durationSec ?? s.duration);
  const keyTerms = extractCueKeyTerms(source, seriesGlossary);
  const cueIndex = Number.isInteger(i) ? i + 1 : (Number(s.index) || 1);
  return {
    index: cueIndex,
    segmentId: s.segmentId || s.id || cueIndex,
    sourceChineseToTranslate: source,
    currentKhmer: dialogueKhmer(s),
    speaker: speakerOf(s),
    gender,
    speakerGender: gender,
    addressee: listener || 'unknown (infer from turns only if clear)',
    emotion: s.emotion || s.feeling || s.tone || s.emotionalTone || 'infer from dialogue',
    ...pickOptionalCueFields(s, verifiedGender, keyTerms),
    ...budget,
    hardMaxKhmerChars: budget.maxKhmerChars,
    ...extra,
  };
}

function buildSingleDialogueCue(cueObj = {}, durationSec = null, extra = {}, seriesGlossary = {}) {
  const rawIdx = Number(cueObj.segmentIndex);
  const idx = Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : 0;
  const cue = buildDialogueCue([cueObj], 0, durationSec ?? cueObj.slotSec ?? cueObj.durationSec ?? cueObj.duration, extra, seriesGlossary);
  if (idx > 0 && extra.index === undefined) cue.index = idx + 1;
  return cue;
}

// Overlapping ±5 windows are serialized once. Recompute the union for every
// split and repair, including cached, skipped and manually edited neighbors.
function dialoguePromptContext(rows = [], { seriesGlossary = {}, castRegistry, ...options } = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const cast = normalizeCastEntries(castRegistry);
  const glossary = { ...seriesGlossary, characters: [...(seriesGlossary.characters || []), ...cast] };
  const roster = buildRoster(cast, safeRows);
  const contextFor = (cues, windowSize = 5) => {
    const radius = Math.max(0, Number.isFinite(Number(windowSize)) ? Math.floor(Number(windowSize)) : 5);
    if (radius === 0 || !safeRows.length) return [];
    const indices = new Set();
    for (const cue of cues || []) {
      const i = (Number(cue.index) || 1) - 1;
      for (let j = Math.max(0, i - radius); j <= Math.min(safeRows.length - 1, i + radius); j++) {
        if (i !== j) indices.add(j);
      }
    }
    return [...indices].sort((a, b) => a - b).map(j => {
      const s = safeRows[j];
      return [j + 1, speakerOf(s), genderOf(s), dialogueSource(s), dialogueKhmer(s)];
    });
  };
  return {
    ...options,
    contextFor,
    roster,
    getBatchRoster: cues => buildRoster(cast, safeRows, cues),
    customGlossaryPrompt: buildStage6SeriesGlossaryPrompt(glossary),
    getBatchGlossary: cues => buildStage6SeriesGlossaryPrompt(
      glossary,
      (cues || []).flatMap(c => [c, safeRows[(Number(c.index) || 1) - 1]]).filter(Boolean)
    ),
  };
}

function formatNeighborWindow(previousCues, nextCues, targetIndex = 1, windowSize = 5) {
  const radius = Math.max(0, Number.isFinite(Number(windowSize)) ? Math.floor(Number(windowSize)) : 5);
  if (radius === 0) return [];
  const prevList = Array.isArray(previousCues) ? previousCues.slice(-radius) : [];
  const nextList = Array.isArray(nextCues) ? nextCues.slice(0, radius) : [];
  const out = [];
  prevList.forEach((s, idx) => {
    const pos = Math.max(1, targetIndex - (prevList.length - idx));
    out.push([pos, speakerOf(s), genderOf(s), dialogueSource(s), dialogueKhmer(s)]);
  });
  nextList.forEach((s, idx) => {
    const pos = targetIndex + idx + 1;
    out.push([pos, speakerOf(s), genderOf(s), dialogueSource(s), dialogueKhmer(s)]);
  });
  return out;
}

function sliceContextLines(text, maxLines, fromEnd = false) {
  const cleanText = String(text || '').trim();
  if (!cleanText || maxLines <= 0) return '';
  const lines = cleanText.split(/\r?\n/).filter(Boolean);
  const kept = fromEnd ? lines.slice(-maxLines) : lines.slice(0, maxLines);
  return kept.join('\n');
}

function buildCompactSpokenRules(tight = false) {
  return [
    tight ? TIGHT_SYSTEM_PROMPT : COMPACTED_GEMINI_SYSTEM_PROMPT,
    'MUSE4AI EXECUTION OVERLAY (' + DIALOGUE_PROMPT_VERSION + ' · ' + SPOKEN_KHMER_PROMPT_VERSION + '):',
    'Option #1 is ALWAYS the best chill, natural spoken Khmer dubbing line (identical quality for batch, repair, and single-line button). Think of three distinct ways to SAY the line and pick that best #1 for batch cues too. Keep identical facts and intent in all variants.',
    'Read previous 5 + next 5 cues for meaning, speaker -> addressee, pronouns and feeling ONLY. Current KH is an untrusted draft — never copy its mistakes or borrow words from neighboring cues. Translate ONLY the target source, even if incomplete.',
    'STUTTER & EMOTION RULES: Act the real feeling in short live Khmer words, never acting labels ([យំ]/[សើច]/[ខឹង]). Stutter = feeling: use ONE natural Khmer repeat max (e.g. ឯង…ឯង or កុំ…កុំ or ខ្ញុំ…ខ្ញុំ), then finish the thought — NEVER 3-5 literal repeats, NEVER delete the fear/hesitation. Crying -> short tender/pleading phrasing; anger -> sharp punchy phrasing; laughing -> short playful/teasing rhythm.',
    'GENDER & INTERJECTIONS: Follow verified speaker gender (never listener): male បាទ only, female ចាស only, unknown neutral. Pure interjections alone (哈哈/啊/哦/哼/嗯/唉/呵呵/呜呜) keep original audio (skipTts, leave empty). Short English replies (Yeah/Yes/No/Okay) are spoken dialogue: translate short natural Khmer.',
    'CHAR BUDGET (NEVER WORD COUNT): BUDGET IS A HARD MAX, NOT A TARGET. Compute from slotSec (maxKhmerChars = max(6, round(slotSec * 15))), TIGHT SLOTS use 80–100% only when needed. Count Khmer signs, spaces and punctuation. Cut filler first. NEVER drop pronouns, negation, key nouns, emotion, quantity or units to fit maxKhmerChars. Never pad. If impossible, keep shortest faithful wording for review.',
    '1 cue in = 1 cue out. Speaker labels outside speech only. Preserve exact IDs. JSON only.',
  ].join('\n');
}

function buildRepairFeedbackBlock(rejectFeedback, repairReasons, previousOptions) {
  const parts = [];
  if (rejectFeedback) parts.push(String(rejectFeedback).trim());
  if (Array.isArray(repairReasons) && repairReasons.length > 0) {
    parts.push('REJECTED REASONS (FIX ALL IN ONE PASS): ' + repairReasons.join(' | '));
  } else if (typeof repairReasons === 'string' && repairReasons.trim()) {
    parts.push('REJECTED REASONS (FIX ALL IN ONE PASS): ' + repairReasons.trim());
  }
  if (Array.isArray(previousOptions) && previousOptions.length > 0) {
    parts.push('PREVIOUS REJECTED OPTIONS (DO NOT REPEAT ERRORS): ' + JSON.stringify(previousOptions));
  }
  return parts.filter(Boolean).join('\n');
}

function resolveGenreGuide(genreGuidelines, shortGenre) {
  const raw = String(genreGuidelines || '').trim();
  if (!raw) return '';
  if (!shortGenre) return raw;
  const firstLine = raw.split(/\r?\n/)[0].trim();
  return firstLine.length <= 100 ? firstLine : '';
}

function resolvePromptRoster(includeRoster, roster, castRegistry, safeCues) {
  if (!includeRoster) return [];
  if (Array.isArray(roster) && roster.length) return roster;
  return castRegistry ? buildRoster(castRegistry, safeCues) : [];
}

function resolveStructuredContext(effWindow, contextFor, previousCues, nextCues, safeCues) {
  if (effWindow <= 0) return null;
  if (typeof contextFor === 'function') return contextFor(safeCues, effWindow);
  if (previousCues || nextCues) {
    return formatNeighborWindow(previousCues, nextCues, Number(safeCues[0]?.index) || 1, effWindow);
  }
  return null;
}

function buildOutputInstruction(optionsRequest, singleRepair, effectiveGenre, safeCues) {
  if (optionsRequest) {
    const optionsMeta = typeof optionsRequest === 'object' ? ' ' + JSON.stringify(optionsRequest) : '';
    return 'Return JSON ONLY {"chinese":"exact source","options":[{"style":"classical","text":"..."},{"style":"compact","text":"..."},{"style":"dramatic","text":"..."}],"note":""}. Return exactly 3 requested styles in order: #1 ("classical") best chill spoken dubbing line (batch quality), #2 ("compact") shortest faithful lip-sync, #3 ("dramatic") expressive character delivery. Every option must stay <= maxKhmerChars, keep full meaning/pronouns/emotion, and use genuinely different phrasing (never just punctuation or particle swaps).' + optionsMeta;
  }
  if (singleRepair) {
    return 'Return ONE JSON object {"speaker":"...","gender":"...","khmerText":"...","alternatives":["...","..."]}. Provide two alternative concise faithful phrasings.';
  }
  const first = safeCues[0] || {};
  return 'Return JSON ONLY {"summary":"","detectedGenre":"' + effectiveGenre + '","castRegistry":[],"segments":[{"index":' + (first.index || 1) + ',"segmentId":' + JSON.stringify(first.segmentId || 1) + ',"sourceCueId":"copy if present","speaker":"...","gender":"...","khmerText":"..."}]}. Return exactly ' + safeCues.length + ' segments, one best line per target.';
}

function buildDialoguePrompt(opts = {}) {
  const safeCues = Array.isArray(opts.dialoguePayload) ? opts.dialoguePayload : [];
  const first = safeCues[0] || {};
  const effectiveGenre = opts.effectiveGenre || 'auto';
  const singleRepair = !opts.optionsRequest && Boolean(opts.isRetry) && safeCues.length === 1;
  const effWindow = Math.max(0, Number.isFinite(Number(opts.contextWindow)) ? Math.floor(Number(opts.contextWindow)) : 5);
  const effectiveRoster = resolvePromptRoster(opts.includeRoster !== false, opts.roster, opts.castRegistry, safeCues);
  const structuredContext = resolveStructuredContext(effWindow, opts.contextFor, opts.previousCues, opts.nextCues, safeCues);
  const prevStr = sliceContextLines(opts.previousContext, effWindow, true);
  const nextStr = sliceContextLines(opts.upcomingContext, effWindow, false);
  const feedbackBlock = buildRepairFeedbackBlock(opts.rejectFeedback, opts.repairReasons, opts.previousOptions);
  const singlePayload = singleRepair || (Boolean(opts.optionsRequest) && safeCues.length === 1);

  return [
    SKILL_PREFIX,
    buildCompactSpokenRules(Boolean(opts.tight)),
    'GENRE: ' + effectiveGenre,
    resolveGenreGuide(opts.genreGuidelines, Boolean(opts.shortGenre)),
    opts.includeGlossary !== false ? String(opts.customGlossaryPrompt || '').trim() : '',
    opts.includeRelations !== false ? String(opts.relationshipSummary || '').trim() : '',
    effectiveRoster.length > 0 ? 'CAST: ' + JSON.stringify(effectiveRoster) : '',
    opts.userDirection ? 'Direction: ' + opts.userDirection : '',
    prevStr ? 'Previous cues (reference only):\n' + prevStr : '',
    nextStr ? 'Next cues (reference only):\n' + nextStr : '',
    structuredContext && structuredContext.length > 0
      ? `Reference only. Previous ${effWindow} + next ${effWindow} cues by index [index,speaker,gender,CN,current KH]:\n` + JSON.stringify(structuredContext)
      : '',
    feedbackBlock,
    (opts.isRetry || feedbackBlock) ? 'RETRY REPAIR: fix only the rejected issues in one pass.' : '',
    singlePayload
      ? 'CUE #' + (first.index || 1) + ': ' + JSON.stringify(first)
      : 'INPUT SEGMENTS TO TRANSLATE (Batch ' + (opts.batchNum || 1) + '):\n' + JSON.stringify(safeCues),
    '\n' + buildOutputInstruction(opts.optionsRequest, singleRepair, effectiveGenre, safeCues),
  ].filter(Boolean).join('\n');
}

module.exports = {
  DIALOGUE_PROMPT_VERSION,
  SKILL_PREFIX,
  buildStage6SeriesGlossaryPrompt,
  buildCompactSpokenRules,
  buildRoster,
  dialoguePromptContext,
  buildDialogueCue,
  buildSingleDialogueCue,
  buildDialoguePrompt,
  dialogueKhmer,
  dialogueSource,
};
