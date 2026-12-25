/**
 * RFC-4180 CSV Gender & Subtitle Parser for Khmer AI Dubbing Studio.
 * Supports files such as QHee2u5td0A_gender.csv:
 *   cue,part,start,end,gender,voice,median_f0_hz,voiced_frames,confidence,khmer_text
 * Handles UTF-8 BOM, quoted timestamps ("00:00:00,166"), commas inside Khmer text,
 * auto-splitting across multi-episode ranges, and in-place voice/gender patching.
 */

const { parseSrtTimestamp, formatSrtTimestamp, isKhmerText, extractLeadingGenderTag } = require('./subtitleParser');
const {
  getNonSpeechLabel,
  isShortEnglishDialogueCue,
  detectMixedVocalizationCue,
} = require('./translationQuality');
const { createCanonicalSegment, GENERATION_MODES } = require('../services/pipeline/pipelineTypes');
const { deduplicateFastOcrCues } = require('../services/pipeline/stages/stage3VisionBatchRunner');

const FEMALE_VALUES = new Set([
  'female', 'f', 'woman', 'girl', 'ស្រី', 'តួស្រី', '女', 'sreymom', 'km-kh-sreymomneural',
]);
const MALE_VALUES = new Set([
  'male', 'm', 'man', 'boy', 'ប្រុស', 'តួប្រុស', '男', 'piseth', 'km-kh-pisethneural',
]);
const MIXED_VALUES = new Set([
  'mixed', 'both', 'ប្រុស/ស្រី', 'ស្រី/ប្រុស', 'ចម្រុះ', 'unknown', 'មិនច្បាស់',
]);

const VALID_RELATIONSHIP_TYPES = new Set([
  'couple',
  'parent_child',
  'grandparent_grandchild',
  'sibling',
  'boss_staff',
  'friend',
  'enemy',
  'stranger',
  'self_monologue',
]);

const RELATIONSHIP_TYPE_ALIASES = {
  // Couple
  lover: 'couple',
  lovers: 'couple',
  romantic: 'couple',
  spouse: 'couple',
  husband_wife: 'couple',
  married: 'couple',
  bf_gf: 'couple',
  'ប្ដីប្រពន្ធ': 'couple',
  'ប្តីប្រពន្ធ': 'couple',
  'ប្ដី_ប្រពន្ធ': 'couple',
  'ប្តី_ប្រពន្ធ': 'couple',
  'ប្ដី/ប្រពន្ធ': 'couple',
  'ប្តី/ប្រពន្ធ': 'couple',
  'សង្សារ': 'couple',
  'គូស្នេហ៍': 'couple',
  '夫妻': 'couple',
  '情侣': 'couple',
  // Parent-child
  parent: 'parent_child',
  child: 'parent_child',
  family_parent: 'parent_child',
  mom_child: 'parent_child',
  dad_child: 'parent_child',
  mother_child: 'parent_child',
  father_child: 'parent_child',
  'កូន_ប៉ាម៉ាក់': 'parent_child',
  'កូនប៉ាម៉ាក់': 'parent_child',
  'ឪពុកម្តាយ': 'parent_child',
  'ឪពុកម្ដាយ': 'parent_child',
  'ប៉ាម៉ាក់': 'parent_child',
  'ម៉ាក់_កូន': 'parent_child',
  'ប៉ា_កូន': 'parent_child',
  '父子': 'parent_child',
  '母子': 'parent_child',
  '父女': 'parent_child',
  '母女': 'parent_child',
  // Grandparent-grandchild
  grandparent: 'grandparent_grandchild',
  grandchild: 'grandparent_grandchild',
  grandpa: 'grandparent_grandchild',
  grandma: 'grandparent_grandchild',
  family_elder: 'grandparent_grandchild',
  elder_family: 'grandparent_grandchild',
  'ចៅ_លោកតា': 'grandparent_grandchild',
  'ចៅ_លោកយាយ': 'grandparent_grandchild',
  'តាចៅ': 'grandparent_grandchild',
  'យាយចៅ': 'grandparent_grandchild',
  'លោកតា': 'grandparent_grandchild',
  'លោកយាយ': 'grandparent_grandchild',
  '爷孙': 'grandparent_grandchild',
  '祖孙': 'grandparent_grandchild',
  // Sibling
  siblings: 'sibling',
  brother: 'sibling',
  sister: 'sibling',
  older_younger: 'sibling',
  senior_junior: 'sibling',
  'បងប្អូន': 'sibling',
  'បង_ប្អូន': 'sibling',
  '兄妹': 'sibling',
  '姐弟': 'sibling',
  '兄弟': 'sibling',
  '姐妹': 'sibling',
  // Boss-staff / workplace
  boss: 'boss_staff',
  staff: 'boss_staff',
  workplace: 'boss_staff',
  office: 'boss_staff',
  manager: 'boss_staff',
  ceo: 'boss_staff',
  employee: 'boss_staff',
  superior: 'boss_staff',
  'មេ_កូនចៅ': 'boss_staff',
  'មេកូនចៅ': 'boss_staff',
  'ចៅហ្វាយ': 'boss_staff',
  'ការងារ': 'boss_staff',
  '上下级': 'boss_staff',
  '老板': 'boss_staff',
  // Friend
  friends: 'friend',
  bestie: 'friend',
  peer: 'friend',
  casual: 'friend',
  'មិត្តភក្តិ': 'friend',
  'មិត្តភក្ដិ': 'friend',
  'មិត្ត': 'friend',
  '朋友': 'friend',
  '闺蜜': 'friend',
  // Enemy / hostile
  rival: 'enemy',
  hostile: 'enemy',
  fight: 'enemy',
  villain: 'enemy',
  argument: 'enemy',
  rude: 'enemy',
  'សត្រូវ': 'enemy',
  'ឈ្លោះ': 'enemy',
  'សត្រូវ_ឈ្លោះ': 'enemy',
  '敌人': 'enemy',
  '仇人': 'enemy',
  // Stranger / public
  unknown: 'stranger',
  public: 'stranger',
  formal: 'stranger',
  'អ្នកដទៃ': 'stranger',
  'មនុស្សចម្លែក': 'stranger',
  '陌生人': 'stranger',
  // Self monologue
  self: 'self_monologue',
  monologue: 'self_monologue',
  inner_thought: 'self_monologue',
  alone: 'self_monologue',
  thought: 'self_monologue',
  'គិតក្នុងចិត្ត': 'self_monologue',
  'និយាយម្នាក់ឯង': 'self_monologue',
  '内心独白': 'self_monologue',
  '自言自语': 'self_monologue',
};

function normalizeCsvRelationshipType(raw = '') {
  const trimmed = String(raw || '').trim().toLowerCase();
  if (!trimmed || trimmed === 'null' || trimmed === 'none' || trimmed === 'n/a') return null;
  const underscored = trimmed.replace(/[\s-]+/g, '_');
  if (VALID_RELATIONSHIP_TYPES.has(underscored)) return underscored;
  if (RELATIONSHIP_TYPE_ALIASES[trimmed]) return RELATIONSHIP_TYPE_ALIASES[trimmed];
  if (RELATIONSHIP_TYPE_ALIASES[underscored]) return RELATIONSHIP_TYPE_ALIASES[underscored];
  return null;
}

function parseCsvPronounPair(rawPair = '', rawSelf = '', rawOther = '') {
  let self = String(rawSelf || '').trim();
  let other = String(rawOther || '').trim();
  const pairStr = String(rawPair || '').trim();

  if (pairStr && (!self || !other)) {
    const parts = pairStr
      .split(/\s*(?:\/|\||->|→|:)\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      if (!self) self = parts[0];
      if (!other) other = parts[1];
    } else if (parts.length === 1 && !self) {
      self = parts[0];
    }
  }

  if (!self && !other) return null;
  return { self: self || '', other: other || '' };
}

