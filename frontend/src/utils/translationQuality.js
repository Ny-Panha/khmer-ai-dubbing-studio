/**
 * Shared Stored-Segment Quality & Broken-Set Scanner (Frontend ESM)
 *
 * Mirrors backend/utils/translationQuality.js exactly so frontend and backend
 * compute identical broken-segment counts from stored episode data.
 */

export const EXPLICIT_FILLER_KHMERS = Object.freeze([
  'សូមរង់ចាំ',
  'សូមរង់ចា',
  'សូមរង់',
  'សន្ទនា',
]);

export const EXPRESSIVE_KHMER_DUBBING_RULES = `EXPRESSIVE SOUNDS, INTERJECTIONS & NATURAL DUBBING RULES:
- Understand the original audio emotion, speaker tone, character relationship, and surrounding dialogue before translating.
- Choose EXACTLY ONE final, natural, concise Khmer line per sourceCueId (balancing natural spoken dialogue, lip-sync pacing, and emotional delivery — never output multiple alternatives).
- Translate spoken dialogue, meaningful interjections and hesitation into natural Khmer. For standalone non-speech coughs, sneezes, breathing and pure laughter, return the corresponding Khmer sound label (not a phonetic imitation); these cues must not be synthesized. For mixed dialogue and sound effects, translate only the spoken words.
- Preserve meaningful spoken repetitions, hesitation, and emotional intensity. Do not imitate standalone non-speech effects.
- Use descriptive sound labels only for standalone non-speech cues, never for actual spoken dialogue.
- Context-aware examples (adapt tone & intensity to scene):
  * 哈哈哈 -> សំឡេងសើច (pure laughter; skip TTS)
  * 呵呵 / hehehe -> ហេហេហេ... / ហ៊ីហ៊ី...
  * 呢呢呢 -> អឹ... អឺ... / នែ... នែ... (តាមបរិបទស្ទាក់ស្ទើរ/អង្វរ)
  * 啊 / 呀啊 -> អា៎! / យ៉ា៎! / អូយ! (តាមអារម្មណ៍ភ្ញាក់ផ្អើល ឬឈឺចាប់)
  * 啊啊啊 -> អា៎! អា៎! អា៎!
  * 啊呃啊 -> អា៎... អឺ... អា៎!
  * 咳咳咳 -> សំឡេងក្អក (non-speech; skip TTS)
  * 嗯嗯嗯 -> អ៊ឹម... អ៊ឹម...
  * 哼 -> ហ៊ឹស!
  * 唉 -> ហ៊ឺ...
- Do not leave untranslated foreign words in spoken Khmer dialogue.
- Preserve strict 1:1 sourceCueId mapping, character identity, and assigned voice; match original cue duration closely.`;

