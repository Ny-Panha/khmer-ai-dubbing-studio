'use strict';

const {
  detectBookishKhmerIssues, formatBookishRepairFeedback, EXTENDED_DUBBING_TITLE_MAP,
} = require('../utils/dubbingPromptRules');
const {
  getNonSpeechLabel,
  isShortEnglishDialogueCue,
  isSuspiciouslyShortKhmerTranslation,
  validateKhmerTranslationQuality,
} = require('../utils/translationQuality');

// Same measure as the Studio editor. Vowels, signs, spaces and punctuation count.
const clean = value => String(value || '').normalize('NFC').trim();
const countKhmerChars = text => clean(text).length;
const sourceOf = cue => clean(
  cue.sourceChineseToTranslate || cue.originalChineseText || cue.chineseText ||
  cue.originalText || cue.original || cue.spokenAudioText || cue.cn || cue.sourceText || cue.source || cue.text
);
const slotOf = cue => cue.slotSec ?? cue.durationSec ?? cue.slotDurationSec ?? cue.duration;

function computeDialogueBudget(durationSec) {
  const seconds = Number(durationSec);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return { durationSec: null, slotSec: null, maxKhmerChars: null };
  }
  const normalizedSec = Number(seconds.toFixed(3));
  return {
    durationSec: normalizedSec,
    slotSec: normalizedSec,
    maxKhmerChars: Math.max(6, Math.round(seconds * 15)),
  };
}

// Pronoun stutters require one hesitant repeat in Khmer; general stutters
// (e.g. 别别别, 不、不要, 等一下等一下) also permit ONE pause ellipsis between repeated words.
const PRONOUN_STUTTER_RE = /([你您我他她])[\s\p{P}]*\1/u;
const GENERAL_STUTTER_RE = /(?:([你您我他她])[\s\p{P}]*\1|([\u3400-\u4dbf\u4e00-\u9fff])(?:[\s，,、….\-—~～]+\2|\2{2,})|([\u3400-\u4dbf\u4e00-\u9fff]{2,4})[\s，,、….\-—~～]*\3|\b([A-Za-z]{1,10})(?:[\s,\-….]+\4)+\b)/iu;

const KHMER_PRONOUN_TOKEN = 'ឯង|អ្នក|អញ|ខ្ញុំ|គេ|គាត់|លោក|នាង|បង|អូន|ហ្អែង|យើង|ព្រះអង្គ|ទ្រង់|វា|ទូលបង្គំ|កូន|ប៉ា|ម៉ាក់|ម៉ែ|ពូ|មីង|អ៊ំ|ចៅ|យាយ|តា';
const REPEATED_PRONOUN_RE = new RegExp(`(${KHMER_PRONOUN_TOKEN})(?:\\s*(?:…|\\.{2,3}|[-,、])?\\s*)\\1`, 'u');
const REPEATED_PRONOUN_3PLUS_RE = new RegExp(`(${KHMER_PRONOUN_TOKEN})(?:\\s*(?:…|\\.{2,3}|[-,、])?\\s*\\1){2,}`, 'u');
const KHMER_STUTTER_PAUSE_RE = /([\u1780-\u17b3][\u1780-\u17d3\u17dd]{0,20})\s*(?:…|\.{2,3})\s*\1/u;

// Clearly bookish Tier-B essay/bureaucratic constructions that remain invalid even alone.
// Everyday spoken Tier-B hits (e.g. ពិតជា, ប្រហែលជា, បែបនេះ, សូមអញ្ជើញ) are NOT rejected alone.
const STRICT_TIER_B_CODES = new Set([
  'KA_VERB_OVERUSE',
  'PASSIVE_TRV',
  'THUE_KA_AUX',
  'SECHKDEY_NOUN',
  'PHEAP_ABSTRACT',
  'NEI_ROBOS_CHAIN',
]);