function buildCsvAddresseeId(addressee = '') {
  const clean = String(addressee || '').trim();
  if (!clean) return null;
  const slug = clean.toLowerCase().replace(/[^a-z0-9\u1780-\u17ff]+/g, '_').replace(/^_+|_+$/g, '');
  return slug ? `spk_csv_${slug}` : null;
}

/**
 * RFC-4180 compliant CSV parser (supports quoted fields, escaped "", embedded commas/newlines).
 * @param {string} rawText
 * @returns {Array<Array<string>>}
 */
const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_CSV_ROWS = 20000;
const MAX_CSV_COLS = 64;

function parseCsvRows(rawText = '') {
  const rawStr = String(rawText || '');
  const text = (rawStr.length > MAX_CSV_BYTES ? rawStr.slice(0, MAX_CSV_BYTES) : rawStr).replace(/^\uFEFF/, '');
  if (!text.trim()) return [];

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.trim().length === 0) {
      field = '';
      inQuotes = true;
    } else if (ch === ',') {
      if (row.length < MAX_CSV_COLS) row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      if (row.length < MAX_CSV_COLS) row.push(field);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      if (rows.length >= MAX_CSV_ROWS) return rows;
      row = [];
      field = '';
    } else if (ch === '\n') {
      if (row.length < MAX_CSV_COLS) row.push(field);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      if (rows.length >= MAX_CSV_ROWS) return rows;
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (row.length < MAX_CSV_COLS) row.push(field);
  if (row.some((c) => c.trim().length > 0) && rows.length < MAX_CSV_ROWS) rows.push(row);
  return rows;
}