const EXPLICIT_FILLER_SET = new Set(EXPLICIT_FILLER_KHMERS);
const EXPLICIT_FILLER_REGEX = /^សូមរង់(?:ចា(?:ំ)?)?[\s.…។!?,:;~'"«»()\-–—]*$/u;
const CHINESE_HANZI_REGEX = /[\u3400-\u4dbf\u4e00-\u9fa5]/;
const FOREIGN_SCRIPT_LEAK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\u0590-\u06FF\u0900-\u0DFF\u0E00-\u0EFF\u1000-\u109F\u0400-\u04FF\u3040-\u30FF\uAC00-\uD7AF\u1E00-\u1EFF]/;
const KHMER_LETTER_REGEX = /[\u1780-\u17B3]/;
const KHMER_LETTER_GLOBAL_REGEX = /[\u1780-\u17B3]/g;
const ANY_DIGIT_REGEX = /[0-9\u17E0-\u17E9\uFF10-\uFF19]/;
const NUMERIC_AND_PUNCT_ONLY_REGEX = /^[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,!?;:\-–—…%$€¥£+*/=()\[\]{}"'«»។៕៖ៗ៘~～、，。！？：；]+$/u;
const MALFORMED_NUMERIC_FRAGMENT_REGEX = /^\s*[,،.]+\s*[0-9\u17E0-\u17E9\uFF10-\uFF19]+|^[\s!?;:។៕]+[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,]+[\s!?;:។៕]+$/u;
const LATIN_WORD_REGEX = /[A-Za-z]{2,}/g;
const EXPRESSIVE_CHINESE_VOCALIZATION_REGEX =
  /^(?:[\s啊哦嗯哈呵呀哇哎咦哼咳嘘嘿嘎呜唉呃唔呐嘛嗨哟喂嗷嘶哧咻嗚]+|[\s呢]{2,})[啊哦嗯哈呵呀哇哎咦哼咳嘘嘿嘎呜唉呃唔呐嘛嗨哟喂嗷嘶哧咻嗚呢\s!！?？.。…~～、，,\-—]*$/u;
const EXPRESSIVE_LATIN_VOCALIZATION_REGEX =
  /^(?:(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:ho){2,}|h+m{2,}|u+m{2,}|u+h{2,}|a+h{2,}|e+h{2,}|o+h{2,}|sh{2,}|pfft+|tsk+|ahem+|argh+|ouch+|sigh+|haha+|hehe+)(?:[\s,!?.…~\-—]+(?:(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:ho){2,}|h+m+|u+m+|u+h+|a+h+|e+h+|o+h+|e+r+|sh+|pfft+|tsk+|ahem+|argh+|ouch+|sigh+|haha+|hehe+))*[\s!?.…~\-—]*$|^(?:uh|ah|oh|eh|hm|um)+[\s,!?.…~\-—]+(?:uh|ah|oh|eh|hm|um)+[\s!?.…~\-—]*$/i;
const DESCRIPTIVE_SOUND_LABELS = new Set([
  'សើច',
  'សំឡេងសើច',
  'យំ',
  'សំឡេងយំ',
  'ក្អក',
  'សំឡេងក្អក',
  'ស្រែក',
  'សំឡេងស្រែក',
  'ដកដង្ហើមធំ',
  'ថ្ងូរ',
]);

export function getNonSpeechLabel(source = '') {
  const raw = String(source || '').normalize('NFC').trim();
  const s = raw.replace(/[\s，。！？、,.!?…~～\-—【】()[\]（）]+/gu, '');
  if (/^(?:咳[咳嗽]*|咳嗽声|咳嗽聲|cough(?:ing)?|ahem|សំឡេងក្អក)$/iu.test(s)) return 'សំឡេងក្អក';
  if (/^(?:打喷嚏声|打噴嚏聲|喷嚏声|噴嚏聲|阿嚏|啊嚏|sneeze|sneezing|សំឡេងកណ្ដាស់)$/iu.test(s)) return 'សំឡេងកណ្ដាស់';
  if (/^(?:喘息声|喘息聲|呼吸声|呼吸聲|breathing|សំឡេងដកដង្ហើម)$/iu.test(s)) return 'សំឡេងដកដង្ហើម';
  if (/^(?:哈{2,}|呵{3,}|笑声|笑聲|laughter|(?:ha){2,}|សំឡេងសើច)$/iu.test(s)) return 'សំឡេងសើច';
  return '';
}

export function shouldSkipNonSpeechTts(seg = {}) {
  if (!seg || typeof seg !== 'object' || seg.userAdded || seg.manualTextOverridden || seg.translationSource === 'manual') return false;
  const source = getSegmentChineseText(seg) || String(seg.spokenAudioText || '').trim();
  return Boolean(getNonSpeechLabel(source));
}

export function isExpressiveVocalizationSource(text = '') {
  const norm = String(text || '').normalize('NFC').trim();
  if (!norm) return false;
  return (
    EXPRESSIVE_CHINESE_VOCALIZATION_REGEX.test(norm) ||
    EXPRESSIVE_LATIN_VOCALIZATION_REGEX.test(norm)
  );
}

export function isPureDescriptiveSoundLabel(khmerText = '') {
  const norm = String(khmerText || '')
    .normalize('NFC')
    .replace(/^[\[\(（【]+|[\]\)）】]+$/g, '')
    .replace(/[\s.…។!?,:;~'"«»\-–—]+$/gu, '')
    .trim();
  if (!norm) return false;
  return DESCRIPTIVE_SOUND_LABELS.has(norm);
}

export function containsChineseHanzi(text = '') {
  return CHINESE_HANZI_REGEX.test(String(text || '').normalize('NFC'));
}

export function containsForeignScriptLeak(text = '') {
  return FOREIGN_SCRIPT_LEAK_REGEX.test(String(text || '').normalize('NFC'));
}

export function isNumericOnlySource(sourceText = '') {
  const norm = String(sourceText || '').normalize('NFC').trim();
  if (!norm) return false;
  if (containsChineseHanzi(norm)) return false;
  if (/[A-Za-z]{2,}/.test(norm)) return false;
  return ANY_DIGIT_REGEX.test(norm) && NUMERIC_AND_PUNCT_ONLY_REGEX.test(norm);
}

export function verifiedDialogueGender(segment = {}) {
  if (!segment || segment.speakerReviewNeeded || segment.unverifiedSpeaker || segment.characterVoiceConflict || segment.speakerStatus === 'review_needed') return '';
  const explicit = segment.verifiedSpeakerGender;
  const verified = explicit || segment.speakerVerified === true || segment.speakerStatus === 'verified' ||
    segment.manualCharacterOverridden || segment.userOverridden || segment.voiceAssignmentSource === 'manual' ||
    segment.voiceAssignmentSource === 'series_glossary' || segment.voiceAssignmentSource === 'multimodal_verified';
  if (!verified) return '';
  const g = String(explicit || segment.speakerGender || segment.voiceGender || segment.gender || '').toLowerCase();
  return g === 'male' || g === 'female' ? g : '';
}

// Only inspect standalone acknowledgments, not sentences quoting these words.
export function validateKhmerAcknowledgment(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF។៕!?？！，,.\u2026៖:;\/|]+/gu, '');
  const cn = String(sourceText || '').replace(/[\s，。！？、,.!?…~～]/gu, '');
  const male = 'បាទ', female = 'ចាស';
  const femaleAlt = 'ចា៎ស';
  if (/^(?:(?:បាទ)(?:ចាស|ចា៎ស)|(?:ចាស|ចា៎ស)(?:បាទ))+(?:បាន|ល្អ|អូខេ)?$/u.test(km)) {
    return { valid: false, code: 'MIXED_ACKNOWLEDGMENT', reason: 'Choose one response, never both បាទ and ចាស' };
  }
  const isAckSource = /^(?:[哎诶欸嗯哦啊]?(?:好(?:的|啊|吧|呀|了)?|行(?:啊|吧|的)?|可以|是(?:的)?|对(?:的)?|知道了|明白了)|[嗯哦])$/u.test(cn);
  const g = verifiedDialogueGender(speaker);
  if (isAckSource && ((g === 'male' && (km === female || km === femaleAlt)) || (g === 'female' && km === male))) {
    return { valid: false, code: 'ACKNOWLEDGMENT_GENDER_MISMATCH', reason: 'Use the verified speaker response or a natural gender-neutral response' };
  }
  return { valid: true, code: null };
}

export function validateKhmerTranslationQuality(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC').trim();
  const cn = String(sourceText || '').normalize('NFC').trim();

  if (getNonSpeechLabel(cn) && km === getNonSpeechLabel(cn)) return { valid: true, code: null };
  const acknowledgment = validateKhmerAcknowledgment(km, cn, speaker);
  if (!acknowledgment.valid) return acknowledgment;
  if (!km) {
    return { valid: false, code: 'EMPTY_TRANSLATION', reason: 'Empty Khmer translation' };
  }
  if (/ហ[្]?[តដ]េស\s*[?？!។…]*$/u.test(km)) {
    return { valid: false, code: 'UNNATURAL_QUESTION_ENDING', reason: 'Use a natural Khmer question ending' };
  }
  if (!stripPunctuationForSpeech(km)) {
    return { valid: false, code: 'PUNCTUATION_ONLY', reason: 'Punctuation-only translation' };
  }
  if (isExplicitFillerKhmer(km)) {
    return { valid: false, code: 'EXPLICIT_FILLER', reason: 'Explicit filler placeholder' };
  }
  if (containsForeignScriptLeak(km)) {
    return { valid: false, code: 'FOREIGN_SCRIPT_LEAK', reason: 'Foreign script leak detected' };
  }
  if (cn && isExpressiveVocalizationSource(cn) && isPureDescriptiveSoundLabel(km)) {
    return { valid: false, code: 'DESCRIPTIVE_SOUND_LABEL', reason: 'Descriptive sound label used for vocalization' };
  }


  // Narrow regression guard: this idiomatic challenge asks whether someone
  // concedes/is convinced, not whether something is necessary. Do not
  // prescribe a single Khmer rendering or reject unrelated dialogue.
  const normalizedIdiomSource = cn.replace(/[\s，。！？、,.!?]/g, '');
  if (/^(?:服气了[没嗎吗]|服氣了[沒嗎吗])$/.test(normalizedIdiomSource) && /ចាំបាច់/.test(km)) {
    return { valid: false, code: 'KNOWN_IDIOM_MEANING_MISMATCH', reason: '服气 asks about acceptance/concession, not necessity' };
  }

  // Narrow, source-grounded semantic regressions; never globally replace titles.
  if (/(?:阿姨|姨妈|姨媽|姨母|雪姨)/u.test(cn) &&
      !/(?:夫人|太太|贵夫人|貴夫人|诰命|誥命)/u.test(cn) &&
      /លោកជំទាវ/u.test(km)) {
    return { valid: false, code: 'KINSHIP_TITLE_MISMATCH', reason: 'Aunt/address term does not imply a noble title' };
  }
  if (/^(?:我上辈子肯定欠她的|我上輩子肯定欠她的)$/u.test(normalizedIdiomSource) &&
      (!/(?:ជាតិមុន|អតីតជាតិ|ជាតិមួយមុន|ពីជាតិមុន|ជាតិមុនៗ)/u.test(km) ||
       !/(?:ជំពាក់|បំណុល|សងគុណ|ជាប់បំណុល)/u.test(km))) {
    return { valid: false, code: 'PAST_LIFE_DEBT_MISMATCH', reason: 'Preserve past-life debt metaphor, not ordinary past time' };
  }
  if (/拿我撒气|拿我撒氣/u.test(cn) &&
      !/(?:កំហឹង|ខឹង|អារម្មណ៍|បញ្ចេញកំហឹង|ជះកំហឹង)/u.test(km)) {
    return { valid: false, code: 'ANGER_TARGET_MISMATCH', reason: 'Preserve taking anger out on the speaker' };
  }
  if (/在楼下等你|在樓下等你/u.test(cn) &&
      (!/(?:ចាំ|រង់ចាំ)/u.test(km) || !/(?:ក្រោម|ខាងក្រោម)/u.test(km))) {
    return { valid: false, code: 'WAIT_LOCATION_MISMATCH', reason: 'Preserve waiting for the listener downstairs' };
  }

  const hasKhmerLetters = KHMER_LETTER_REGEX.test(km);
  const sourceHasHanzi = containsChineseHanzi(cn);
  const sourceIsNumericOnly = isNumericOnlySource(cn);
  const isNumericOrPunctOnly = NUMERIC_AND_PUNCT_ONLY_REGEX.test(km);

  if (!hasKhmerLetters && isNumericOrPunctOnly) {
    if (MALFORMED_NUMERIC_FRAGMENT_REGEX.test(km)) {
      return { valid: false, code: 'MALFORMED_NUMERIC_FRAGMENT', reason: 'Malformed numeric/punctuation fragment' };
    }
    if (sourceHasHanzi || (cn && !sourceIsNumericOnly)) {
      return { valid: false, code: 'NUMERIC_ONLY_FOR_DIALOGUE', reason: 'Numeric-only output for non-numeric dialogue source' };
    }
  }

  if (!hasKhmerLetters && sourceHasHanzi) {
    return { valid: false, code: 'NO_KHMER_LETTERS_FOR_DIALOGUE', reason: 'Translation contains no Khmer letters for Chinese dialogue' };
  }

  if (sourceHasHanzi && !isExpressiveVocalizationSource(cn)) {
    const latinWords = km.match(LATIN_WORD_REGEX) || [];
    if (latinWords.length > 0) {
      return { valid: false, code: 'FOREIGN_LATIN_LEAK', reason: 'Latin word in Khmer dialogue; transliterate into Khmer' };
    }
    const hanziCount = (cn.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
    const khmerLetterCount = (km.match(KHMER_LETTER_GLOBAL_REGEX) || []).length;
    if (hanziCount >= 4 && khmerLetterCount <= 1) {
      return { valid: false, code: 'MEANINGLESS_FRAGMENT', reason: 'Meaningless single-character Khmer fragment for full dialogue' };
    }
  }

  return { valid: true, code: null, reason: null };
}

export function getSegmentKhmerText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.text || '')
    .normalize('NFC')
    .trim();
}