function stripAllowedStutterPause(source, text) {
  let spoken = clean(text);
  if (!spoken || !GENERAL_STUTTER_RE.test(source)) return spoken;
  spoken = spoken.replace(REPEATED_PRONOUN_RE, '$1 $1');
  spoken = spoken.replace(KHMER_STUTTER_PAUSE_RE, '$1 $1');
  return spoken;
}

function detectDialogueBookishIssues(cue, text, { genre } = {}) {
  const spoken = stripAllowedStutterPause(sourceOf(cue || {}), text);
  const raw = detectBookishKhmerIssues(spoken, {
    genre: genre || cue?.genre,
    durationSec: slotOf(cue || {}),
    strictContext: false,
  });
  const strictContextHits = raw.context.filter(item => STRICT_TIER_B_CODES.has(item.code));
  const needsRepair = raw.totalHard > 0 || strictContextHits.length > 0 || raw.totalContext >= 2;
  return {
    ...raw,
    strictContextHits,
    needsRepair,
  };
}

function hasRepeatedPronoun3Plus(text) {
  return REPEATED_PRONOUN_3PLUS_RE.test(text);
}

function repeatedWord(text) {
  // Khmer word boundaries often have neither spaces nor punctuation.
  const joined = text.replace(/[\s\p{P}\p{Cf}]/gu, '');
  return /([\u1780-\u17b3][\u1780-\u17d3\u17dd]{1,30})\1\1/u.test(joined) ||
    /(?:^|[\s\p{P}])([\p{L}\p{M}]{1,40})(?:[\s\p{P}]+\1){2,}(?![\p{L}\p{M}])/iu.test(text) ||
    /ៗ\s*ៗ/u.test(text) || /([\u1780-\u17b3][\u1780-\u17d3\u17dd]{1,30})\1ៗ/u.test(joined);
}

// Accept context-dependent family and court forms. Count distinct mentions so
// one ambiguous បង cannot account for both participants of 我…你.
const people = [
  ['first person', /[我咱]/u, /ខ្ញុំ|អញ|យើង|អាត្មា|ទូលបង្គំ|បង|អូន|កូន|ចៅ|ម៉ែ|ម៉ាក់|ប៉ា|គ្នា/u],
  ['second person', /[你您]/u, /ឯង|អ្នក(?!ណា(?!ស់))|ហ្អែង|លោក|នាង|បង|អូន|កូន|ចៅ|ព្រះអង្គ|ទ្រង់|ម្ចាស់|អ៊ំ|ពូ|មីង|ម៉ែ|ម៉ាក់|ប៉ា|ស្រី|ប្រុស/u],
  ['third person', /[他她]/u, /គេ|គាត់|នាង|វា|គ្នា|បង|អូន|លោក|ព្រះអង្គ|ទ្រង់|អា.{1,8}នោះ|ម្នាក់នោះ/u],
];

function missingPronouns(source, text) {
  const literal = source.replace(/其[他她]|[他她]人|[你您]好(?=[,，!！。]|$)|[谢謝]{1,2}[你您]|笑死我了|吓死我了|给我(?=滚|闭嘴|住手)|我靠|我的天|他妈的|你疯了吗/gu, '');
  const roles = people.filter(([, cn]) => cn.test(literal));
  const missing = roles.filter(([, , kh]) => !kh.test(text)).map(([role]) => role);
  if (roles.length > 1 && !missing.length) {
    const terms = new RegExp(roles.map(([, , kh]) => kh.source).join('|'), 'gu');
    const mentions = text.replace(REPEATED_PRONOUN_RE, '$1').match(terms) || [];
    if (mentions.length < roles.length) missing.push('distinct speaker/listener');
  }
  return missing;
}