function normalizeHeaderKey(raw = '') {
  return String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function resolveCsvGenderAndVoice(rawGender = '', rawVoice = '') {
  const gNorm = String(rawGender || '').trim().toLowerCase().replace(/\s+/g, '');
  const vNorm = String(rawVoice || '').trim().toLowerCase().replace(/\s+/g, '');

  if (MIXED_VALUES.has(gNorm)) {
    return { gender: null, isMixed: true, voiceId: null };
  }
  if (FEMALE_VALUES.has(gNorm) || vNorm.includes('sreymom') || vNorm === 'female' || vNorm === 'f') {
    return { gender: 'female', isMixed: false, voiceId: 'km-KH-SreymomNeural' };
  }
  if (MALE_VALUES.has(gNorm) || vNorm.includes('piseth') || vNorm === 'male' || vNorm === 'm') {
    return { gender: 'male', isMixed: false, voiceId: 'km-KH-PisethNeural' };
  }
  return { gender: null, isMixed: false, voiceId: null };
}

function parseCsvConfidence(rawConf = '') {
  const clean = String(rawConf || '').trim().toLowerCase();
  if (!clean) return { level: null, numeric: 0.9 };
  if (clean === 'high') return { level: 'high', numeric: 0.95 };
  if (clean === 'medium' || clean === 'med') return { level: 'medium', numeric: 0.8 };
  if (clean === 'low') return { level: 'low', numeric: 0.5 };
  const num = Number(clean);
  if (Number.isFinite(num)) {
    const clamped = num > 1 ? Math.min(1, num / 100) : Math.max(0, Math.min(1, num));
    const level = clamped < 0.65 ? 'low' : (clamped < 0.85 ? 'medium' : 'high');
    return { level, numeric: Number(clamped.toFixed(2)) };
  }
  return { level: null, numeric: 0.85 };
}

function findColumnIndex(headers, aliases) {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

function buildCsvVoiceMeta(gender) {
  return gender === 'female'
    ? {
        voiceGender: 'female',
        gender: 'female',
        speakerGender: 'FEMALE',
        voiceId: 'km-KH-SreymomNeural',
        khmerVoiceId: 'km-KH-SreymomNeural',
        voice: 'km-KH-SreymomNeural',
        voiceLabel: 'ស្រីមុំ (Sreymom)',
        avatar: '👩',
        badgeColor: '#ec4899',
        defaultSpeaker: 'តួស្រី',
        defaultSpeakerId: 'spk_female',
      }
    : {
        voiceGender: 'male',
        gender: 'male',
        speakerGender: 'MALE',
        voiceId: 'km-KH-PisethNeural',
        khmerVoiceId: 'km-KH-PisethNeural',
        voice: 'km-KH-PisethNeural',
        voiceLabel: 'ពិសិដ្ឋ (Piseth)',
        avatar: '👨',
        badgeColor: '#3b82f6',
        defaultSpeaker: 'តួប្រុស',
        defaultSpeakerId: 'spk_male',
      };
}

/**
 * Parse a gender/subtitle CSV string into structured cues.
 * @param {string} csvText
 * @returns {{
 *   success: boolean,
 *   cues: Array<object>,
 *   hasKhmerText: boolean,
 *   hasAnyText: boolean,
 *   maxEndSec: number,
 *   summary: { total: number, femaleCount: number, maleCount: number, mixedCount: number, lowConfidenceCount: number },
 *   warnings: Array<string>,
 * }}
 */
function parseGenderCsvContent(csvText = '') {
  const warnings = [];
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) {
    return {
      success: false,
      cues: [],
      hasKhmerText: false,
      hasAnyText: false,
      maxEndSec: 0,
      summary: { total: 0, femaleCount: 0, maleCount: 0, mixedCount: 0, lowConfidenceCount: 0 },
      warnings: ['File CSV ទទេ ឬ មិនមាន header + ទិន្នន័យគ្រប់គ្រាន់ទេ!'],
    };
  }

  const headers = rows[0].map(normalizeHeaderKey);
  const colIdx = {
    cue: findColumnIndex(headers, ['cue', 'index', 'id', 'no', 'num', 'line']),
    part: findColumnIndex(headers, ['part', 'ep_5min', 'episode', 'ep', 'ep_id', 'episode_id', 'ep_label', 'episode_number', 'ep_num']),
    start: findColumnIndex(headers, ['start', 'start_time', 'start_sec', 'startsec', 'from']),
    end: findColumnIndex(headers, ['end', 'end_time', 'end_sec', 'endsec', 'to']),
    gender: findColumnIndex(headers, ['gender', 'boy_girl', 'gender_label', 'voice_gender', 'speaker_gender', 'sex']),
    voice: findColumnIndex(headers, ['voice', 'voice_id', 'khmer_voice_id', 'tts_voice']),
    confidence: findColumnIndex(headers, ['confidence', 'gender_confidence', 'conf']),
    medianF0: findColumnIndex(headers, ['median_f0_hz', 'f0_hz', 'pitch_hz', 'median_f0']),
    voicedFrames: findColumnIndex(headers, ['voiced_frames', 'frames']),
    speaker: findColumnIndex(headers, ['speaker', 'speaker_name', 'character', 'role']),
    khmerText: findColumnIndex(headers, ['khmer_text', 'khmer', 'khmertext', 'text_kh', 'khmer_translated_text', 'text', 'subtitle', 'dialogue']),
    chineseText: findColumnIndex(headers, ['chinese_text', 'zh_text', 'text_zh', 'original_text', 'source_text']),
    addressee: findColumnIndex(headers, ['addressee', 'listener', 'to_speaker', 'target', 'និយាយជាមួយ']),
    relationship: findColumnIndex(headers, ['relationship', 'relation', 'rel', 'relationship_type', 'ទំនាក់ទំនង']),
    pronoun: findColumnIndex(headers, ['pronoun', 'pronouns', 'pronoun_pair', 'សព្វនាម']),
    selfPronoun: findColumnIndex(headers, ['self_pronoun', 'self_pronoun_kh', 'self_kh', 'សព្វនាមខ្លួន']),
    addressPronoun: findColumnIndex(headers, ['address_pronoun', 'other_pronoun', 'address_pronoun_kh', 'other_kh', 'សព្វនាមដៃគូ']),
    skipTts: findColumnIndex(headers, ['skip_tts', 'skiptts', 'keep_original', 'keeporiginal', 'non_speech']),
  };

  if (colIdx.start === -1 || (colIdx.gender === -1 && colIdx.voice === -1)) {
    return {
      success: false,
      cues: [],
      hasKhmerText: false,
      hasAnyText: false,
      maxEndSec: 0,
      summary: { total: 0, femaleCount: 0, maleCount: 0, mixedCount: 0, lowConfidenceCount: 0 },
      warnings: ['Header CSV ត្រូវតែមានយ៉ាងតិច column "start" និង "gender" (ឬ "voice")!'],
    };
  }

  const cues = [];
  const summary = {
    total: 0,
    femaleCount: 0,
    maleCount: 0,
    mixedCount: 0,
    lowConfidenceCount: 0,
    pronounHintCount: 0,
    keepOriginalCount: 0,
    keepOriginalAutoMarkedCount: 0,
    mixedCueCount: 0,
  };
  const mixedCueIds = [];
  const distinctParts = new Set();
  let hasKhmerText = false;
  let hasAnyText = false;
  let maxEndSec = 0;

  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const readCell = (idx) => (idx >= 0 && idx < cells.length ? String(cells[idx] ?? '').trim() : '');

    const startRaw = readCell(colIdx.start);
    const endRaw = readCell(colIdx.end);
    const startSec = parseSrtTimestamp(startRaw);
    let endSec = endRaw ? parseSrtTimestamp(endRaw) : NaN;

    if (!Number.isFinite(startSec) || startSec < 0) {
      warnings.push(`Row ${r + 1} skipped: invalid start "${startRaw}".`);
      continue;
    }
    if (!Number.isFinite(endSec) || endSec <= startSec) {
      endSec = parseFloat((startSec + 1.5).toFixed(3));
    }

    const rawKhText = readCell(colIdx.khmerText);
    const tagFromText = extractLeadingGenderTag(rawKhText);
    const cleanText = tagFromText.text;
    const rawZhText = readCell(colIdx.chineseText);
    const nonSpeechSource = rawZhText || cleanText;
    const shortEnglishDialogueCue = isShortEnglishDialogueCue(nonSpeechSource);
    const rawSkipVal = readCell(colIdx.skipTts).toLowerCase();
    const explicitSkipMark = ['1', 'true', 'yes', 'y', 'skip', 'keep_original', 'keep', 'skipped_non_speech', 'non_speech'].includes(rawSkipVal);
    const nonSpeechLabel = shortEnglishDialogueCue ? '' : getNonSpeechLabel(nonSpeechSource);
    const keepOriginalAutoMarked = !shortEnglishDialogueCue && !explicitSkipMark && Boolean(nonSpeechLabel);
    const keepOriginal = !shortEnglishDialogueCue && (explicitSkipMark || Boolean(nonSpeechLabel));
    const mixedInfo = (!keepOriginal && !shortEnglishDialogueCue)
      ? detectMixedVocalizationCue(nonSpeechSource)
      : { isMixed: false };

    let { gender, isMixed, voiceId } = resolveCsvGenderAndVoice(
      readCell(colIdx.gender),
      readCell(colIdx.voice)
    );
    if (!gender && !isMixed && tagFromText.hasTag) {
      gender = tagFromText.gender;
      isMixed = tagFromText.isMixed;
      voiceId = tagFromText.khmerVoiceId;
    }

    const conf = parseCsvConfidence(readCell(colIdx.confidence));
    const medianF0Raw = readCell(colIdx.medianF0);
    const medianF0Hz = medianF0Raw && Number.isFinite(Number(medianF0Raw)) ? Number(medianF0Raw) : null;
    const voicedFramesRaw = readCell(colIdx.voicedFrames);
    const voicedFrames = voicedFramesRaw && Number.isFinite(Number(voicedFramesRaw)) ? Number(voicedFramesRaw) : null;
    const customSpeaker = readCell(colIdx.speaker);
    const addresseeRaw = readCell(colIdx.addressee);
    const addressee = addresseeRaw || null;
    const addresseeId = addressee ? buildCsvAddresseeId(addressee) : null;
    const relationshipType = normalizeCsvRelationshipType(readCell(colIdx.relationship));
    const pronounPair = parseCsvPronounPair(
      readCell(colIdx.pronoun),
      readCell(colIdx.selfPronoun),
      readCell(colIdx.addressPronoun)
    );
    const cueNumberRaw = readCell(colIdx.cue);
    const cueNumber = cueNumberRaw && Number.isFinite(Number(cueNumberRaw)) ? Number(cueNumberRaw) : cues.length + 1;

    summary.total += 1;
    if (gender === 'female') summary.femaleCount += 1;
    else if (gender === 'male') summary.maleCount += 1;
    if (isMixed) summary.mixedCount += 1;
    if (conf.level === 'low') summary.lowConfidenceCount += 1;
    if (addressee || relationshipType || pronounPair) summary.pronounHintCount += 1;
    if (keepOriginal) {
      summary.keepOriginalCount += 1;
      if (keepOriginalAutoMarked) summary.keepOriginalAutoMarkedCount += 1;
    }
    if (mixedInfo.isMixed) {
      summary.mixedCueCount += 1;
      mixedCueIds.push(cueNumber);
    }
    if (cleanText) {
      hasAnyText = true;
      if (isKhmerText(cleanText)) hasKhmerText = true;
    }
    if (endSec > maxEndSec) maxEndSec = endSec;

    const partValue = readCell(colIdx.part) || null;
    if (partValue) distinctParts.add(partValue.toLowerCase());

    cues.push({
      cueNumber,
      part: partValue,
      startSec,
      endSec,
      gender,
      isMixed,
      voiceId,
      confidenceLevel: conf.level,
      genderConfidence: conf.numeric,
      medianF0Hz,
      voicedFrames,
      speaker: customSpeaker || (gender === 'female' ? 'តួស្រី' : (gender === 'male' ? 'តួប្រុស' : '')),
      addressee,
      addresseeId,
      relationshipType,
      pronounPair,
      text: keepOriginal ? '' : cleanText,
      chineseText: rawZhText || (keepOriginal ? cleanText : ''),
      ...(keepOriginal ? {
        skipTts: true,
        keepOriginal: true,
        ttsStatus: 'skipped_non_speech',
        ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
        ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
      } : {}),
      ...(shortEnglishDialogueCue ? { skipTts: false, keepOriginal: false } : {}),
      ...(mixedInfo.isMixed ? { isMixedVocalization: true } : {}),
    });
  }

  if (cues.length === 0) {
    return {
      success: false,
      cues: [],
      hasKhmerText: false,
      hasAnyText: false,
      maxEndSec: 0,
      summary,
      warnings: warnings.length > 0 ? warnings : ['CSV parsing produced 0 valid rows.'],
    };
  }

  const { mergeSubtitleRuns, mergeSummary } = require('./subtitleRuns');
  const runs = mergeSubtitleRuns(cues, { importOnly: true });
  const report = mergeSummary(runs);
  if (report.message) warnings.push(report.message);
  return {
    success: true,
    cues: runs,
    mergedCount: report.mergedCount,
    mergedClips: report.mergedClips,
    hasKhmerText,
    hasAnyText,
    maxEndSec,
    distinctPartCount: distinctParts.size,
    keepOriginalCount: summary.keepOriginalCount,
    keepOriginalAutoMarkedCount: summary.keepOriginalAutoMarkedCount,
    mixedCueCount: summary.mixedCueCount,
    mixedCueIds,
    summary,
    warnings,
  };
}

/**
 * Detect whether a parsed CSV spans multiple episodes (full-series CSV) rather than a single episode.
 * @param {object} parsedCsv
 * @param {number} [singleEpisodeDurationSec=300]
 * @returns {boolean}
 */
function isMultiEpisodeGenderCsv(parsedCsv, singleEpisodeDurationSec = 300) {
  if (!parsedCsv || !parsedCsv.success || !Array.isArray(parsedCsv.cues) || parsedCsv.cues.length === 0) {
    return false;
  }
  if (Number(parsedCsv.distinctPartCount || 0) > 1) return true;
  const thresholdSec = Math.max(60, Number(singleEpisodeDurationSec) || 300) + 30;
  return Number(parsedCsv.maxEndSec || 0) > thresholdSec;
}