export function getSegmentChineseText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(
    seg.chineseText ||
      seg.originalChineseText ||
      seg.originalText ||
      seg.original ||
      seg.chinese ||
      ''
  )
    .normalize('NFC')
    .trim();
}

export function stripPunctuationForSpeech(text = '') {
  return String(text || '')
    .normalize('NFC')
    .replace(/[*_~`#<>[\]{}|\\]/g, ' ')
    .replace(/[\s\-–—….:,;!?«»"“”'()។៕៖ៗ៘៙៚]+/gu, '')
    .trim();
}

export function isExplicitFillerKhmer(text = '') {
  const raw = String(text || '').normalize('NFC').trim();
  if (!raw) return false;
  if (EXPLICIT_FILLER_REGEX.test(raw)) return true;
  const strippedTrailing = raw.replace(/[\s.…។!?,:;~'"«»()\-–—]+$/gu, '').trim();
  return EXPLICIT_FILLER_SET.has(strippedTrailing);
}

export function findRepeatedJunkKhmerSet(segments = [], { maxLen = 40, minCount = 5 } = {}) {
  const repeatedSet = new Set();
  if (!Array.isArray(segments) || segments.length < minCount) {
    return repeatedSet;
  }

  const statsByKhmer = new Map();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const km = getSegmentKhmerText(seg);
    if (!km || km.length > maxLen) continue;
    const cn = getSegmentChineseText(seg);
    // Expressive interjections/vocalizations (e.g. "哈哈哈" / "哈哈" -> "ហាហាហាហា!")
    // naturally share the same phonetic Khmer expression across cues and are NOT junk.
    if (cn && isExpressiveVocalizationSource(cn)) continue;
    let entry = statsByKhmer.get(km);
    if (!entry) {
      entry = { count: 0, distinctChinese: new Set() };
      statsByKhmer.set(km, entry);
    }
    entry.count += 1;
    if (cn) {
      entry.distinctChinese.add(cn);
    }
  }

  for (const [km, entry] of statsByKhmer.entries()) {
    if (entry.count >= minCount && entry.distinctChinese.size >= 2) {
      repeatedSet.add(km);
    }
  }

  return repeatedSet;
}

export function isNonChineseAsrHallucination(seg) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return false;
  if (seg.userOverridden || seg.voiceAssignmentSource === 'manual') return false;

  const evSource = String(seg.evidenceSource || seg.evidenceType || seg.source || '')
    .trim()
    .toLowerCase();
  if (evSource !== 'audio_asr' && evSource !== 'sense_voice_local') {
    return false;
  }

  const ocrText = String(seg.ocrSubtitleText || '').trim();
  if (ocrText.length > 0) return false;

  const sourceText =
    getSegmentChineseText(seg) ||
    String(seg.spokenAudioText || seg.spokenChineseText || '').trim();
  if (!sourceText) return false;
  if (isExpressiveVocalizationSource(sourceText)) return false;

  return !containsChineseHanzi(sourceText);
}

export function isSegmentTextBroken(seg, repeatedJunkSet = null) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return true;
  const km = getSegmentKhmerText(seg);
  const cn = getSegmentChineseText(seg);
  if (!validateKhmerTranslationQuality(km, cn, seg).valid) return true;
  if (repeatedJunkSet && repeatedJunkSet.has(km)) return true;
  return false;
}

export function isSegmentVoiceBroken(seg, { repeatedJunkSet = null, audioExistsOnDisk = null } = {}) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return false;
  if (isSegmentTextBroken(seg, repeatedJunkSet)) return false;

  const hasAudioRef = Boolean(seg.audioUrl || seg.audioFile || seg.audioPath);
  if (!hasAudioRef) return true;

  const statusLower = String(seg.ttsStatus || seg.status || '')
    .trim()
    .toLowerCase();
  if (
    statusLower === 'failed' ||
    statusLower === 'error' ||
    statusLower === 'tts_error' ||
    statusLower === 'missing'
  ) {
    return true;
  }

  if (seg.audioFileMissing === true) return true;

  if (audioExistsOnDisk === false) return true;
  if (typeof audioExistsOnDisk === 'function' && audioExistsOnDisk(seg) === false) {
    return true;
  }

  return false;
}

export function scanEpisodeBrokenSegments(ep, { checkAudioFileFn = null } = {}) {
  const segments = Array.isArray(ep?.scriptData?.segments) ? ep.scriptData.segments : [];
  const repeatedJunkSet = findRepeatedJunkKhmerSet(segments);

  const textBrokenSegmentIds = [];
  const voiceBrokenSegmentIds = [];
  const brokenSegmentIds = [];
  const textBrokenIndices = [];
  const voiceBrokenIndices = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segId = seg?.id !== undefined && seg?.id !== null ? seg.id : i + 1;
    if (isSegmentTextBroken(seg, repeatedJunkSet)) {
      textBrokenSegmentIds.push(segId);
      brokenSegmentIds.push(segId);
      textBrokenIndices.push(i);
    } else if (isSegmentVoiceBroken(seg, { repeatedJunkSet, audioExistsOnDisk: checkAudioFileFn })) {
      voiceBrokenSegmentIds.push(segId);
      brokenSegmentIds.push(segId);
      voiceBrokenIndices.push(i);
    }
  }

  const textBrokenCount = textBrokenSegmentIds.length;
  const voiceBrokenCount = voiceBrokenSegmentIds.length;
  const totalBrokenCount = textBrokenCount + voiceBrokenCount;

  return {
    episodeId: ep?.id || null,
    totalSegments: segments.length,
    hasSegments: segments.length > 0,
    textBrokenCount,
    voiceBrokenCount,
    totalBrokenCount,
    textBrokenSegmentIds,
    voiceBrokenSegmentIds,
    brokenSegmentIds,
    textBrokenIndices,
    voiceBrokenIndices,
    repeatedJunkPhrases: Array.from(repeatedJunkSet),
    isTextHealthy: segments.length > 0 && textBrokenCount === 0,
    isVoiceHealthy: segments.length > 0 && totalBrokenCount === 0,
  };
}

export function scanSeriesBrokenSegments(episodes = [], { checkAudioFileFn = null } = {}) {
  const safeEpisodes = Array.isArray(episodes) ? episodes : [];
  let textBrokenCount = 0;
  let voiceBrokenCount = 0;
  let totalSegments = 0;
  const brokenEpisodes = [];
  const perEpisode = {};

  for (const ep of safeEpisodes) {
    if (!ep) continue;
    const scan = scanEpisodeBrokenSegments(ep, { checkAudioFileFn });
    if (ep.id) {
      perEpisode[ep.id] = scan;
    }
    totalSegments += scan.totalSegments;
    textBrokenCount += scan.textBrokenCount;
    voiceBrokenCount += scan.voiceBrokenCount;
    if (scan.totalBrokenCount > 0) {
      brokenEpisodes.push({
        episodeId: ep.id,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        ...scan,
      });
    }
  }

  return {
    totalSegments,
    textBrokenCount,
    voiceBrokenCount,
    totalBrokenCount: textBrokenCount + voiceBrokenCount,
    brokenEpisodeCount: brokenEpisodes.length,
    brokenEpisodes,
    perEpisode,
  };
}

