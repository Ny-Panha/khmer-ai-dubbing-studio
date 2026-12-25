'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  DIALOGUE_PROMPT_VERSION: MUSE4AI_PROMPT_VERSION,
  SKILL_PREFIX,
  buildCompactSpokenRules,
  buildDialoguePrompt,
  buildRoster,
} = require('./dialoguePrompt');
const { computeDialogueBudget } = require('./dialogueVerifier');

const DEFAULT_MUSE4AI_BASE_URL = 'http://127.0.0.1:47821';
const DEFAULT_MUSE4AI_EMPLOYEE = 'translator';
const DEFAULT_MUSE4AI_TIMEOUT_MS = 60000;
const DEFAULT_MUSE4AI_HEALTH_TIMEOUT_MS = 2000;
const MUSE4AI_MAX_PROMPT_CHARS = 30000;
const MUSE4AI_QUOTA_NOTE = 'Muse4AI counts against your Muse account quota.';
const liveDotenvPaths = [];
const dotenvMtimeByPath = new Map();
let museKeyCursor = 0;

function redactMuse4AISecret(text = '') {
  return String(text || '')
    .replace(/msk_[A-Za-z0-9_-]+/g, 'msk_[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
}

function isValidMuse4AIKey(rawKey = '') {
  const clean = String(rawKey || '').trim().replace(/^["']|["']$/g, '');
  if (!clean) return false;
  if (/^(?:your[_-]?muse4ai|placeholder|replace[_-]?me|put[_-]?your|undefined|null)/i.test(clean)) {
    return false;
  }
  return clean.length >= 12 && !/\s/.test(clean);
}

function normalizeMuse4AIBaseUrl(rawUrl = '') {
  const candidate = String(rawUrl || process.env.MUSE4AI_BASE_URL || DEFAULT_MUSE4AI_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  return candidate || DEFAULT_MUSE4AI_BASE_URL;
}

function normalizeMuse4AIEmployee(rawEmployee = '') {
  const clean = String(rawEmployee || process.env.MUSE4AI_EMPLOYEE || DEFAULT_MUSE4AI_EMPLOYEE)
    .trim()
    .replace(/^@+/, '');
  return clean || DEFAULT_MUSE4AI_EMPLOYEE;
}

function parseEnvValue(line = '', keyName = '') {
  const re = new RegExp(`^\\s*${keyName}\\s*=\\s*(.*)\\s*$`);
  const match = String(line || '').match(re);
  if (!match) return null;
  let val = match[1].trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function registerMuse4AIDotenvFiles(paths = []) {
  for (const p of paths) {
    if (!p) continue;
    const resolved = path.resolve(p);
    if (!liveDotenvPaths.includes(resolved)) {
      liveDotenvPaths.push(resolved);
    }
  }
  syncMuse4AIEnvIfChanged();
}

function syncMuse4AIEnvIfChanged() {
  const trackedStaticKeys = new Set([
    'MUSE4AI_API_KEY',
    'MUSE4AI_API_KEYS',
    'MUSE4AI_BASE_URL',
    'MUSE4AI_EMPLOYEE',
    'MUSE4AI_TIMEOUT_MS',
    'MUSE4AI_DISABLE_GEMINI_FALLBACK',
    'MUSE4AI_ENABLE_GEMINI_FALLBACK',
    'TRANSLATION_PROVIDER',
  ]);
  for (const envPath of liveDotenvPaths) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const stat = fs.statSync(envPath);
      const prevMtime = dotenvMtimeByPath.get(envPath);
      if (prevMtime === stat.mtimeMs) continue;
      dotenvMtimeByPath.set(envPath, stat.mtimeMs);
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (/^\s*#/.test(line)) continue;
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (!m) continue;
        const keyName = m[1];
        if (!trackedStaticKeys.has(keyName) && !/^MUSE4AI_API_KEY\d+$/.test(keyName)) continue;
        const parsed = parseEnvValue(line, keyName);
        if (parsed !== null && parsed !== '' && (!process.env[keyName] || keyName.startsWith('MUSE4AI_') || keyName === 'TRANSLATION_PROVIDER')) {
          process.env[keyName] = parsed;
        }
      }
    } catch (_) {}
  }
}

function isMuse4AIGeminiFallbackEnabled() {
  if (liveDotenvPaths.length > 0) {
    syncMuse4AIEnvIfChanged();
  }
  const disableFlag = String(process.env.MUSE4AI_DISABLE_GEMINI_FALLBACK || '').trim().toLowerCase();
  if (disableFlag === 'true' || disableFlag === '1' || disableFlag === 'yes') return false;
  const enableFlag = String(process.env.MUSE4AI_ENABLE_GEMINI_FALLBACK || '').trim().toLowerCase();
  return enableFlag === 'true';
}

function pushUniqueValidKeys(target, rawValue) {
  if (!rawValue) return;
  const parts = String(rawValue).split(/[\r\n,;]+/);
  for (const part of parts) {
    const clean = part.trim().replace(/^["']|["']$/g, '');
    if (isValidMuse4AIKey(clean) && !target.includes(clean)) {
      target.push(clean);
    }
  }
}

function extractAllMuse4AIKeys(keyInput = null) {
  if (liveDotenvPaths.length > 0) {
    syncMuse4AIEnvIfChanged();
  }
  const keys = [];
  pushUniqueValidKeys(keys, keyInput);
  pushUniqueValidKeys(keys, process.env.MUSE4AI_API_KEY);
  pushUniqueValidKeys(keys, process.env.MUSE4AI_API_KEYS);
  const numberedEnvKeys = Object.keys(process.env)
    .filter((k) => /^MUSE4AI_API_KEY\d+$/.test(k))
    .sort((a, b) => Number(a.replace(/\D+/g, '')) - Number(b.replace(/\D+/g, '')));
  for (const k of numberedEnvKeys) {
    pushUniqueValidKeys(keys, process.env[k]);
  }
  return keys;
}

function isMuse4AIConfigured(keyInput = null) {
  return extractAllMuse4AIKeys(keyInput).length > 0;
}

function createMuse4AIError(code, message, { status = null, retryable = false, cause = null } = {}) {
  const err = new Error(redactMuse4AISecret(message));
  err.code = code;
  if (status != null) {
    err.status = status;
    err.statusCode = status;
  }
  err.retryable = Boolean(retryable);
  if (code === 'MUSE4AI_PROMPT_TOO_LARGE' || code === 'MUSE4AI_WAITING_ACCOUNT') err.nonRetryable = true;
  err.isMuse4AIError = true;
  if (cause) err.cause = cause;
  return err;
}

function checkMuse4AIPromptRejection(status, detail, chars) {
  const sizeError = /prompt.{0,100}(?:too[_ ](?:large|long)|length|exceed|max[_ ]?limit|at most|shorter than|maximum of)/i;
  if (status === 413 || sizeError.test(JSON.stringify(detail))) {
    throw createMuse4AIError('MUSE4AI_PROMPT_TOO_LARGE',
      `Muse4AI rejected ${chars} prompt chars (${status ? 'HTTP ' + status : 'task failed'}). No fallback or retry.`,
      { status: status || 400 });
  }
}

function createAbortError(message = 'Muse4AI request aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function getMuse4AIConfigSummary(options = {}) {
  const keys = extractAllMuse4AIKeys(options.apiKey);
  return {
    configured: keys.length > 0,
    keysCount: keys.length,
    geminiFallbackEnabled: isMuse4AIGeminiFallbackEnabled(),
    baseUrl: normalizeMuse4AIBaseUrl(options.baseUrl),
    employee: normalizeMuse4AIEmployee(options.employee),
    timeoutMs: Number(options.timeoutMs || process.env.MUSE4AI_TIMEOUT_MS) || DEFAULT_MUSE4AI_TIMEOUT_MS,
    quotaNote: MUSE4AI_QUOTA_NOTE,
  };
}

async function fetchWithTimeout(fetchFn, url, fetchOpts = {}, timeoutMs = 5000, externalSignal = null) {
  if (externalSignal?.aborted) {
    throw createAbortError();
  }
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (externalSignal && typeof externalSignal.addEventListener === 'function') {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(50, Number(timeoutMs) || 5000));
  if (typeof timer.unref === 'function') timer.unref();
  try {
    return await fetchFn(url, { ...fetchOpts, signal: controller.signal });
  } catch (err) {
    if (externalSignal?.aborted) throw createAbortError();
    if (timedOut || err?.name === 'AbortError') {
      throw createMuse4AIError('MUSE4AI_TIMEOUT', `Muse4AI request timed out after ${Math.round(timeoutMs / 1000)}s`, {
        status: 504,
        retryable: true,
        cause: err,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function checkMuse4AIHealth({
  baseUrl = null,
  timeoutMs = DEFAULT_MUSE4AI_HEALTH_TIMEOUT_MS,
  fetchImpl = null,
  signal = null,
} = {}) {
  const fetchFn = fetchImpl || globalThis.fetch;
  const resolvedBase = normalizeMuse4AIBaseUrl(baseUrl);
  if (typeof fetchFn !== 'function') {
    return { reachable: false, ok: false, baseUrl: resolvedBase, error: 'Fetch unavailable in Node runtime' };
  }
  try {
    const resp = await fetchWithTimeout(
      fetchFn,
      `${resolvedBase}/v1/health`,
      { method: 'GET' },
      timeoutMs,
      signal
    );
    if (!resp.ok) {
      return {
        reachable: true,
        ok: false,
        baseUrl: resolvedBase,
        status: resp.status,
        error: `Muse4AI health returned HTTP ${resp.status}`,
      };
    }
    const data = await resp.json().catch(() => null);
    const ok = Boolean(data && data.ok === true && data.service === 'muse4ai');
    return {
      reachable: true,
      ok,
      baseUrl: resolvedBase,
      instance: data?.instance || null,
      service: data?.service || null,
      ...(ok ? {} : { error: 'Unexpected Muse4AI health payload' }),
    };
  } catch (err) {
    if (err?.name === 'AbortError' && signal?.aborted) throw err;
    return {
      reachable: false,
      ok: false,
      baseUrl: resolvedBase,
      error: redactMuse4AISecret(err?.message || 'Muse4AI app unreachable'),
    };
  }
}

async function cancelMuse4AITaskQuietly({ fetchFn, baseUrl, apiKey, taskCode }) {
  if (!taskCode || !fetchFn || !apiKey) return;
  try {
    await fetchWithTimeout(
      fetchFn,
      `${baseUrl}/v1/tasks/${encodeURIComponent(taskCode)}/cancel`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      3000
    );
  } catch (_) {}
}

const NEGATION = {
  name: 'negation',
  cn: /(?:不|没|沒|别|勿|未|非)/,
  kh: /(?:មិន|អត់|កុំ|គ្មាន|ទេ|ឥត|ឈប់|កើត|ពុំ)/,
};
const GENERAL_MEANING_CLASSES = [
  {
    name: 'pronoun (first-person)',
    cn: /(?:我们|我家|咱们|我)/,
    kh: /(?:ខ្ញុំ|យើង|អញ|បង|អូន|ទូលបង្គំ|ខ្ញុំម្ចាស់|នាងខ្ញុំ|អាត្មា)/,
  },
  {
    name: 'pronoun (second-person)',
    cn: /(?:你们|你家|您|你)/,
    kh: /(?:ឯង|អ្នក|នាង|លោក|បង|អូន|ពួកឯង|ពួកអ្នក|ព្រះអង្គ|ទ្រង់|ប្អូន)/,
  },
  NEGATION,
  {
    name: 'time',
    cn: /(?:今天|昨天|明天|现在|刚才|一会儿|今晚|以前|以后|每天|立刻|马上)/,
    kh: /(?:ថ្ងៃនេះ|ថ្ងៃហ្នឹង|ម្សិលមិញ|ស្អែក|ឥឡូវ|អម្បាញ់មិញ|បន្តិចទៀត|យប់នេះ|មុន|ក្រោយ|រាល់ថ្ងៃ|ភ្លាម)/,
  },
];

/**
 * General (drama-agnostic) meaning-loss detector using ONLY linguistic classes
 * (pronoun, negation, time) and source-content length ratio — zero noun word lists.
 * Flags when KH is < 70% of slot budget AND drops a general class OR is far shorter than source content.
 */
function detectMuse4AIMeaningLoss(sourceChinese = '', khmerText = '', { maxKhmerChars = 0, durationSec = 0 } = {}) {
  const cn = String(sourceChinese || '').trim();
  const kh = String(khmerText || '').trim();
  const budget = Number(maxKhmerChars) > 0
    ? Number(maxKhmerChars)
    : (computeDialogueBudget(durationSec).maxKhmerChars || 0);

  if (!cn || !kh || budget < 6) {
    return { meaningLoss: false, ratio: 1, droppedClasses: [], reason: '' };
  }
  const ratio = kh.length / budget;
  const isTightSlot = budget <= 14 || (Number(durationSec) > 0 && Number(durationSec) < 1.0);

  // A sub-second slot can be full even when a "not yet" clause was inverted.
  // Check the source directly, as the first translation can already be wrong.
  if (durationSec > 0 && durationSec < 1 && /[没沒]|未(?!来|來|婚|知|必)/u.test(cn) && !NEGATION.kh.test(kh)) {
    return {
      meaningLoss: true, ratio: Number(ratio.toFixed(2)), droppedClasses: ['negation'],
      reason: 'Restore the explicit negative verb from the source. Keep numbers and units. If needed exceed the slot and flag for review instead of reversing the meaning.',
    };
  }

  // Even when ratio >= 70%, a tight slot must NEVER drop an explicit leading subject pronoun.
  const leadingSubjectMissing = [];
  if (isTightSlot) {
    for (const cls of GENERAL_MEANING_CLASSES) {
      if (!cls.name.startsWith('pronoun')) continue;
      const leadingRe = cls.name.includes('first-person')
        ? /^(?:我们|我家|咱们|我)/
        : /^(?:你们|你家|您|你)/;
      if (leadingRe.test(cn) && !cls.kh.test(kh)) {
        leadingSubjectMissing.push(cls.name);
      }
    }
  }
  if (leadingSubjectMissing.length > 0) {
    return {
      meaningLoss: true,
      ratio: Number(ratio.toFixed(2)),
      droppedClasses: leadingSubjectMissing,
      reason: `Tight slot dropped subject ${leadingSubjectMissing.join(', ')} (${kh.length}/${budget} chars). Keep subject pronoun + core verb/key noun; drop optional filler/time modifiers FIRST to fit <= hardMaxKhmerChars.`,
    };
  }

  if (ratio >= 0.70) {
    return { meaningLoss: false, ratio: Number(ratio.toFixed(2)), droppedClasses: [], reason: '' };
  }

  const droppedClasses = [];
  for (const cls of GENERAL_MEANING_CLASSES) {
    if (cls.cn.test(cn) && !cls.kh.test(kh)) {
      droppedClasses.push(cls.name);
    }
  }

  const hanziCount = (cn.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
  const contentTooShort = hanziCount >= 6 && kh.length < Math.round(hanziCount * 1.45);
  if (contentTooShort && droppedClasses.length === 0) {
    droppedClasses.push('content_too_short');
  }

  if (droppedClasses.length === 0) {
    return { meaningLoss: false, ratio: Number(ratio.toFixed(2)), droppedClasses: [], reason: '' };
  }

  return {
    meaningLoss: true,
    ratio: Number(ratio.toFixed(2)),
    droppedClasses,
    reason: `KH (${kh.length}/${budget} chars = ${Math.round(ratio * 100)}% < 70% budget) lost general class(es): ${droppedClasses.join(', ')}. Restore full exact meaning in chill spoken Khmer using 80–100% of maxKhmerChars (shorten filler only, keep within hardMaxKhmerChars).`,
  };
}

const KHMER_NUMBER_WORDS = ['សូន្យ', 'មួយ', 'ពីរ', 'បី', 'បួន', 'ប្រាំ', 'ប្រាំមួយ', 'ប្រាំពីរ', 'ប្រាំបី', 'ប្រាំបួន', 'ដប់'];
const QUANTITY_PATTERN = new RegExp(
  '(\\d+|' + [...KHMER_NUMBER_WORDS].reverse().join('|') + ')\\s*(ថ្ងៃ|ខែ|ឆ្នាំ|ម៉ោង|នាទី|វិនាទី|ដង|នាក់|រៀល|ដុល្លារ)?', 'gu'
);

function explicitQuantities(text) {
  const normalized = String(text || '').replace(/[០-៩]/gu, d => String(d.charCodeAt(0) - 0x17e0));
  const result = [];
  for (const [, number, unit] of normalized.matchAll(QUANTITY_PATTERN)) {
    const value = KHMER_NUMBER_WORDS.indexOf(number);
    // A number word inside another word (e.g. ទោះបីជា) is not a quantity.
    if (value >= 0 && !unit) continue;
    result.push(String(value >= 0 ? value : number) + (unit || ''));
  }
  return result;
}

// A full slot alone cannot establish that a shorter alternative kept the meaning.
function preservesMuse4AIShortening(source, previous, candidate) {
  if (NEGATION.cn.test(source) && NEGATION.kh.test(previous) && !NEGATION.kh.test(candidate)) return false;
  const kept = explicitQuantities(candidate);
  return explicitQuantities(previous).every(q => {
    const index = kept.indexOf(q);
    if (index === -1) return false;
    kept.splice(index, 1);
    return true;
  });
}

function assertMuse4AIPromptFits(prompt, label = 'request', saved = 0, systemSaved = 0) {
  if (prompt.length <= MUSE4AI_MAX_PROMPT_CHARS) return;
  throw createMuse4AIError(
    'MUSE4AI_PROMPT_TOO_LARGE',
    `Muse4AI ${label}: ${prompt.length} chars exceeds ${MUSE4AI_MAX_PROMPT_CHARS} after saving ${saved} (system: ${systemSaved}). Protected input cannot fit. No send, fallback or retry.`,
    { status: 400 }
  );
}

// For callers with only a preformatted cast sheet. Stage 6 matches structured IDs and aliases.
function filterCastSheet(glossary, cues) {
  const names = cues.flatMap(c => [c.speaker, c.speakerName, c.verifiedSpeakerName, c.addressee])
    .filter(Boolean).map(name => String(name).toLowerCase());
  const sources = cues.map(c => String(c.sourceChineseToTranslate || '').toLowerCase());
  const roster = String(glossary || '').match(/\[SERIES CHARACTER GLOSSARY[^\]]*\]:\s*([^\n]+)/i);
  if (!roster) return '';
  const keep = roster[1].split(', ').filter(entry => entry.split(/\s*->\s*|\//).some(value => {
    const name = value.replace(/^"|"$/g, '').trim().toLowerCase();
    return name && (names.includes(name) || sources.some(text => text.includes(name)));
  }));
  return keep.length ? `[SERIES CHARACTER GLOSSARY (LOCKED PINYIN)]: ${keep.join(', ')}` : '';
}

function filterRelationshipSummary(summary, cues) {
  return String(summary || '').split('\n').filter(line => {
    const range = line.match(/cues #(\d+)-#(\d+)/);
    return range && line.length <= 300 &&
      cues.some(c => Number(c.index) >= Number(range[1]) && Number(c.index) <= Number(range[2]));
  }).slice(0, 2).join('\n');
}

function filterRosterList(roster, cues) {
  if (!Array.isArray(roster) || roster.length === 0) return [];
  const names = new Set(
    cues.flatMap(c => [c.speaker, c.speakerName, c.verifiedSpeakerName, c.addressee])
      .filter(Boolean).map(n => String(n).trim().toLowerCase())
  );
  const kept = roster.filter(entry => {
    const label = String(entry || '').split('/')[0].trim().toLowerCase();
    return label && names.has(label);
  });
  return kept.length ? kept : roster.slice(0, Math.min(8, roster.length));
}

function applyBatchScopedFiltering(parts, options, cues, render) {
  let prompt = render();
  if (prompt.length > MUSE4AI_MAX_PROMPT_CHARS && parts.relationshipSummary) {
    parts.relationshipSummary = filterRelationshipSummary(parts.relationshipSummary, cues);
    prompt = render();
  }
  if (prompt.length > MUSE4AI_MAX_PROMPT_CHARS && parts.customGlossaryPrompt) {
    parts.customGlossaryPrompt = typeof options.getBatchGlossary === 'function'
      ? options.getBatchGlossary(cues)
      : filterCastSheet(parts.customGlossaryPrompt, cues);
    prompt = render();
  }
  if (prompt.length > MUSE4AI_MAX_PROMPT_CHARS && (parts.roster?.length || parts.castRegistry || typeof options.getBatchRoster === 'function')) {
    parts.roster = typeof options.getBatchRoster === 'function'
      ? options.getBatchRoster(cues)
      : (parts.roster?.length ? filterRosterList(parts.roster, cues) : buildRoster(parts.castRegistry, cues, cues));
    prompt = render();
  }
  return prompt;
}

function applySingleCueDegradation(parts, prompt, render) {
  let current = prompt;
  let systemSavedChars = 0;
  const over = () => current.length > MUSE4AI_MAX_PROMPT_CHARS;
  // (1) Drop optional relations -> glossary -> non-essential roster
  for (const [hasValue, flag] of [
    [parts.relationshipSummary, 'includeRelations'],
    [parts.customGlossaryPrompt, 'includeGlossary'],
    [parts.roster?.length || parts.castRegistry, 'includeRoster'],
  ]) {
    if (over() && hasValue) {
      parts[flag] = false;
      current = render();
    }
  }
  // (2) Shrink nearby context window: ±5 -> ±3 -> ±2 -> ±1 -> 0
  for (const w of [3, 2, 1, 0]) {
    if (!over()) break;
    if (w < parts.contextWindow) {
      parts.contextWindow = w;
      current = render();
    }
  }
  // (3) Shorten then drop genre guidance (GENRE header stays intact)
  if (over() && parts.genreGuidelines) {
    parts.shortGenre = true;
    current = render();
  }
  if (over() && parts.genreGuidelines) {
    parts.genreGuidelines = '';
    current = render();
  }
  // (4) LAST RESORT: trim labelled examples & separator whitespace only (never drop rules)
  if (over()) {
    parts.tight = true;
    systemSavedChars = buildCompactSpokenRules(false).length - buildCompactSpokenRules(true).length;
    current = render();
  }
  return { prompt: current, systemSavedChars };
}

// Measure the actual serialized request after each change. Never slice JSON, user
// instructions, names, or rules. Replan each split child from the full original inputs.
// Priority:
//   Multi-cue (allowDegrade=false): filter glossary/relations/roster to batch while preserving
//     full ±5 context and full rules; if still >30000, fail so planMuse4AIPrompts splits batch!
//   Single-cue (allowDegrade=true): (1) glossary/relations/roster -> (2) context ±5->3->2->1->0
//     -> (3) genre guidance -> (4) LAST RESORT tight:true (examples/whitespace only) -> (5) hard cap error.
function fitMuse4AIPrompt(options = {}, label = 'request', { allowDegrade = true } = {}) {
  const cues = Array.isArray(options.dialoguePayload) ? options.dialoguePayload : [];
  const parts = {
    contextWindow: 5,
    includeGlossary: true,
    includeRelations: true,
    includeRoster: true,
    shortGenre: false,
    tight: false,
    ...options,
    dialoguePayload: cues,
  };
  const render = () => buildDialoguePrompt(parts);
  const originalChars = render().length;
  let prompt = applyBatchScopedFiltering(parts, options, cues, render);
  let systemSavedChars = 0;

  if (prompt.length > MUSE4AI_MAX_PROMPT_CHARS && allowDegrade) {
    const degraded = applySingleCueDegradation(parts, prompt, render);
    prompt = degraded.prompt;
    systemSavedChars = degraded.systemSavedChars;
  }

  const savedChars = originalChars - prompt.length;
  assertMuse4AIPromptFits(prompt, `${label} (cue #${cues[0]?.index ?? 1})`, savedChars, systemSavedChars);
  return {
    prompt,
    promptChars: prompt.length,
    label,
    cues,
    originalChars,
    savedChars,
    systemSavedChars,
    contextWindow: parts.contextWindow,
    tight: Boolean(parts.tight),
  };
}

function buildMuse4AITranslationPrompt(options = {}) {
  return fitMuse4AIPrompt({ dialoguePayload: [], ...options }, 'translation', { allowDegrade: true }).prompt;
}

function buildMuse4AISingleLinePrompt(options = {}) {
  return fitMuse4AIPrompt({ ...options, isRetry: true, dialoguePayload: [options.payloadItem || {}] }, 'repair', { allowDegrade: true }).prompt;
}

// Finish sizing every slice before starting parallel requests, including single-cue repairs.
// Multi-cue batches split BEFORE degrading ±5 context or rules so each split keeps full ±5 + full rules.
function planMuse4AIPrompts(options = {}, label = 'batch') {
  const cues = Array.isArray(options.dialoguePayload) ? options.dialoguePayload : [];
  try {
    return [fitMuse4AIPrompt(options, label, { allowDegrade: cues.length <= 1 })];
  } catch (err) {
    if (err.code !== 'MUSE4AI_PROMPT_TOO_LARGE' || cues.length <= 1) throw err;
    const mid = Math.ceil(cues.length / 2);
    return [
      ...planMuse4AIPrompts({ ...options, dialoguePayload: cues.slice(0, mid) }, label + 'a'),
      ...planMuse4AIPrompts({ ...options, dialoguePayload: cues.slice(mid) }, label + 'b'),
    ];
  }
}

/**
 * Strict 1-cue-in = 1-cue-out fallback parser when Muse4AI answers with plain numbered lines
 * instead of JSON. Rejects unless count matches EXACTLY and every line contains Khmer letters.
 */
function parseMuse4AILineResponse(rawText = '', expectedItems = []) {
  const clean = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/^```(?:text|txt)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!clean || !Array.isArray(expectedItems) || expectedItems.length === 0) return null;

  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(?:here(?:'s| is)|output|result|translation)[:：]/i.test(l));

  if (lines.length !== expectedItems.length) return null;

  const segments = [];
  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i]
      .replace(/^(?:\[?#?\d+\]?[.)\-:：\s]+)+/, '')
      .replace(/^["'«]|["'»]$/g, '')
      .trim();
    if (!stripped || !/[\u1780-\u17B3]/.test(stripped)) {
      return null;
    }
    const item = expectedItems[i];
    segments.push({
      index: item.index ?? (i + 1),
      segmentId: item.segmentId ?? (i + 1),
      ...(item.sourceCueId ? { sourceCueId: item.sourceCueId } : {}),
      khmerText: stripped,
    });
  }
  return { segments };
}

async function runMuse4AITask({
  prompt,
  employee = null,
  title = '',
  requestId = null,
  apiKey = null,
  baseUrl = null,
  timeoutMs = null,
  healthTimeoutMs = DEFAULT_MUSE4AI_HEALTH_TIMEOUT_MS,
  skipHealthCheck = false,
  fetchImpl = null,
  signal = null,
} = {}) {
  const keys = extractAllMuse4AIKeys(apiKey);
  if (keys.length === 0) {
    throw createMuse4AIError(
      'MUSE4AI_MISSING_KEY',
      'MUSE4AI_API_KEY not configured in backend/.env (create key with scope "generate" in Muse4AI Settings -> API & agents)'
    );
  }
  const resolvedBase = normalizeMuse4AIBaseUrl(baseUrl);
  const resolvedEmployee = normalizeMuse4AIEmployee(employee);
  const resolvedTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : (Number(process.env.MUSE4AI_TIMEOUT_MS) || DEFAULT_MUSE4AI_TIMEOUT_MS);
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw createMuse4AIError('MUSE4AI_UNAVAILABLE', 'Global fetch is unavailable in this Node runtime');
  }

  let promptText = String(prompt || '').trim();
  if (!promptText) {
    throw createMuse4AIError('MUSE4AI_INVALID_PROMPT', 'Muse4AI prompt is empty');
  }
  if (!promptText.startsWith(SKILL_PREFIX)) promptText = SKILL_PREFIX + '\n' + promptText;
  assertMuse4AIPromptFits(promptText);
  console.log(`[Dialogue] provider=muse4ai employee=@${resolvedEmployee} promptChars=${promptText.length}`);

  const startedAt = Date.now();
  const deadlineAt = startedAt + resolvedTimeoutMs;

  if (!skipHealthCheck) {
    const health = await checkMuse4AIHealth({
      baseUrl: resolvedBase,
      timeoutMs: Math.min(healthTimeoutMs, Math.max(200, resolvedTimeoutMs)),
      fetchImpl: fetchFn,
      signal,
    });
    if (!health.ok) {
      throw createMuse4AIError(
        'MUSE4AI_UNAVAILABLE',
        `Muse4AI app unreachable at ${resolvedBase}: ${health.error || 'not ready'}`,
        { status: 503, retryable: true }
      );
    }
  }

  const idempotencyKey = requestId || `dd_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const createBody = {
    employee: resolvedEmployee,
    prompt: promptText,
    ...(title ? { title: String(title).slice(0, 120) } : {}),
    request_id: idempotencyKey,
  };

  let createResp = null;
  let resolvedKey = keys[0];
  let rawCreateText = '';
  let createJson = null;
  let lastCreateErr = null;
  const startKeyIdx = museKeyCursor % keys.length;

  for (let attempt = 0; attempt < keys.length; attempt++) {
    const keyIdx = (startKeyIdx + attempt) % keys.length;
    resolvedKey = keys[keyIdx];
    try {
      createResp = await fetchWithTimeout(
        fetchFn,
        `${resolvedBase}/v1/tasks`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${resolvedKey}`,
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify(createBody),
        },
        Math.min(10000, Math.max(500, deadlineAt - Date.now())),
        signal
      );
    } catch (err) {
      if (err?.name === 'AbortError' && signal?.aborted) throw err;
      if (err?.isMuse4AIError) throw err;
      throw createMuse4AIError(
        'MUSE4AI_UNAVAILABLE',
        `Failed to connect to Muse4AI at ${resolvedBase}: ${err?.message || err}`,
        { status: 503, retryable: true, cause: err }
      );
    }

    rawCreateText = await createResp.text().catch(() => '');
    createJson = null;
    try {
      createJson = rawCreateText ? JSON.parse(rawCreateText) : null;
    } catch (_) {}

    if (createResp.ok) {
      museKeyCursor = (keyIdx + 1) % keys.length;
      break;
    }

    const canRotate = (createResp.status === 401 || createResp.status === 403 || createResp.status === 429) && attempt + 1 < keys.length;
    if (canRotate) {
      museKeyCursor = (keyIdx + 1) % keys.length;
      lastCreateErr = createJson?.detail || rawCreateText || `HTTP ${createResp.status}`;
      continue;
    }
    break;
  }

  if (!createResp || !createResp.ok) {
    const status = createResp?.status || 500;
    const apiCode = createJson?.code || `HTTP_${status}`;
    const apiDetail = createJson?.detail || createJson?.title || rawCreateText || lastCreateErr || `HTTP ${status}`;
    checkMuse4AIPromptRejection(status, [apiCode, apiDetail], promptText.length);
    if (status === 401 || status === 403) {
      throw createMuse4AIError('MUSE4AI_AUTH_ERROR', `Muse4AI auth/scope error (${apiCode}): ${apiDetail}`, {
        status,
      });
    }
    if (status === 404) {
      throw createMuse4AIError('MUSE4AI_EMPLOYEE_NOT_FOUND', `Muse4AI employee '@${resolvedEmployee}' not found (${apiCode}): ${apiDetail}`, {
        status: 404,
      });
    }
    if (status === 409) {
      throw createMuse4AIError('MUSE4AI_CONFLICT', `Muse4AI task conflict (${apiCode}): ${apiDetail}`, {
        status: 409,
        retryable: apiCode === 'employee_busy',
      });
    }
    if (status === 429) {
      throw createMuse4AIError('MUSE4AI_RATE_LIMITED', `Muse4AI rate limited (${apiCode}): ${apiDetail}`, {
        status: 429,
        retryable: true,
      });
    }
    throw createMuse4AIError('MUSE4AI_CREATE_FAILED', `Muse4AI task creation failed (${apiCode}): ${apiDetail}`, {
      status,
      retryable: status >= 500,
    });
  }

  const taskCode = createJson?.task?.id;
  if (!taskCode) {
    throw createMuse4AIError('MUSE4AI_BAD_OUTPUT', 'Muse4AI POST /v1/tasks returned no task.id');
  }

  let currentTask = createJson.task;
  while (true) {
    if (signal?.aborted) {
      await cancelMuse4AITaskQuietly({ fetchFn, baseUrl: resolvedBase, apiKey: resolvedKey, taskCode });
      throw createAbortError(`Muse4AI task ${taskCode} cancelled`);
    }

    const status = String(currentTask?.status || '').toLowerCase();
    if (status === 'done') {
      const answerText = String(currentTask?.result?.text || '').trim();
      if (!answerText) {
        throw createMuse4AIError('MUSE4AI_BAD_OUTPUT', `Muse4AI task ${taskCode} returned empty result.text`);
      }
      return {
        text: answerText,
        taskId: taskCode,
        provider: 'muse4ai',
        employee: resolvedEmployee,
        promptChars: promptText.length,
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (status === 'failed' || status === 'cancelled') {
      checkMuse4AIPromptRejection(null, currentTask.error, promptText.length);
      const errMsg = currentTask?.error?.message || `task ${status}`;
      throw createMuse4AIError('MUSE4AI_TASK_FAILED', `Muse4AI task ${taskCode} ${status}: ${errMsg}`, {
        status: 502,
      });
    }
    if (status === 'waiting_account' || status === 'waiting_for_account') {
      await cancelMuse4AITaskQuietly({ fetchFn, baseUrl: resolvedBase, apiKey: resolvedKey, taskCode });
      throw createMuse4AIError(
        'MUSE4AI_WAITING_ACCOUNT',
        `Muse4AI @${resolvedEmployee}: no account accepting jobs (${status}). Check Muse4AI > Accounts before retrying.`,
        { status: 409 }
      );
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 150) {
      await cancelMuse4AITaskQuietly({ fetchFn, baseUrl: resolvedBase, apiKey: resolvedKey, taskCode });
      throw createMuse4AIError(
        'MUSE4AI_TIMEOUT',
        `Muse4AI task ${taskCode} timed out after ${Math.round(resolvedTimeoutMs / 1000)}s`,
        { status: 504, retryable: true }
      );
    }

    // /wait also returns non-terminal status on poll expiry. Check queued tasks
    // early so a paused account is reported before the outer request times out.
    const pollWaitSec = Math.max(1, Math.min(status === 'running' ? 15 : 5, Math.ceil(remainingMs / 1000)));
    let waitResp;
    try {
      waitResp = await fetchWithTimeout(
        fetchFn,
        `${resolvedBase}/v1/tasks/${encodeURIComponent(taskCode)}/wait?timeout=${pollWaitSec}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${resolvedKey}` },
        },
        remainingMs + 2500,
        signal
      );
    } catch (err) {
      if (err?.name === 'AbortError' && signal?.aborted) {
        await cancelMuse4AITaskQuietly({ fetchFn, baseUrl: resolvedBase, apiKey: resolvedKey, taskCode });
        throw err;
      }
      await cancelMuse4AITaskQuietly({ fetchFn, baseUrl: resolvedBase, apiKey: resolvedKey, taskCode });
      if (err?.isMuse4AIError) throw err;
      throw createMuse4AIError(
        'MUSE4AI_UNAVAILABLE',
        `Lost connection to Muse4AI while waiting for task ${taskCode}: ${err?.message || err}`,
        { status: 503, retryable: true, cause: err }
      );
    }

    const rawWaitText = await waitResp.text().catch(() => '');
    let waitJson = null;
    try {
      waitJson = rawWaitText ? JSON.parse(rawWaitText) : null;
    } catch (_) {}

    if (!waitResp.ok) {
      await cancelMuse4AITaskQuietly({ fetchFn, baseUrl: resolvedBase, apiKey: resolvedKey, taskCode });
      const apiCode = waitJson?.code || `HTTP_${waitResp.status}`;
      const apiDetail = waitJson?.detail || rawWaitText || `HTTP ${waitResp.status}`;
      checkMuse4AIPromptRejection(waitResp.status, [apiCode, apiDetail], promptText.length);
      throw createMuse4AIError('MUSE4AI_WAIT_FAILED', `Muse4AI wait failed for ${taskCode} (${apiCode}): ${apiDetail}`, {
        status: waitResp.status,
      });
    }

    currentTask = waitJson?.task || currentTask;
    if (waitJson?.timed_out && Date.now() >= deadlineAt - 150) {
      await cancelMuse4AITaskQuietly({ fetchFn, baseUrl: resolvedBase, apiKey: resolvedKey, taskCode });
      throw createMuse4AIError(
        'MUSE4AI_TIMEOUT',
        `Muse4AI task ${taskCode} timed out after ${Math.round(resolvedTimeoutMs / 1000)}s`,
        { status: 504, retryable: true }
      );
    }
  }
}

/**
 * Gemini-compatible client wrapper for Muse4AI (@translator) local REST API.
 * Attaches `fallbackClient` (optional Gemini client) so Stage 6 can gracefully
 * run Muse4AI first and fall back to Gemini on app-closed, timeout, or bad output.
 */
function createSmartMuse4AIClient(options = {}) {
  const keys = extractAllMuse4AIKeys(options.apiKey);
  const apiKey = keys.join(',');
  const baseUrl = normalizeMuse4AIBaseUrl(options.baseUrl);
  const employee = normalizeMuse4AIEmployee(options.employee);
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : (Number(process.env.MUSE4AI_TIMEOUT_MS) || DEFAULT_MUSE4AI_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl || null;
  const geminiFallbackEnabled = options.disableGeminiFallback === true
    ? false
    : (options.disableGeminiFallback === false ? true : isMuse4AIGeminiFallbackEnabled());

  return {
    provider: 'muse4ai',
    isMuse4AI: true,
    isOpenAI: false,
    baseUrl,
    employee,
    configured: keys.length > 0,
    keysCount: keys.length,
    geminiFallbackEnabled,
    timeoutMs,
    quotaNote: MUSE4AI_QUOTA_NOTE,
    fallbackClient: geminiFallbackEnabled ? (options.fallbackClient || null) : null,
    models: {
      async generateContent({ contents, config = {} } = {}) {
        const prompt = Array.isArray(contents)
          ? contents.map((c) => (typeof c === 'string' ? c : (c?.text || ''))).filter(Boolean).join('\n\n')
          : String(contents || '');
        const reqTimeout = Number(config?.timeoutMs);
        const effTimeout = Number.isFinite(reqTimeout) && reqTimeout > 0
          ? Math.min(reqTimeout, timeoutMs)
          : timeoutMs;
        const result = await runMuse4AITask({
          prompt,
          employee,
          title: config?.museTitle || `DragonDub @${employee}`,
          requestId: config?.requestId || null,
          apiKey,
          baseUrl,
          timeoutMs: effTimeout,
          skipHealthCheck: Boolean(config?.skipHealthCheck),
          fetchImpl,
          signal: config?.abortSignal || null,
        });
        return {
          text: result.text,
          taskId: result.taskId,
          elapsedMs: result.elapsedMs,
          provider: 'muse4ai',
          employee: result.employee,
          promptChars: result.promptChars,
          usageMetadata: {
            promptTokenCount: 0,
            candidatesTokenCount: 0,
            totalTokenCount: 0,
          },
        };
      },
    },
  };
}

module.exports = {
  MUSE4AI_PROMPT_VERSION,
  MUSE4AI_MAX_PROMPT_CHARS,
  MUSE4AI_QUOTA_NOTE,
  registerMuse4AIDotenvFiles,
  syncMuse4AIEnvIfChanged,
  redactMuse4AISecret,
  isValidMuse4AIKey,
  normalizeMuse4AIBaseUrl,
  normalizeMuse4AIEmployee,
  isMuse4AIGeminiFallbackEnabled,
  extractAllMuse4AIKeys,
  isMuse4AIConfigured,
  getMuse4AIConfigSummary,
  checkMuse4AIHealth,
  buildCompactSpokenRules,
  detectMuse4AIMeaningLoss,
  preservesMuse4AIShortening,
  fitMuse4AIPrompt,
  buildMuse4AITranslationPrompt,
  buildMuse4AISingleLinePrompt,
  planMuse4AIPrompts,
  parseMuse4AILineResponse,
  runMuse4AITask,
  createSmartMuse4AIClient,
};