function missingNegation(source, text) {
  // Avoid turning idiomatic inversions and yes/no completion questions (...了没?) into negatives.
  let literal = source.replace(/([是有能可想好要会會行敢对對去])(?:不|没|沒)\1|了[没沒](?:有)?(?=[？?！!。，,\s]|$)|不(?:错|錯|得不|管|如|然|过|過|好意思|仅|僅|小心|是吗|是嗎)|看不起|要不|不就|[没沒]想到|不得了|[对對]不起|了不起|忍不住|受不了|求之不得/gu, '');
  if (/ចម្លែក|ប្លែក|សង្ស័យ|ខុស|មានបញ្ហា|មានអី/u.test(text)) literal = literal.replace(/不[对對][劲勁]/gu, '');
  if (!/(?:不|[没沒]|(?<!特|分|区|區|告)[别別](?!人|的|处|處)|勿|未(?!来|來|婚|知|必)|[无無](?!论|論)|^no(?:pe)?\b)/iu.test(literal)) return false;
  return !/(?:មិន|អត់|កុំ|គ្មាន|ឥត|ឈប់|ពុំ|ហាម|ខាន|នៅឡើយ|^ទេ|ទេ(?=$|[!។,\s]))/u.test(text);
}

// High-confidence concepts only. These are omission checks, never output
// substitutions. A project's own source/Khmer locks extend them per cue.
const concepts = [
  [/(?:[这這那][个個]?|背|皮|手提|钱|錢|荷|挎|书|書)包(?!括|含|子|裹|药|藥|烟|煙|袱)|包包/u, /កាបូប|ថង់|បង្វិច|កញ្ចប់|ដុំ|ប៉ោង|កំពក/u],
  [/[钱錢](?!包)|[银銀]子|现金|現金/u, /លុយ|ប្រាក់|រៀល|ដុល្លារ|មាស|បំណុល|ថ្លៃ/u],
  [/合同|合[约約]/u, /កុងត្រ|សន្យា|លិខិត|ឯកសារ/u],
  [/手[机機]|电话|電話/u, /ទូរសព្ទ|ទូរស័ព|តេ|ហៅ|ខល|ហ្វូន/u],
  [/钥匙|鑰匙/u, /សោ/u],
  [/戒指/u, /ចិញ្ចៀន/u],
  [/(?<![男女])孩子|小孩|女[儿兒]|[儿兒]子/u, /កូន|ក្មេង|ទារក/u],
  [/公司/u, /ក្រុមហ៊ុន|ការិយាល័យ|ហាង/u],
  [/[医醫][院生]|大夫(?!人)/u, /ពេទ្យ|វេជ្ជ|គ្រូថ្នាំ/u],
  [/陛下|皇上|殿下/u, /ព្រះអង្គ|ទ្រង់|ព្រះករុណា|ម្ចាស់|រាជ|ព្រះនាង/u],
  [/太[监監]/u, /មហាតលិក|កំរៀវ|ក្រៀវ|ខាន់ធី/u],
  [/救(?:了|过|過)?[你您我他她]|救命/u, /ជួយ|សង្គ្រោះ|សង្រ្គោះ/u],
  [/[要想敢去被别別][杀殺](?!价|價|青)|[杀殺]死/u, /សម្លាប់|សំលាប់|ស្លាប់|កាប់|ប្រហារ|ផ្តាច់|ផ្ដាច់|សម្លេះ|ងាប់/u],
  [/(?:[要想敢]|耍)流氓/u, /រំលោភ|បំពាន|បៀតបៀន|ចាប់|ធ្វើផ្តេសផ្តាស|ធ្វើផ្ដេសផ្ដាស|ស្ទាប|ប៉ះពាល់|លូកលាន់|លួចថើប|ប្រទូស្ត/u],
  [/(?<![要想敢耍])流氓/u, /ពាល|ថោក|កំហូច|ហូលីហ្គែន|អាសអាភាស|តណ្ហា|ព្រើល|បំពាន|រំលោភ|បៀតបៀន|ល្មោភ|អន្ធពាល|អាក្រក់|លូកលាន់|ឈ្លើយ/u],
];

function missingTerms(cue, source, text) {
  const missing = [];
  for (const [cn, kh] of concepts) {
    const match = source.match(cn)?.[0];
    if (match && !kh.test(text) && !text.includes(EXTENDED_DUBBING_TITLE_MAP[match] || match)) missing.push(match);
  }
  for (const term of Array.isArray(cue.keyTerms) ? cue.keyTerms : []) {
    if (!term?.source || !term.khmer || !source.includes(term.source)) continue;
    if (![term.khmer].flat().some(kh => kh && text.includes(kh))) missing.push(term.source);
  }
  return missing;
}