function extractEpisodeNumberFromPart(partValue = '') {
  const raw = String(partValue || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  // Explicit 0-based "part00" / "part_00"
  const partMatch = lower.match(/^part[\s_-]*0*(\d+)$/);
  if (partMatch) {
    return { num: parseInt(partMatch[1], 10), isPartPrefix: true, rawLower: lower };
  }
  // Explicit "ep01", "ep_58", "episode 58", "ភាគ58", or bare number "58"
  const epMatch = lower.match(/^(?:ep|episode|ភាគ|第)?[\s_-]*0*(\d+)(?:集)?$/);
  if (epMatch) {
    return { num: parseInt(epMatch[1], 10), isPartPrefix: false, rawLower: lower };
  }
  // Trailing episode number like "series_ep_58" or "movie_EP58"
  const trailingEpMatch = lower.match(/(?:^|[\s_-])(?:ep|episode)[\s_-]*0*(\d+)$/);
  if (trailingEpMatch) {
    return { num: parseInt(trailingEpMatch[1], 10), isPartPrefix: false, rawLower: lower };
  }
  return null;
}

function buildRangeLookup(episodeRanges = []) {
  const byId = new Map();
  const byNum = new Map();
  for (const range of episodeRanges) {
    if (!range) continue;
    const idKey = String(range.episodeId || '').trim().toLowerCase();
    if (idKey) byId.set(idKey, range);
    const num = Number(range.episodeNumber);
    if (Number.isFinite(num) && num >= 0) {
      byNum.set(num, range);
    }
  }
  return { byId, byNum };
}

function resolveRangeForPart(partValue, lookup, hasZeroBasedPart) {
  const raw = String(partValue || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lookup.byId.has(lower)) return lookup.byId.get(lower);

  const parsed = extractEpisodeNumberFromPart(raw);
  if (!parsed) return null;
  const adjustedNum = (parsed.isPartPrefix && hasZeroBasedPart && !lookup.byNum.has(0))
    ? parsed.num + 1
    : parsed.num;
  if (lookup.byNum.has(adjustedNum)) return lookup.byNum.get(adjustedNum);
  const epIdCandidate = `ep_${adjustedNum}`;
  if (lookup.byId.has(epIdCandidate)) return lookup.byId.get(epIdCandidate);
  return null;
}

function shouldUsePartBasedSplitting(cues = [], episodeRanges = []) {
  const cuesWithPart = cues.filter((c) => Boolean(c && c.part));
  if (cuesWithPart.length === 0) return false;

  const lookup = buildRangeLookup(episodeRanges);
  const hasZeroBasedPart = cuesWithPart.some((c) => {
    const p = extractEpisodeNumberFromPart(c.part);
    return Boolean(p && p.isPartPrefix && p.num === 0);
  });

  // Group cues by matched episode range in appearance order
  const partStats = new Map();
  let matchedCueCount = 0;
  for (const cue of cuesWithPart) {
    const range = resolveRangeForPart(cue.part, lookup, hasZeroBasedPart);
    if (!range) continue;
    matchedCueCount += 1;
    const key = String(range.episodeId);
    const prev = partStats.get(key) || {
      range,
      minStart: Infinity,
      maxEnd: -Infinity,
      count: 0,
    };
    if (cue.startSec < prev.minStart) prev.minStart = cue.startSec;
    if (cue.endSec > prev.maxEnd) prev.maxEnd = cue.endSec;
    prev.count += 1;
    partStats.set(key, prev);
  }

  if (matchedCueCount === 0) return false;

  // Detect whether timestamps are episode-local (reset per part or near 0 for later episodes)
  let prevMaxEnd = -Infinity;
  let hasTimestampReset = false;
  let hasLocalLaterEpisode = false;
  for (const stat of partStats.values()) {
    if (prevMaxEnd > 10 && stat.minStart < prevMaxEnd - 5) {
      hasTimestampReset = true;
    }
    const rStart = Number(stat.range.startSec) || 0;
    const rDur = Math.max(1, Number(stat.range.durationSec) || ((Number(stat.range.endSec) || 300) - rStart));
    if (rStart > 10 && stat.minStart < rStart - 5 && stat.maxEnd <= rDur + 15) {
      hasLocalLaterEpisode = true;
    }
    if (stat.maxEnd > prevMaxEnd) prevMaxEnd = stat.maxEnd;
  }

  return hasTimestampReset || hasLocalLaterEpisode;
}

/**
 * Split full-movie or per-episode CSV cues across episode ranges.
 * - Supports per-episode `part`/`episode` routing when timestamps are episode-local (00:00:00 per part).
 * - Supports continuous full-movie timeline splitting across [startSec, endSec] ranges with shift to 00:00:00.
 * - Supports single-episode local mode when targeting 1 episode with local timestamps.
 * - Annotates empty slices with `unmatchedReasonCode` and `unmatchedReason` for honest reporting.
 */
function splitCsvCuesAcrossEpisodes(cues = [], episodeRanges = []) {
  if (!Array.isArray(cues) || cues.length === 0 || !Array.isArray(episodeRanges) || episodeRanges.length === 0) {
    return [];
  }

  const maxCueEnd = cues.reduce((m, c) => Math.max(m, Number(c.endSec) || 0), 0);
  const minCueStart = cues.reduce((m, c) => Math.min(m, Number(c.startSec) || 0), Infinity);

  if (shouldUsePartBasedSplitting(cues, episodeRanges)) {
    const lookup = buildRangeLookup(episodeRanges);
    const hasZeroBasedPart = cues.some((c) => {
      const p = extractEpisodeNumberFromPart(c.part);
      return Boolean(p && p.isPartPrefix && p.num === 0);
    });
    const cuesByEpId = new Map();
    for (const cue of cues) {
      const range = resolveRangeForPart(cue.part, lookup, hasZeroBasedPart);
      if (!range) continue;
      const key = String(range.episodeId);
      if (!cuesByEpId.has(key)) cuesByEpId.set(key, []);
      cuesByEpId.get(key).push(cue);
    }

    return episodeRanges.map((range) => {
      const epDur = Math.max(1, Number(range.durationSec) || ((Number(range.endSec) || 300) - (Number(range.startSec) || 0)));
      const matched = (cuesByEpId.get(String(range.episodeId)) || []).map((cue) => {
        const relStart = parseFloat(Math.max(0, cue.startSec).toFixed(3));
        const relEnd = parseFloat(Math.max(relStart + 0.1, Math.min(epDur + 15, cue.endSec)).toFixed(3));
        return {
          ...cue,
          startSec: relStart,
          endSec: relEnd,
        };
      });

      const epLabel = range.episodeNumber ? `EP${range.episodeNumber}` : String(range.episodeId);
      return {
        episodeId: range.episodeId,
        episodeNumber: range.episodeNumber,
        startSec: Number((Number(range.startSec) || 0).toFixed(3)),
        endSec: Number((Number(range.endSec) || epDur).toFixed(3)),
        durationSec: Number(epDur.toFixed(3)),
        cueCount: matched.length,
        cues: matched,
        splitMode: 'by_part',
        ...(matched.length === 0
          ? {
              unmatchedReasonCode: 'no_matching_part',
              unmatchedReason: `No CSV rows matched ${epLabel} (part/episode column had no entries for ${epLabel}).`,
            }
          : {}),
      };
    });
  }

  const firstRangeStart = Number(episodeRanges[0].startSec || 0);
  const totalSelectedDuration = episodeRanges.reduce((sum, r) => {
    const dur = Math.max(1, Number(r.durationSec) || ((Number(r.endSec) || 300) - (Number(r.startSec) || 0)));
    return sum + dur;
  }, 0);

  const singleLocalMode =
    episodeRanges.length === 1 &&
    firstRangeStart > 10 &&
    maxCueEnd <= (Number(episodeRanges[0].durationSec) || 300) + 15;

  // When a subset starting after EP1 (e.g. EP58..EP150) is targeted with a continuous CSV
  // starting near 00:00:00 whose total span fits the selected episodes, rebase the selected
  // ranges sequentially from 00:00:00 so 00:00:00 maps to the first selected episode (EP58).
  const subsetLocalMode =
    !singleLocalMode &&
    episodeRanges.length > 1 &&
    firstRangeStart > 10 &&
    minCueStart < Math.min(30, firstRangeStart - 10) &&
    maxCueEnd <= totalSelectedDuration + 30;

  let rebasedCursor = 0;
  return episodeRanges.map((range) => {
    const epDur = Math.max(1, Number(range.durationSec) || ((Number(range.endSec) || 300) - (Number(range.startSec) || 0)));
    let rangeStart;
    let rangeEnd;
    if (singleLocalMode) {
      rangeStart = 0;
      rangeEnd = epDur + 15;
    } else if (subsetLocalMode) {
      rangeStart = rebasedCursor;
      rangeEnd = rebasedCursor + epDur;
      rebasedCursor = rangeEnd;
    } else {
      rangeStart = Number(range.startSec) || 0;
      rangeEnd = Number(range.endSec) > rangeStart ? Number(range.endSec) : rangeStart + epDur;
    }

    const epCues = [];
    for (const cue of cues) {
      const overlapStart = Math.max(cue.startSec, rangeStart);
      const overlapEnd = Math.min(cue.endSec, rangeEnd);
      if (overlapEnd - overlapStart < 0.08) continue;

      const relStart = parseFloat(Math.max(0, cue.startSec - rangeStart).toFixed(3));
      const relEnd = parseFloat(Math.min(epDur, Math.max(0, cue.endSec - rangeStart)).toFixed(3));
      if (relStart >= epDur - 0.08 || relEnd - relStart < 0.08) continue;
      epCues.push({
        ...cue,
        startSec: relStart,
        endSec: relEnd,
      });
    }

    let unmatchedReasonCode = null;
    let unmatchedReason = null;
    if (epCues.length === 0) {
      const rangeLabel = `${formatSrtTimestamp(rangeStart)}–${formatSrtTimestamp(rangeEnd)}`;
      if (maxCueEnd < rangeStart) {
        unmatchedReasonCode = 'csv_ended_before_episode';
        unmatchedReason = `CSV timeline ends at ${formatSrtTimestamp(maxCueEnd)}, before episode range ${rangeLabel}.`;
      } else if (minCueStart > rangeEnd) {
        unmatchedReasonCode = 'csv_starts_after_episode';
        unmatchedReason = `CSV timeline starts at ${formatSrtTimestamp(minCueStart)}, after episode range ${rangeLabel}.`;
      } else {
        unmatchedReasonCode = 'no_cues_in_time_range';
        unmatchedReason = `No CSV cues fall within episode time range ${rangeLabel}.`;
      }
    }

    return {
      episodeId: range.episodeId,
      episodeNumber: range.episodeNumber,
      startSec: Number(rangeStart.toFixed(3)),
      endSec: Number(rangeEnd.toFixed(3)),
      durationSec: Number(epDur.toFixed(3)),
      cueCount: epCues.length,
      cues: epCues,
      splitMode: singleLocalMode ? 'single_local' : (subsetLocalMode ? 'subset_local' : 'timeline'),
      ...(unmatchedReasonCode ? { unmatchedReasonCode, unmatchedReason } : {}),
    };
  });
}

function buildSegmentPatchFromCsvCue(cue, defaultGender = 'male') {
  const fallbackGender = String(defaultGender || 'male').toLowerCase() === 'female' ? 'female' : 'male';
  const resolvedGender = cue.gender === 'female' || cue.gender === 'male' ? cue.gender : fallbackGender;
  const meta = buildCsvVoiceMeta(resolvedGender);
  const isUncertain = Boolean(cue.isMixed || cue.confidenceLevel === 'low' || !cue.gender);
  const speakerName = cue.speaker || meta.defaultSpeaker;
  const speakerId = cue.speaker && cue.speaker !== meta.defaultSpeaker
    ? `spk_csv_${String(cue.speaker).toLowerCase().replace(/[^a-z0-9\u1780-\u17ff]+/g, '_')}`
    : meta.defaultSpeakerId;

  return {
    voiceGender: meta.voiceGender,
    gender: meta.gender,
    speakerGender: meta.speakerGender,
    voiceId: meta.voiceId,
    khmerVoiceId: meta.khmerVoiceId,
    voice: meta.voice,
    voiceLabel: meta.voiceLabel,
    avatar: meta.avatar,
    badgeColor: meta.badgeColor,
    speaker: speakerName,
    speakerName,
    speakerId,
    voiceAssignmentSource: 'csv_gender_import',
    speakerSource: 'csv_gender_import',
    genderConfidence: cue.genderConfidence,
    csvConfidenceLevel: cue.confidenceLevel || 'medium',
    ...(cue.medianF0Hz !== null ? { medianF0Hz: cue.medianF0Hz } : {}),
    speakerStatus: isUncertain ? 'review_needed' : 'verified',
    speakerVerified: !isUncertain,
    unverifiedSpeaker: isUncertain,
    ...(cue.isMixed ? { hasMultipleSpeakers: true } : {}),
    ...(cue.addressee ? { addressee: cue.addressee, addresseeId: cue.addresseeId || buildCsvAddresseeId(cue.addressee) } : {}),
    ...(cue.relationshipType ? { relationshipType: cue.relationshipType } : {}),
    ...(cue.pronounPair && (cue.pronounPair.self || cue.pronounPair.other)
      ? { pronounPair: { self: cue.pronounPair.self || '', other: cue.pronounPair.other || '' } }
      : {}),
  };
}

function normalizeZhForCueMatch(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

function findBestMatchingCsvCue(seg, sliceCues, usedIndices) {
  const hasSourceBounds =
    Number.isFinite(Number(seg.sourceStartSec)) &&
    Number.isFinite(Number(seg.sourceEndSec)) &&
    Number(seg.sourceEndSec) > Number(seg.sourceStartSec);
  const segStart = hasSourceBounds ? Number(seg.sourceStartSec) : Number(seg.startSec ?? 0);
  const segEnd = hasSourceBounds ? Number(seg.sourceEndSec) : Number(seg.endSec ?? (segStart + 1.5));
  const segDur = Math.max(0.1, segEnd - segStart);
  const segMid = (segStart + segEnd) / 2;

  const segZhNorm = normalizeZhForCueMatch(
    seg.originalChineseText || seg.chineseText || seg.textZh || seg.originalText || ''
  );

  // Pass 1: If both segment and CSV/SRT cue carry Chinese source text, prefer exact normalized Chinese match
  // within a generous local window (±12s) so auto-fit or slight split drift never causes an off-by-one cue mismatch.
  if (segZhNorm) {
    let bestZhIdx = -1;
    let bestZhScore = -Infinity;
    for (let i = 0; i < sliceCues.length; i++) {
      const cue = sliceCues[i];
      const cueZhNorm = normalizeZhForCueMatch(
        cue.chineseText || cue.originalChineseText || cue.textZh || ''
      );
      if (!cueZhNorm || cueZhNorm !== segZhNorm) continue;
      const startDiff = Math.abs(segStart - Number(cue.startSec || 0));
      if (startDiff > 12) continue;
      const unusedBonus = usedIndices.has(i) ? -5 : 2;
      const score = 100 - startDiff + unusedBonus;
      if (score > bestZhScore) {
        bestZhScore = score;
        bestZhIdx = i;
      }
    }
    if (bestZhIdx !== -1) return bestZhIdx;
  }

  let bestIdx = -1;
  let bestScore = -Infinity;

  for (let i = 0; i < sliceCues.length; i++) {
    const cue = sliceCues[i];
    const overlap = Math.min(segEnd, cue.endSec) - Math.max(segStart, cue.startSec);
    const startDiff = Math.abs(segStart - cue.startSec);
    const midDiff = Math.abs(segMid - ((cue.startSec + cue.endSec) / 2));

    if (overlap < 0.08 && startDiff > 0.65 && midDiff > 0.65) continue;

    const overlapRatio = Math.max(0, overlap) / Math.max(segDur, cue.endSec - cue.startSec, 0.1);
    const unusedBonus = usedIndices.has(i) ? -0.15 : 0.1;
    const score = overlapRatio * 2.0 - startDiff * 0.6 - midDiff * 0.4 + unusedBonus;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  return bestIdx;
}

function getExistingSegmentKhmerText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(
    seg.khmerText || seg.khmerTranslatedText || seg.khmer || seg.textKh || seg.khmer_dialogue || ''
  ).trim();
}

function buildAudioInvalidationPatch(seg, { voiceChanged = false } = {}) {
  const hadAudio = Boolean(
    seg && (seg.audioUrl || seg.audioPath || seg.audioFile || seg.audioGenerated)
  );
  return {
    audioOutdated: true,
    audioGenerated: false,
    ttsStatus: hadAudio
      ? 'outdated'
      : (seg?.ttsStatus === 'skipped_non_speech' ? 'pending' : (seg?.ttsStatus || 'pending')),
    status: 'translated',
    audioUrl: null,
    audioPath: null,
    audioFile: null,
    audioFileName: null,
    rawAudioPath: null,
    rawAudioFile: null,
    textHash: null,
    audioSignature: null,
    voiceAudioVariants: null,
    deliveryVariants: null,
    ...(voiceChanged ? { userOverridden: false, voiceOverride: null } : {}),
  };
}

function clearStaleNonSpeechStateForDialogue(seg, sourceText) {
  if (!isShortEnglishDialogueCue(sourceText)) return seg;
  const hasKhmerText = Boolean(String(
    seg?.khmerTranslatedText || seg?.khmerText || seg?.khmer || seg?.textKh || ''
  ).trim());
  return {
    ...seg,
    skipTts: false,
    skipTTS: false,
    keepOriginal: false,
    ...(seg.ttsStatus === 'skipped_non_speech' ? { ttsStatus: 'pending' } : {}),
    ...(seg.translationStatus === 'skipped_non_speech'
      ? { translationStatus: hasKhmerText ? 'translated' : 'review_needed' }
      : {}),
    ...(seg.status === 'skipped_non_speech'
      ? { status: hasKhmerText ? 'translated' : 'review_needed' }
      : {}),
  };
}

function applyKhmerTextReplacement(seg, nextKhmer) {
  const cleaned = String(nextKhmer || '').trim();
  const next = {
    ...seg,
    // Clear and overwrite ALL Khmer text fields so old text cannot survive
    khmerTranslatedText: cleaned,
    khmerText: cleaned,
    khmer: cleaned,
    textKh: cleaned,
    khmer_dialogue: cleaned,
    manualTextOverride: false,
    translationStatus: 'translated',
    status: seg?.audioUrl && !seg?.audioOutdated ? seg.status : 'translated',
  };
  delete next.originalKhmerText;
  delete next.compactReviewedText;
  delete next.compactReviewedSource;
  delete next.compactReviewVersion;
  return next;
}

/**
 * Apply a sliced CSV cue array to an episode:
 * - Explicit upload/import REPLACES Khmer text when CSV includes `khmer_text` (clearing all Khmer aliases first).
 * - Applies boy/girl gender + voice from CSV in the same pass.
 * - Invalidates old generated voice ONLY for clips whose Khmer text OR voice actually changed;
 *   unchanged clips keep their existing voice.
 * - If existing segments match (>= 50% matched by timestamp), updates matched clips in-place
 *   (preserving segment IDs, Chinese source text, and unchanged voices).
 * - Otherwise (empty episode or non-matching script) when CSV includes text, creates canonical Khmer segments.
 */
function applyGenderCsvSliceToSegments(existingSegments = [], sliceCues = [], defaultGender = 'male') {
  const hasExisting = Array.isArray(existingSegments) && existingSegments.length > 0;
  const csvHasText = sliceCues.some((c) => Boolean(c.text));

  if (hasExisting) {
    const usedIndices = new Set();
    const matches = existingSegments.map((seg) => {
      const idx = findBestMatchingCsvCue(seg, sliceCues, usedIndices);
      if (idx !== -1) usedIndices.add(idx);
      return idx;
    });
    const matchedCount = matches.filter((idx) => idx !== -1).length;
    const minRequired = Math.max(1, Math.ceil(existingSegments.length * 0.5));

    if (matchedCount >= minRequired || !csvHasText) {
      let textReplacedCount = 0;
      let voiceChangedCount = 0;
      let audioInvalidatedCount = 0;
      let femaleCount = 0;
      let maleCount = 0;
      let lowConfidenceCount = 0;
      let mixedCount = 0;
      let keepOriginalCount = 0;
      let keepOriginalAutoMarkedCount = 0;
      let mixedCueCount = 0;
      const mixedCueIds = [];

      const updatedSegments = existingSegments.map((seg, idx) => {
        const matchIdx = matches[idx];
        if (matchIdx === -1) return { ...seg };
        const cue = sliceCues[matchIdx];
        const patch = buildSegmentPatchFromCsvCue(cue, defaultGender);

        if (patch.voiceGender === 'female') femaleCount += 1;
        else maleCount += 1;
        if (cue.confidenceLevel === 'low') lowConfidenceCount += 1;
        if (cue.isMixed) mixedCount += 1;

        const prevVoice = String(seg.voiceId || seg.khmerVoiceId || seg.voice || '').trim();
        const voiceChanged = Boolean(prevVoice && prevVoice !== patch.voiceId);
        if (voiceChanged) voiceChangedCount += 1;

        const existingKh = getExistingSegmentKhmerText(seg);
        const sourceText = cue.chineseText || cue.originalChineseText ||
          seg.originalChineseText || seg.chineseText || cue.text || '';
        const shortEnglishDialogueCue = isShortEnglishDialogueCue(sourceText);
        const nonSpeechLabel = shortEnglishDialogueCue ? '' : getNonSpeechLabel(sourceText);
        const explicitSkip = cue.keepOriginal === true || cue.skipTts === true;
        const keepOriginalAutoMarked = !shortEnglishDialogueCue && (
          (!explicitSkip && Boolean(nonSpeechLabel)) || cue.keepOriginalAutoMarked === true
        );
        const keepOriginal = !shortEnglishDialogueCue && (explicitSkip || Boolean(nonSpeechLabel));
        if (keepOriginal) {
          keepOriginalCount += 1;
          if (keepOriginalAutoMarked) keepOriginalAutoMarkedCount += 1;
        } else if (!shortEnglishDialogueCue && detectMixedVocalizationCue(sourceText).isMixed) {
          mixedCueCount += 1;
          mixedCueIds.push(seg.id ?? seg.segmentId ?? cue.cueNumber ?? (idx + 1));
        }
        const nextKh = keepOriginal ? '' : String(cue.text || '').trim();
        const textChanged = Boolean(nextKh && existingKh !== nextKh);
        if (textChanged) textReplacedCount += 1;

        let working = keepOriginal
          ? {
              ...seg,
              khmerTranslatedText: '',
              khmerText: '',
              khmer: '',
              textKh: '',
              khmer_dialogue: '',
              skipTts: true,
              keepOriginal: true,
              ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
              ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
              translationStatus: 'skipped_non_speech',
              ttsStatus: 'skipped_non_speech',
              status: 'skipped_non_speech',
            }
          : (nextKh ? applyKhmerTextReplacement(seg, nextKh) : { ...seg });
        if (!keepOriginal) {
          working = clearStaleNonSpeechStateForDialogue(working, sourceText);
        }

        const shouldInvalidateAudio = Boolean(textChanged || voiceChanged || keepOriginal);
        if (shouldInvalidateAudio) {
          audioInvalidatedCount += 1;
          working = {
            ...working,
            ...patch,
            ...buildAudioInvalidationPatch(seg, { voiceChanged }),
            ...(keepOriginal ? {
              skipTts: true,
              keepOriginal: true,
              ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
              ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
              translationStatus: 'skipped_non_speech',
              ttsStatus: 'skipped_non_speech',
              status: 'skipped_non_speech',
            } : {}),
          };
        } else {
          working = {
            ...working,
            ...patch,
          };
        }

        const nextZh = String(cue.chineseText || '').trim();
        if (nextZh) {
          working = {
            ...working,
            originalChineseText: nextZh,
            chineseText: nextZh,
            originalText: nextZh,
            original: nextZh,
            textZh: nextZh,
          };
        }

        return {
          ...working,
          reviewNeeded: patch.unverifiedSpeaker ? true : Boolean(seg.reviewNeeded),
        };
      });

      return {
        mode: 'matched_existing',
        segments: updatedSegments,
        matchedCount,
        replacedCount: textReplacedCount,
        textReplacedCount,
        voiceChangedCount,
        audioInvalidatedCount,
        femaleCount,
        maleCount,
        lowConfidenceCount,
        mixedCount,
        keepOriginalCount,
        keepOriginalAutoMarkedCount,
        mixedCueCount,
        mixedCueIds,
      };
    }
  }

  // Create canonical segments directly from CSV (0 Gemini API)
  const sliceHasKhmer = sliceCues.some((c) => isKhmerText(c.text));
  const rawCanonical = sliceCues
    .filter((c) => Boolean(c.text || c.chineseText))
    .map((cue, idx) => {
      const patch = buildSegmentPatchFromCsvCue(cue, defaultGender);
      const text = cue.text || cue.chineseText;
      const sourceText = cue.chineseText || cue.originalChineseText || text;
      const shortEnglishDialogueCue = isShortEnglishDialogueCue(sourceText);
      const nonSpeechLabel = shortEnglishDialogueCue ? '' : getNonSpeechLabel(sourceText);
      const explicitSkip = cue.keepOriginal === true || cue.skipTts === true;
      const keepOriginalAutoMarked = !shortEnglishDialogueCue && (
        (!explicitSkip && Boolean(nonSpeechLabel)) || cue.keepOriginalAutoMarked === true
      );
      const keepOriginal = !shortEnglishDialogueCue && (explicitSkip || Boolean(nonSpeechLabel));
      const isKm = !keepOriginal && (isKhmerText(text) || sliceHasKhmer);
      const canonical = createCanonicalSegment(
        {
          startSec: cue.startSec,
          endSec: cue.endSec,
          ...(isKm
            ? {
                khmerTranslatedText: text,
                khmerText: text,
                khmer: text,
                textKh: text,
                khmer_dialogue: text,
                originalChineseText: cue.chineseText || text,
                chineseText: cue.chineseText || text,
                text,
                translationStatus: 'translated',
                status: 'translated',
              }
            : {
                originalChineseText: sourceText,
                chineseText: sourceText,
                text,
                translationStatus: 'imported',
                status: 'imported',
              }),
          source: 'external_csv',
          ...(keepOriginal ? {
            skipTts: true,
            keepOriginal: true,
            ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
            ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
            ttsStatus: 'skipped_non_speech',
            translationStatus: 'skipped_non_speech',
            status: 'skipped_non_speech',
          } : {}),
          ...(shortEnglishDialogueCue ? { skipTts: false, keepOriginal: false } : {}),
          ...patch,
          reviewNeeded: patch.unverifiedSpeaker,
        },
        idx,
        GENERATION_MODES.FAST_OCR
      );
      return {
        ...canonical,
        ...(keepOriginal ? {
          skipTts: true,
          keepOriginal: true,
          ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
          ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
          ttsStatus: 'skipped_non_speech',
          translationStatus: 'skipped_non_speech',
          status: 'skipped_non_speech',
        } : {}),
        ...(shortEnglishDialogueCue ? { skipTts: false, keepOriginal: false } : {}),
      };
    });

  const deduped = deduplicateFastOcrCues(rawCanonical, defaultGender).map((seg) => {
    const kmText = getExistingSegmentKhmerText(seg);
    return {
      ...seg,
      ...(seg.keepOriginal ? {
        khmerTranslatedText: '',
        khmerText: '',
        khmer: '',
        textKh: '',
        khmer_dialogue: '',
        ttsStatus: 'skipped_non_speech',
        translationStatus: 'skipped_non_speech',
        status: 'skipped_non_speech',
      } : (kmText ? { khmerTranslatedText: kmText, khmerText: kmText, khmer: kmText, textKh: kmText, khmer_dialogue: kmText } : {})),
      manualTextOverride: false,
      audioOutdated: true,
      audioGenerated: false,
      audioUrl: null,
      audioPath: null,
      audioFile: null,
    };
  });

  const femaleCount = deduped.filter((s) => s.voiceGender === 'female').length;
  const maleCount = deduped.length - femaleCount;
  const lowConfidenceCount = deduped.filter((s) => s.csvConfidenceLevel === 'low').length;
  const mixedCount = deduped.filter((s) => s.hasMultipleSpeakers).length;
  const keepOriginalCount = deduped.filter((s) => s.keepOriginal === true).length;
  const keepOriginalAutoMarkedCount = deduped.filter((s) => s.keepOriginal === true && s.keepOriginalAutoMarked === true).length;
  const mixedCueIds = [];
  for (let i = 0; i < deduped.length; i++) {
    const s = deduped[i];
    if (s.keepOriginal === true) continue;
    const src = s.originalChineseText || s.chineseText || s.text || '';
    if (!isShortEnglishDialogueCue(src) && detectMixedVocalizationCue(src).isMixed) {
      mixedCueIds.push(s.id ?? s.segmentId ?? (i + 1));
    }
  }
  const mixedCueCount = mixedCueIds.length;

  return {
    mode: 'imported_full',
    segments: deduped,
    matchedCount: deduped.length,
    replacedCount: deduped.length,
    textReplacedCount: deduped.length,
    voiceChangedCount: deduped.length,
    audioInvalidatedCount: deduped.length,
    femaleCount,
    maleCount,
    lowConfidenceCount,
    mixedCount,
    keepOriginalCount,
    keepOriginalAutoMarkedCount,
    mixedCueCount,
    mixedCueIds,
  };
}

/**
 * Apply uploaded Khmer SRT segments onto an episode's existing segments (explicit REPLACE):
 * - If existing segments match by timestamp (>= 50%), replaces ALL Khmer text fields in-place
 *   while preserving original Chinese text and segment IDs.
 * - Invalidates old voice ONLY for clips whose Khmer text or explicit SRT gender tag changed;
 *   clips whose text and voice did NOT change keep their existing voice.
 * - Otherwise replaces the full segments list cleanly with all Khmer aliases aligned.
 */
function applySrtSegmentsToExisting(existingSegments = [], incomingSegments = [], { isKhmerDirect = true } = {}) {
  const hasExisting = Array.isArray(existingSegments) && existingSegments.length > 0;
  const incomingList = Array.isArray(incomingSegments) ? incomingSegments : [];

  if (hasExisting && isKhmerDirect && incomingList.length > 0) {
    const usedIndices = new Set();
    const matches = existingSegments.map((seg) => {
      const idx = findBestMatchingCsvCue(seg, incomingList, usedIndices);
      if (idx !== -1) usedIndices.add(idx);
      return idx;
    });
    const matchedCount = matches.filter((idx) => idx !== -1).length;
    const minRequired = Math.max(1, Math.ceil(existingSegments.length * 0.5));

    if (matchedCount >= minRequired) {
      let textReplacedCount = 0;
      let voiceChangedCount = 0;
      let audioInvalidatedCount = 0;
      let keepOriginalCount = 0;
      let keepOriginalAutoMarkedCount = 0;
      let mixedCueCount = 0;
      const mixedCueIds = [];

      const updatedSegments = existingSegments.map((seg, idx) => {
        const matchIdx = matches[idx];
        if (matchIdx === -1) return { ...seg };
        const incoming = incomingList[matchIdx];
        const existingKh = getExistingSegmentKhmerText(seg);
        const sourceText = incoming.originalChineseText || incoming.chineseText ||
          seg.originalChineseText || seg.chineseText || incoming.text || '';
        const shortEnglishDialogueCue = isShortEnglishDialogueCue(sourceText);
        const nonSpeechLabel = shortEnglishDialogueCue ? '' : getNonSpeechLabel(sourceText);
        const explicitSkip = incoming.keepOriginal === true || incoming.skipTts === true;
        const keepOriginalAutoMarked = !shortEnglishDialogueCue && (
          (!explicitSkip && Boolean(nonSpeechLabel)) || incoming.keepOriginalAutoMarked === true
        );
        const keepOriginal = !shortEnglishDialogueCue && (explicitSkip || Boolean(nonSpeechLabel));
        if (keepOriginal) {
          keepOriginalCount += 1;
          if (keepOriginalAutoMarked) keepOriginalAutoMarkedCount += 1;
        } else if (!shortEnglishDialogueCue && detectMixedVocalizationCue(sourceText).isMixed) {
          mixedCueCount += 1;
          mixedCueIds.push(seg.id ?? seg.segmentId ?? (idx + 1));
        }
        const nextKh = keepOriginal ? '' : (getExistingSegmentKhmerText(incoming) || String(incoming.text || '').trim());
        const textChanged = Boolean(nextKh && existingKh !== nextKh);
        if (textChanged) textReplacedCount += 1;

        const hasSrtGenderTag = incoming.voiceAssignmentSource === 'srt_gender_tag' &&
          (incoming.voiceGender === 'female' || incoming.voiceGender === 'male');
        const tagVoicePatch = hasSrtGenderTag
          ? {
              voiceGender: incoming.voiceGender,
              gender: incoming.gender || incoming.voiceGender,
              speakerGender: incoming.speakerGender || incoming.voiceGender.toUpperCase(),
              voiceId: incoming.voiceId || incoming.khmerVoiceId,
              khmerVoiceId: incoming.khmerVoiceId || incoming.voiceId,
              voice: incoming.voice || incoming.voiceId || incoming.khmerVoiceId,
              speaker: incoming.speaker || seg.speaker,
              speakerName: incoming.speakerName || incoming.speaker || seg.speakerName,
              speakerId: incoming.speakerId || seg.speakerId,
              voiceAssignmentSource: 'srt_gender_tag',
              speakerSource: 'srt_gender_tag',
              speakerStatus: 'verified',
              speakerVerified: true,
              unverifiedSpeaker: false,
            }
          : {};

        const prevVoice = String(seg.voiceId || seg.khmerVoiceId || seg.voice || '').trim();
        const nextVoice = tagVoicePatch.voiceId ? String(tagVoicePatch.voiceId).trim() : prevVoice;
        const voiceChanged = Boolean(hasSrtGenderTag && prevVoice && nextVoice && prevVoice !== nextVoice);
        if (voiceChanged) voiceChangedCount += 1;

        let working = keepOriginal
          ? {
              ...seg,
              khmerTranslatedText: '',
              khmerText: '',
              khmer: '',
              textKh: '',
              khmer_dialogue: '',
              skipTts: true,
              keepOriginal: true,
              ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
              ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
              translationStatus: 'skipped_non_speech',
              ttsStatus: 'skipped_non_speech',
              status: 'skipped_non_speech',
            }
          : (nextKh ? applyKhmerTextReplacement(seg, nextKh) : { ...seg });
        if (!keepOriginal) {
          working = clearStaleNonSpeechStateForDialogue(working, sourceText);
        }
        working = { ...working, ...tagVoicePatch };

        const shouldInvalidateAudio = Boolean(textChanged || voiceChanged || keepOriginal);
        if (shouldInvalidateAudio) {
          audioInvalidatedCount += 1;
          working = {
            ...working,
            ...buildAudioInvalidationPatch(seg, { voiceChanged }),
            ...(keepOriginal ? {
              skipTts: true,
              keepOriginal: true,
              ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
              ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
              translationStatus: 'skipped_non_speech',
              ttsStatus: 'skipped_non_speech',
              status: 'skipped_non_speech',
            } : {}),
          };
        }

        return working;
      });

      return {
        mode: 'matched_existing',
        segments: updatedSegments,
        matchedCount,
        replacedCount: textReplacedCount,
        textReplacedCount,
        voiceChangedCount,
        audioInvalidatedCount,
        keepOriginalCount,
        keepOriginalAutoMarkedCount,
        mixedCueCount,
        mixedCueIds,
      };
    }
  }

  // Full replacement (empty episode or non-matching timeline)
  let keepOriginalCount = 0;
  let keepOriginalAutoMarkedCount = 0;
  let mixedCueCount = 0;
  const mixedCueIds = [];
  const replacedSegments = incomingList.map((seg, idx) => {
    const sourceText = seg.originalChineseText || seg.chineseText || seg.text || '';
    const shortEnglishDialogueCue = isShortEnglishDialogueCue(sourceText);
    const nonSpeechLabel = shortEnglishDialogueCue ? '' : getNonSpeechLabel(sourceText);
    const explicitSkip = seg.keepOriginal === true || seg.skipTts === true;
    const keepOriginalAutoMarked = !shortEnglishDialogueCue && (
      (!explicitSkip && Boolean(nonSpeechLabel)) || seg.keepOriginalAutoMarked === true
    );
    const keepOriginal = !shortEnglishDialogueCue && (explicitSkip || Boolean(nonSpeechLabel));
    if (keepOriginal) {
      keepOriginalCount += 1;
      if (keepOriginalAutoMarked) keepOriginalAutoMarkedCount += 1;
    } else if (!shortEnglishDialogueCue && detectMixedVocalizationCue(sourceText).isMixed) {
      mixedCueCount += 1;
      mixedCueIds.push(seg.id ?? seg.segmentId ?? (idx + 1));
    }
    const kmText = keepOriginal
      ? ''
      : (isKhmerDirect
          ? (getExistingSegmentKhmerText(seg) || String(seg.originalChineseText || seg.chineseText || seg.text || '').trim())
          : getExistingSegmentKhmerText(seg));
    let next = keepOriginal
      ? {
          ...seg,
          khmerTranslatedText: '',
          khmerText: '',
          khmer: '',
          textKh: '',
          khmer_dialogue: '',
          skipTts: true,
          keepOriginal: true,
          ...(nonSpeechLabel ? { nonSpeechLabel } : {}),
          ...(keepOriginalAutoMarked ? { keepOriginalAutoMarked: true } : {}),
          translationStatus: 'skipped_non_speech',
          ttsStatus: 'skipped_non_speech',
          status: 'skipped_non_speech',
        }
      : (isKhmerDirect && kmText ? applyKhmerTextReplacement(seg, kmText) : { ...seg });
    if (!keepOriginal) {
      next = clearStaleNonSpeechStateForDialogue(next, sourceText);
    }
    return {
      ...next,
      audioOutdated: true,
      audioGenerated: false,
      audioUrl: null,
      audioPath: null,
      audioFile: null,
      textHash: null,
      audioSignature: null,
      voiceAudioVariants: null,
      deliveryVariants: null,
    };
  });

  return {
    mode: 'imported_full',
    segments: replacedSegments,
    matchedCount: replacedSegments.length,
    replacedCount: replacedSegments.length,
    textReplacedCount: replacedSegments.length,
    voiceChangedCount: 0,
    audioInvalidatedCount: replacedSegments.length,
    keepOriginalCount,
    keepOriginalAutoMarkedCount,
    mixedCueCount,
    mixedCueIds,
  };
}

module.exports = {
  VALID_RELATIONSHIP_TYPES,
  normalizeCsvRelationshipType,
  parseCsvPronounPair,
  parseCsvRows,
  parseGenderCsvContent,
  isMultiEpisodeGenderCsv,
  splitCsvCuesAcrossEpisodes,
  applyGenderCsvSliceToSegments,
  applySrtSegmentsToExisting,
  extractEpisodeNumberFromPart,
};