// Explicit durations only. Avoid inferring quantities from names, idioms,
// dates and classifiers where a natural Khmer rendition can omit the number.
const durationUnits = {
  天: 'ថ្ងៃ', 个月: 'ខែ', 年: 'ឆ្នាំ', 岁: 'ឆ្នាំ', 小时: 'ម៉ោង', 分钟: 'នាទី', 秒: 'វិនាទី',
};
const khNumbers = ['សូន្យ', 'មួយ', 'ពីរ', 'បី', 'បួន', 'ប្រាំ', 'ប្រាំមួយ', 'ប្រាំពីរ', 'ប្រាំបី', 'ប្រាំបួន', 'ដប់'];

function missingQuantities(source, text) {
  const cn = source.replace(/[两兩]/gu, '二').replace(/個/gu, '个').replace(/歲/gu, '岁').replace(/時/gu, '时').replace(/鐘/gu, '钟');
  const kh = text.replace(/[០-៩]/gu, d => String(d.charCodeAt(0) - 0x17e0)).replace(/\s/gu, '');
  const missing = [];
  for (const [token, numeral, unit] of cn.matchAll(/(?<![\d.,零〇一二三四五六七八九十百千万第这那])(\d{1,3}|[二三四五六七八九十])\s*(天|个月|年|岁|小时|分钟|秒)/gu)) {
    const n = Number.isNaN(Number(numeral)) ? '零一二三四五六七八九十'.indexOf(numeral) : Number(numeral);
    const word = khNumbers[n] ? '|(?<!ប្រាំ|ដប់|សិប)' + khNumbers[n] : '';
    const expected = new RegExp('(?:(?<!\\d)' + n + word + ')' + durationUnits[unit], 'u');
    if (!expected.test(kh)) missing.push(token);
  }
  return missing;
}

function checkMeaning(cue, source, kh, reject) {
  const hesitation = source.match(PRONOUN_STUTTER_RE)?.[1];
  if (hesitation) {
    const role = people.find(([, cn]) => cn.test(hesitation));
    if (role && !role[2].test(kh.match(REPEATED_PRONOUN_RE)?.[1] || '')) {
      reject('MISSING_STUTTER', 'Keep one natural hesitant pronoun repeat.');
    }
  }
  const pronouns = missingPronouns(source, kh);
  if (pronouns.length) reject('MISSING_PRONOUN', 'Keep ' + pronouns.join(', ') + '.');
  if (missingNegation(source, kh)) reject('MISSING_NEGATION', 'Preserve the negative meaning.');
  const missing = missingTerms(cue, source, kh);
  if (missing.length) reject('MISSING_KEY_TERM', 'Keep the meaning of ' + missing.join(', ') + '.');
  const quantities = missingQuantities(source, kh);
  if (quantities.length) reject('MISSING_QUANTITY', 'Keep number and unit for ' + quantities.join(', ') + '.');
  if (isSuspiciouslyShortKhmerTranslation(source, kh)) {
    reject('POTENTIAL_SEMANTIC_LOSS', 'Translation is severely truncated compared to source; restore full meaning.');
  }
}

// Match polite male បាទ without false-matching ព្រះបាទ, បាទជើង, បាទដៃ, បាទា, បាទារ, សមាបាទ, ឥទ្ធិបាទ.
const MALE_ACK_RE = /(?<!ព្រះ|សមា|ឥទ្ធិ|បាតុ|ចតុប្|ទ្វិ)បាទ(?![\u17b6-\u17d3\u17dd]|ជើង|ដៃ)/u;
// Match female ចាស / ចា៎ / ចា៎ស without false-matching ចាស់ (old).
const FEMALE_ACK_RE = /(?:ចា៎ស?(?!់)|ចាស(?!់|[\u17b6-\u17c8]))/u;
const RAW_SHORT_EN_LEAK_RE = /\b(?:yeah|yep|yup|yes|no|nope|okay|ok|sure|alright)\b/i;
const ACTING_LABEL_RE = /[[({【](?:យំ|សើច|ខឹង|ភ័យ|សំឡេង|cry|laugh|angry)/iu;

function resolveCueGender(cue = {}) {
  const verified = clean(cue.verifiedSpeakerGender).toLowerCase();
  if (verified === 'male' || verified === 'female') return verified;
  if (cue.speakerReviewNeeded || cue.unverifiedSpeaker || cue.speakerStatus === 'review_needed') return '';
  const declared = clean(cue.speakerGender || cue.gender || cue.voiceGender).toLowerCase();
  return declared === 'male' || declared === 'female' ? declared : '';
}

function checkSpeaker(cue, source, kh, reject) {
  const gender = resolveCueGender(cue);
  const male = MALE_ACK_RE.test(kh);
  const female = FEMALE_ACK_RE.test(kh);
  if ((male && female) || (male && gender === 'female') || (female && gender === 'male')) {
    reject('ACKNOWLEDGMENT_GENDER_MISMATCH', 'Male speaker uses បាទ only, female speaker uses ចាស only, never both.');
  }
  if (isShortEnglishDialogueCue(source)) {
    const isNeg = /^no(?:pe)?\b/i.test(source);
    const hasKhmer = /[\u1780-\u17b3]/u.test(kh);
    const hasNegKh = /(?:មិន|អត់|ទេ|កុំ|គ្មាន)/u.test(kh);
    const startsNegKh = /^(?:មិន|អត់|ទេ)/u.test(kh);
    if (!hasKhmer || RAW_SHORT_EN_LEAK_RE.test(kh) || kh.length > 14 || (isNeg && !hasNegKh) || (!isNeg && startsNegKh)) {
      reject('INVALID_SHORT_REPLY', 'Translate Yeah/Yes/No/Okay into short natural Khmer with matching polarity.');
    }
  }
}

function checkSpokenDialogue(cue, source, kh, { charCount, maxKhmerChars, bookish }, reject) {
  const quality = validateKhmerTranslationQuality(kh, source, cue);
  if (!quality.valid) reject(quality.code, quality.reason);
  if (maxKhmerChars && charCount > maxKhmerChars) {
    reject('OVER_DURATION_BUDGET', `${charCount}/${maxKhmerChars} chars. Shorten filler only, keep core meaning.`);
  }
  if (bookish.needsRepair) {
    const flagged = bookish.totalHard > 0 ? bookish.hard : (bookish.strictContextHits.length ? bookish.strictContextHits : bookish.context);
    reject('BOOKISH_KHMER', formatBookishRepairFeedback(flagged));
  }
  if (hasRepeatedPronoun3Plus(kh)) {
    reject('PRONOUN_REPEATED_3PLUS', 'Keep at most one natural hesitant pronoun repeat (never 3+ literal repeats).');
  } else if (repeatedWord(kh)) {
    reject('REPEATED_WORD_3PLUS', 'Keep at most one expressive repeat (never 3+ repeats).');
  }
  if (!kh) return;
  checkMeaning(cue, source, kh, reject);
  checkSpeaker(cue, source, kh, reject);
  if (ACTING_LABEL_RE.test(kh) || getNonSpeechLabel(kh)) {
    reject('SOUND_LABEL', 'Express the feeling in spoken Khmer, without acting labels.');
  }
}

function resolveMaxKhmerChars(cue = {}) {
  return Number(cue.maxKhmerChars) > 0
    ? Number(cue.maxKhmerChars)
    : computeDialogueBudget(slotOf(cue)).maxKhmerChars;
}

function verifyDialogue(cue = {}, text, { genre } = {}) {
  const source = sourceOf(cue);
  const kh = clean(text);
  const charCount = countKhmerChars(kh);
  const maxKhmerChars = resolveMaxKhmerChars(cue);
  const label = !isShortEnglishDialogueCue(source) ? getNonSpeechLabel(source) : '';
  const keepOriginal = Boolean(label);
  const skipTts = keepOriginal;
  const bookish = detectDialogueBookishIssues(cue, kh, { genre });
  const issues = [];
  const reasons = [];
  const reject = (code, detail) => {
    if (issues.includes(code)) return;
    issues.push(code);
    reasons.push([code, detail].filter(Boolean).join(' '));
  };

  if (keepOriginal) {
    if (kh && kh !== label) {
      reject('NON_SPEECH_TRANSLATED', 'Pure interjection/non-speech must keep original audio and skip TTS.');
    }
  } else {
    checkSpokenDialogue(cue, source, kh, { charCount, maxKhmerChars, bookish }, reject);
  }

  const meaningLoss = issues.some(code =>
    code.startsWith('MISSING_') || code === 'INVALID_SHORT_REPLY' || code === 'POTENTIAL_SEMANTIC_LOSS'
  );
  return {
    ok: !issues.length,
    issues,
    reasons,
    reason: reasons.join(' '),
    charCount,
    chars: charCount,
    maxKhmerChars,
    keepOriginal,
    skipTts,
    bookish,
    meaningLoss,
  };
}

function validateOptions(cue = {}, options = [], context = {}) {
  const rows = Array.isArray(options) ? options : [];
  const source = sourceOf(cue);
  const nonSpeechLabel = !isShortEnglishDialogueCue(source) ? getNonSpeechLabel(source) : '';
  const maxKhmerChars = resolveMaxKhmerChars(cue);

  if (nonSpeechLabel) {
    return {
      ok: true,
      primaryOk: true,
      options: [],
      results: [],
      issues: [],
      reasons: [],
      reason: '',
      maxKhmerChars,
      keepOriginal: true,
      skipTts: true,
    };
  }

  const seen = new Set();
  const normalizedOptions = [];
  const results = [0, 1, 2].map(i => {
    const rawItem = rows[i];
    const text = clean(typeof rawItem === 'string' ? rawItem : rawItem?.text);
    const result = verifyDialogue(cue, text, context);
    const key = text.toLowerCase().replace(/[\s\p{P}\p{Cf}]/gu, '').replace(/(?<=.{5})(?:ណា|ផង|វើយ|តើ|ហ្អេ|ហ្នឹង)$/u, '');
    if (key && seen.has(key)) {
      result.ok = false;
      if (!result.issues.includes('DUPLICATE_OPTION')) {
        result.issues.push('DUPLICATE_OPTION');
        result.reasons.push('DUPLICATE_OPTION Use genuinely different phrasing.');
        result.reason = result.reasons.join(' ');
      }
    }
    if (result.ok && key) seen.add(key);
    normalizedOptions.push({
      index: i,
      ...(rawItem && typeof rawItem === 'object' ? { style: rawItem.style, label: rawItem.label } : {}),
      text,
      ok: result.ok,
      issues: result.issues,
      reasons: result.reasons,
      charCount: result.charCount,
      maxKhmerChars: result.maxKhmerChars,
    });
    return result;
  });

  const issues = [...new Set(results.flatMap(result => result.issues))];
  if (rows.length !== 3) issues.push('OPTION_COUNT');
  const reasons = results.map((result, i) => result.reason && '#' + (i + 1) + ' ' + result.reason).filter(Boolean);
  if (rows.length !== 3) reasons.push('OPTION_COUNT Return exactly three options.');

  return {
    ok: !issues.length,
    primaryOk: Boolean(results[0]?.ok),
    options: normalizedOptions,
    results,
    issues,
    reasons,
    reason: reasons.join(' '),
    maxKhmerChars,
    keepOriginal: false,
    skipTts: false,
  };
}

module.exports = {
  countKhmerChars,
  computeDialogueBudget,
  detectDialogueBookishIssues,
  hasRepeatedPronoun3Plus,
  repeatedWord,
  verifyDialogue,
  validateOptions,
};
