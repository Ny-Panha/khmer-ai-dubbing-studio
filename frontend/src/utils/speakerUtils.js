/**
 * Frontend Speaker Registry & Gender-to-Voice Utilities
 * Multi-character Khmer AI Dubbing voice assignment
 */

const HANZI_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

export function stripPinyinDiacritics(text = '') {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

const FEMALE_MARKERS = [
  '女', '女主', '女性', '女人', '王妃', '皇后', '公主', '娘娘', '小姐', '夫人', '侍女', '丫鬟',
  '姐姐', '妹妹', '母亲', '妈妈', '阿姨', '女士', '姑姑', '祖母', '奶奶', '郡主',
  '贵妃', '嫔妃', '女官', '医女', '师妹', '师姐', '姨母', '表妹', '表姐', '岳母',
  '系统', '系统提示',
  'xiaojie', 'xiao jie', 'daxiaojie', 'da xiao jie', 'furen', 'fu ren', 'taitai', 'tai tai',
  'jiejie', 'jie jie', 'meimei', 'mei mei', 'mama', 'ayi', 'a yi', 'nainai', 'nai nai',
  'waipo', 'wai po', 'popo', 'po po', 'gugu', 'gu gu', 'gongzhu', 'gong zhu',
  'huanghou', 'huang hou', 'taihou', 'tai hou', 'wangfei', 'wang fei', 'guifei', 'gui fei',
  'niangniang', 'niang niang', 'guniang', 'gu niang', 'yahuan', 'ya huan',
  'shijie', 'shi jie', 'shimei', 'shi mei', 'nuzhu', 'nvzhu', 'nu zhu', 'nv zhu', 'nushi', 'nvshi',
  'នារី', 'នារីម្នាក់', 'ស្ត្រី', 'ស្ត្រីម្នាក់', 'ស្រី', 'តួស្រី', 'តួឯកស្រី', 'នាង', 'នាងតូច', 'ម្តាយ', 'ម្ដាយ', 'ម៉ែ', 'បងស្រី', 'ប្អូនស្រី', 'យាយ', 'អ្នកមីង', 'លោកមីង',
  'ម្ចាស់ក្សត្រី', 'អ្នកម្នាង', 'ភរិយា', 'កូនស្រី', 'អ្នកស្រី', 'កញ្ញា', 'ជំទាវ', 'មេម៉ាយ', 'កុមារី', 'មាតា', 'ធីតា', 'ម្ចាស់ស្រី', 'ម្ចាស់អូន',
  'ប្រព័ន្ធ', 'ប្រព័ន្ធ ai', 'ប្រព័ន្ធជំនួយ', 'ប្រព័ន្ធណែនាំ', 'ប្រព័ន្ធសំឡេង',
  'female', 'woman', 'girl', 'mother', 'sister', 'queen', 'princess', 'lady', 'maid', 'mrs', 'miss', 'she', 'her', 'system', 'ai system', 'sreymom'
];

const MALE_MARKERS = [
  '男', '男主', '男性', '男人', '总', '王爷', '皇上', '陛下', '少爷', '总裁', '侍卫', '公公',
  '哥哥', '弟弟', '父亲', '爸爸', '叔叔', '先生', '伯父', '祖父', '太监', '掌柜',
  '刺客', '兄', '弟', '将军', '大人', '世子', '国公', '侯爷', '丞相', '太傅',
  '少主', '师兄', '师弟', '表哥', '表弟', '岳父', '老太爷',
  'xiansheng', 'xian sheng', 'zongcai', 'zong cai', 'laoban', 'lao ban', 'dongshizhang',
  'shaoye', 'shao ye', 'gongzi', 'gong zi', 'wangye', 'wang ye', 'huangshang', 'huang shang',
  'huangdi', 'huang di', 'taizi', 'tai zi', 'gege', 'ge ge', 'didi', 'di di', 'dage', 'da ge',
  'baba', 'shushu', 'shu shu', 'yeye', 'ye ye', 'waigong', 'wai gong', 'bofu', 'bo fu',
  'jiangjun', 'jiang jun', 'daren', 'da ren', 'shiwei', 'shi wei',
  'shixiong', 'shi xiong', 'shidi', 'shi di', 'shifu', 'shi fu', 'shizun', 'shi zun',
  'nanzhu', 'nan zhu', 'laoye', 'lao ye',
  'បុរស', 'បុរសម្នាក់', 'បុរសវ័យ', 'ប្រុស', 'តួប្រុស', 'តួឯកប្រុស', 'លោក', 'លោកប្រធាន', 'ឪពុក', 'ប៉ា', 'បងប្រុស', 'ប្អូនប្រុស', 'តា', 'ពូ', 'មា',
  'ស្ដេច', 'មេទ័ព', 'ចៅហ្វាយ', 'កូនប្រុស', 'អ្នកប្រុស', 'មន្ត្រី', 'ពេទ្យ', 'ប្តី', 'ប្ដី', 'ស្វាមី', 'កំលោះ', 'យុវជន', 'កុមារា', 'ព្រះអង្គ',
  'male', 'man', 'boy', 'father', 'brother', 'king', 'prince', 'lord', 'guard', 'mr', 'sir', 'master', 'hero', 'he', 'him', 'his', 'piseth'
];

const AMBIGUOUS_SHORT_KHMER_TOKENS = new Set(['មា', 'តា', 'ពូ']);

function matchesMarker(lowerName = '', marker = '') {
  const m = String(marker || '').toLowerCase().trim();
  if (!lowerName || !m) return false;
  if (/^[a-z0-9'.\s-]+$/i.test(m)) {
    const escaped = m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z])${escaped}(?:$|[^a-z])`, 'i').test(lowerName);
  }
  if (AMBIGUOUS_SHORT_KHMER_TOKENS.has(m)) {
    const escaped = m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[\\s_\\-(\u200b])${escaped}(?=$|[\\s_\\-)0-9\u200b])`, 'u').test(lowerName);
  }
  return lowerName.includes(m);
}

/**
 * Detect speaker gender from explicit parameter, name, or keywords
 * @param {string} speakerName 
 * @param {string} [explicitGender] 
 * @param {string} [dialogueText]
 * @returns {'MALE' | 'FEMALE' | 'UNKNOWN'}
 */
export function detectSpeakerGender(speakerName = '', explicitGender = '', dialogueText = '') {
  if (explicitGender) {
    const norm = String(explicitGender).toUpperCase().trim();
    if (norm === 'MALE' || norm === 'M' || norm === 'BOY' || norm === 'MAN') return 'MALE';
    if (norm === 'FEMALE' || norm === 'F' || norm === 'GIRL' || norm === 'WOMAN') return 'FEMALE';
  }

  const name = String(speakerName || '').trim().toLowerCase();
  if (name) {
    const foldedName = stripPinyinDiacritics(name);
    for (const m of FEMALE_MARKERS) {
      if (matchesMarker(name, m) || (foldedName !== name && matchesMarker(foldedName, m))) return 'FEMALE';
    }
    if (/(?:^|\s)jiě$/u.test(name)) return 'FEMALE';

    for (const m of MALE_MARKERS) {
      if (matchesMarker(name, m) || (foldedName !== name && matchesMarker(foldedName, m))) return 'MALE';
    }
    if (/(?:^|\s)(?:zǒng|gē|shū)$/u.test(name)) return 'MALE';
  }

  // Check unambiguous 1st-person self-references only (NOT 2nd or 3rd person words like នាង or លោក)
  const text = String(dialogueText || '').toLowerCase();
  if (text) {
    if (text.includes('នាងខ្ញុំ') || text.includes('ខ្ញុំម្ចាស់')) {
      return 'FEMALE';
    }
    if (text.includes('ខ្ញុំបាទ') || text.includes('ទូលបង្គំ')) {
      return 'MALE';
    }

    // Lookaround ensures ចាស/ច៎ាស is not part of ម្ចាស់ (master) or ចាស់ (old)
    const hasFemaleAffirmative = /(?<!្)ច[៎]?ាស(?!់)/u.test(text);
    const hasMaleAffirmative = /(?<!្)បាទ/u.test(text);

    if (hasMaleAffirmative && !hasFemaleAffirmative) {
      return 'MALE';
    }
    if (hasFemaleAffirmative && !hasMaleAffirmative) {
      return 'FEMALE';
    }
  }

  return 'UNKNOWN';
}

/**
 * Generate a clean, stable speaker ID for consistent voice lookup across segments
 * @param {string} speakerName 
 * @returns {string}
 */
export function getSpeakerId(speakerName = '') {
  const clean = String(speakerName || 'Speaker').trim();
  if (clean === 'អ្នកសម្រាយរឿង' || clean === 'អ្នករៀបរាប់' || clean.toLowerCase() === 'narrator' || clean === '旁白') {
    return 'spk_narrator';
  }
  const safe = stripPinyinDiacritics(clean)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();

  return safe ? `spk_${safe}` : 'spk_default';
}

function normalizeSpeakerLookupKey(name = '') {
  return stripPinyinDiacritics(name)
    .toLowerCase()
    .replace(/[\s._-]+/g, '')
    .replace(/[\u200b\u200c\u200d]+/g, '');
}

const GENERIC_ROLE_SPEAKER_NAME_PATTERNS = [
  /^(?:តួអង្គ|តួ|តួអង្គស្រី|តួអង្គប្រុស|តួស្រី|តួប្រុស|តួឯកស្រី|តួឯកប្រុស|តួរងស្រី|តួរងប្រុស)(?:វ័យក្មេង|ចំណាស់|តូច|ធំ)?(?:\s*(?:ទី)?\s*[\d១២៣៤៥៦៧៨៩០]+)?(?:\s*\((?:male|female|ប្រុស|ស្រី)\))?$/iu,
  /^(?:អ្នករៀបរាប់|អ្នកសម្រាយរឿង|អ្នកនិទាន|ពិធីករ|ប្រព័ន្ធ(?:\s*ai|ជំនួយ|ណែនាំ|សំឡេង)?)$/iu,
  /^(?:អ្នកបម្រើ|អង្គរក្ស|កងការពារ|ទាហាន|អ្នកភូមិ|អ្នកទស្សនា|អ្នកគាំទ្រ|ជំនួយការ|មន្ត្រី|អ្នកលេង|អ៊ំស្រី|អ៊ំប្រុស|មនុស្សប្រុស|មនុស្សស្រី|នារី|ស្ត្រី|បុរស|ក្មេងប្រុស|ក្មេងស្រី|បុរសចំណាស់|យាយចាស់|តាចាស់|មនុស្សម្នាក់|អនាមិក|សំឡេងអនាមិក)(?:\s*(?:ទី)?\s*[\d១២៣៤៥៦៧៨៩០]+)?$/u,
  /^(?:unknown|speaker|default(?:\s+speaker)?|narrator|system|ai\s*system|announcer|crowd|male|female|man|woman|boy|girl|servant|guard|soldier|villager)(?:[\s_-]*\d+)?$/i,
  /^(?:男子|女子|路人|旁白|女鬼|男鬼|老头|老太太|观众|网友|村民|系统|系统提示)\d*$/u,
];

const GENERIC_ROLE_SPEAKER_ID_PATTERNS = [
  /^spk_(?:ocr|review|generic|unknown)_\d+$/i,
  /^spk_\d+$/i,
  /^(?:spk|char)_unnamed_/i,
  /^spk_narrator$/i,
  /^spk_(?:male|female)_(?:តួអង្គប្រុស|តួអង្គស្រី|តួអង្គ|តួប្រុស|តួស្រី|តួឯកប្រុស|តួឯកស្រី|តួរងប្រុស|តួរងស្រី)(?:វ័យក្មេង|ចំណាស់)?(?:_(?:male|female|ប្រុស|ស្រី))?(?:$|_|[\d១២៣៤៥៦៧៨៩០])/iu,
  /^spk_(?:male|female)_(?:អ្នកបម្រើ|អង្គរក្ស|អ៊ំស្រី|អ៊ំប្រុស|មនុស្សប្រុស|មនុស្សស្រី)(?:$|_|[\d១២៣៤៥៦៧៨៩០])/u,
];

/**
 * Returns true for placeholder, unnamed, positional, or generic role speaker labels
 * (e.g. "តួស្រី", "តួប្រុស", "តួប្រុស 1", "អ្នកបម្រើ") that represent different people
 * across cues/episodes and must NEVER be globally voice-locked in series glossary.
 */
export function isNonRecurringSpeakerRole(name = '', id = '') {
  const nm = String(name || '').trim().toLowerCase();
  const sid = String(id || '').trim().toLowerCase();
  if (!nm && !sid) return true;
  if (sid && GENERIC_ROLE_SPEAKER_ID_PATTERNS.some((re) => re.test(sid))) return true;
  if (!nm) return true;
  return GENERIC_ROLE_SPEAKER_NAME_PATTERNS.some((re) => re.test(nm));
}

/**
 * Extract the actual Edge TTS voice ID baked into a segment's generated audio file/metadata.
 */
export function extractGeneratedVoiceFromSegment(seg) {
  if (!seg || typeof seg !== 'object') return null;
  const refs = [seg.audioFile, seg.audioPath, seg.audioUrl, seg.actualVoiceId, seg.rawVoiceId];
  for (const ref of refs) {
    if (typeof ref !== 'string' || !ref.trim()) continue;
    const base = ref.split(/[?#]/, 1)[0].replace(/\\/g, '/').split('/').pop() || '';
    const match = base.match(/(?:^|_)(km-KH-[A-Za-z0-9]+Neural)(?=_|\.|$)/i);
    if (match?.[1]) {
      const lower = match[1].toLowerCase();
      if (lower === 'km-kh-sreymomneural') return 'km-KH-SreymomNeural';
      if (lower === 'km-kh-pisethneural') return 'km-KH-PisethNeural';
      return match[1];
    }
  }
  return null;
}

/**
 * Get default verified voice based on gender
 * @param {'MALE'|'FEMALE'|'UNKNOWN'} gender 
 * @returns {string} voiceId
 */
export function getDefaultVoiceForGender(gender) {
  if (gender === 'FEMALE') return 'km-KH-SreymomNeural';
  if (gender === 'MALE') return 'km-KH-PisethNeural';
  return 'km-KH-PisethNeural';
}

/**
 * Build or update the speaker registry mapping from an array of segments
 * @param {Array} segments 
 * @param {Object} [existingRegistry={}] 
 * @returns {Object} { [speakerId]: { id, speakerId, name, gender, voiceId, speed, segmentCount, count } }
 */
export function buildSpeakerRegistry(segments = [], existingRegistry = {}) {
  const registry = { ...existingRegistry };

  (segments || []).forEach((seg, idx) => {
    const rawName = (seg.speaker || seg.speakerName || 'តួអង្គ').trim();
    const isGeneric = !rawName || rawName === 'តួអង្គ' || rawName === 'តួអង្គទីទៃ' || rawName === 'តួអង្គផ្សេងៗ' || rawName.toLowerCase() === 'speaker' || rawName.toLowerCase() === 'unknown';
    const canonicalNameId = !isGeneric ? getSpeakerId(rawName) : null;
    const spkId = seg.speakerId || (isGeneric ? `spk_generic_${idx + 1}` : canonicalNameId);
    const knownSpkGender = (seg.speakerGender === 'FEMALE' || seg.speakerGender === 'MALE')
      ? seg.speakerGender
      : (seg.voiceAssignmentSource === 'pitch_scan' && (seg.voiceGender === 'female' || seg.voiceGender === 'male')
          ? seg.voiceGender.toUpperCase()
          : '');
    const existingForSpk = registry[spkId] || (canonicalNameId && registry[canonicalNameId]) || (!isGeneric ? registry[rawName] : null) || null;
    const existingIsManual = Boolean(existingForSpk?.userOverridden || existingForSpk?.voiceAssignmentSource === 'manual' || existingForSpk?.manualCharacterOverridden);
    const segIsCharManual = Boolean(seg.manualCharacterOverridden);
    const segIsClipOnlyManual = !segIsCharManual && Boolean(seg.voiceAssignmentSource === 'manual' || seg.userOverridden || seg.voiceOverride);
    // Single-clip manual voice overrides must NEVER lock or overwrite the shared speakerRegistry entry.
    const isCharManual = existingIsManual || segIsCharManual;
    const hasStep1Verified = Boolean(
      seg.speakerStatus === 'verified' ||
      seg.voiceAssignmentSource === 'multimodal_verified' ||
      seg.voiceAssignmentSource === 'series_glossary' ||
      seg.voiceAssignmentSource === 'pitch_scan'
    );
    const titleGender = (!isCharManual && !hasStep1Verified) ? detectSpeakerGender(rawName, '', '') : 'UNKNOWN';
    const gender = (isCharManual || hasStep1Verified) && knownSpkGender
      ? knownSpkGender
      : (titleGender !== 'UNKNOWN'
          ? titleGender
          : (knownSpkGender || detectSpeakerGender(rawName, seg.gender || seg.voiceGender, '')));
    const voiceGender = gender === 'FEMALE' ? 'female' : (gender === 'MALE' ? 'male' : (seg.voiceGender || 'unknown'));

    if (!registry[spkId]) {
      const voiceId = isCharManual
        ? (existingForSpk?.khmerVoiceId || existingForSpk?.voiceId || (segIsCharManual ? (seg.voiceOverride || seg.khmerVoiceId || seg.voiceId) : null) || getDefaultVoiceForGender(gender))
        : (segIsClipOnlyManual
            ? (existingForSpk?.khmerVoiceId || existingForSpk?.voiceId || getDefaultVoiceForGender(detectSpeakerGender(rawName, '', '') !== 'UNKNOWN' ? detectSpeakerGender(rawName, '', '') : gender))
            : (gender !== 'UNKNOWN' ? getDefaultVoiceForGender(gender) : (seg.khmerVoiceId || seg.voiceId || existingForSpk?.khmerVoiceId || existingForSpk?.voiceId || getDefaultVoiceForGender(gender))));
      const mergedAliases = Array.from(new Set([
        ...(Array.isArray(existingForSpk?.aliases) ? existingForSpk.aliases : []),
        ...(Array.isArray(seg.aliases) ? seg.aliases : []),
        ...(!isGeneric ? [rawName] : []),
      ].filter(Boolean)));
      registry[spkId] = {
        ...(existingForSpk || {}),
        id: spkId,
        speakerId: spkId,
        characterId: seg.characterId || existingForSpk?.characterId || (!isGeneric ? `char_${(canonicalNameId || spkId).replace(/^spk_/, '')}` : `char_${spkId}`),
        speakerName: rawName,
        name: rawName,
        aliases: mergedAliases,
        gender,
        voiceGender,
        speakerGender: gender,
        characterGender: seg.characterGender || existingForSpk?.characterGender || gender,
        voiceActorTimbre: seg.voiceActorTimbre || existingForSpk?.voiceActorTimbre || gender,
        genderConfidence: typeof seg.genderConfidence === 'number' ? seg.genderConfidence : (voiceGender === 'unknown' ? 0.5 : 0.85),
        recognitionConfidence: typeof seg.recognitionConfidence === 'number' ? seg.recognitionConfidence : (typeof seg.speakerConfidence === 'number' ? seg.speakerConfidence : 0.85),
        recognitionEvidence: seg.recognitionEvidence || seg.speakerEvidence || null,
        voiceId,
        khmerVoiceId: voiceId,
        voiceAssignmentSource: isCharManual ? 'manual' : 'automatic',
        userOverridden: isCharManual,
        manualCharacterOverridden: Boolean(seg.manualCharacterOverridden || existingForSpk?.manualCharacterOverridden),
        reviewNeeded: Boolean(isGeneric || seg.speakerReviewNeeded || gender === 'UNKNOWN'),
        speed: seg.speed || existingForSpk?.speed || 'normal',
        segmentCount: 1,
        count: 1,
      };
    } else {
      const nextCount = (registry[spkId].segmentCount || registry[spkId].count || 0) + 1;
      registry[spkId].segmentCount = nextCount;
      registry[spkId].count = nextCount;
      registry[spkId].speakerId = registry[spkId].speakerId || spkId;
      registry[spkId].id = registry[spkId].id || spkId;
      const prevRegName = String(registry[spkId].speakerName || registry[spkId].name || '').trim();
      const shouldUpgradeRegName = !isGeneric && (
        !prevRegName ||
        prevRegName === 'តួអង្គ' ||
        prevRegName.toLowerCase() === 'speaker' ||
        prevRegName.toLowerCase() === 'unknown' ||
        (HANZI_RE.test(prevRegName) && !HANZI_RE.test(rawName)) ||
        Boolean(seg.manualCharacterOverridden)
      );
      if (shouldUpgradeRegName) {
        registry[spkId].speakerName = rawName;
        registry[spkId].name = rawName;
        registry[spkId].aliases = Array.from(new Set([
          ...(Array.isArray(registry[spkId].aliases) ? registry[spkId].aliases : []),
          ...(prevRegName ? [prevRegName] : []),
          rawName,
        ].filter(Boolean)));
      } else {
        registry[spkId].speakerName = registry[spkId].speakerName || rawName;
        registry[spkId].name = registry[spkId].name || rawName;
      }

      if (segIsCharManual) {
        registry[spkId].userOverridden = true;
        registry[spkId].manualCharacterOverridden = true;
        registry[spkId].voiceAssignmentSource = 'manual';
      }

      if (registry[spkId].gender === 'UNKNOWN' && gender !== 'UNKNOWN') {
        registry[spkId].gender = gender;
        registry[spkId].voiceGender = gender.toLowerCase();
        if (!registry[spkId].userOverridden) {
          const autoVoice = getDefaultVoiceForGender(gender);
          registry[spkId].voiceId = autoVoice;
          registry[spkId].khmerVoiceId = autoVoice;
        }
      }
    }
  });

  return registry;
}

/**
 * Apply speaker voice assignments from registry to an array of segments
 * @param {Array} segments 
 * @param {Object} speakerRegistry 
 * @param {Object} [options]
 * @returns {Array}
 */
export function applySpeakerVoiceToSegments(segments = [], speakerRegistry = {}, options = {}) {
  if (!segments || !Array.isArray(segments)) return [];
  const preserveGeneratedAudio = options?.preserveGeneratedAudio !== false;
  const healPoisonedVoiceMismatch = options?.healPoisonedVoiceMismatch !== false;

  return segments.map((seg, idx) => {
    const rawName = (seg.speaker || seg.speakerName || 'តួអង្គ').trim();
    const isGeneric = !rawName || rawName === 'តួអង្គ' || rawName.toLowerCase() === 'speaker';
    const canonicalNameId = !isGeneric ? getSpeakerId(rawName) : null;
    const spkId = seg.speakerId || canonicalNameId || getSpeakerId(rawName);
    const normalizedRawLookup = !isGeneric ? normalizeSpeakerLookupKey(rawName) : '';
    const isGenericRole = isNonRecurringSpeakerRole(rawName, spkId);

    // Look up registry entry flexibly (by spkId, canonical ASCII slug, characterId, rawName, or folded aliases)
    const reg = (speakerRegistry && (
      speakerRegistry[spkId] ||
      (canonicalNameId ? speakerRegistry[canonicalNameId] : null) ||
      (!isGeneric ? speakerRegistry[rawName] : null) ||
      Object.values(speakerRegistry).find((r) => {
        if (!r || typeof r !== 'object') return false;
        if (r.speakerId && (r.speakerId === spkId || r.speakerId === seg.speakerId || (canonicalNameId && r.speakerId === canonicalNameId))) return true;
        if (r.id && (r.id === spkId || r.id === seg.speakerId || (canonicalNameId && r.id === canonicalNameId))) return true;
        if (seg.characterId && r.characterId && r.characterId === seg.characterId) return true;
        if (isGeneric) return false;
        const rCandidates = [r.speakerName, r.name, r.khmerName, r.chineseName, ...(Array.isArray(r.aliases) ? r.aliases : [])].filter(Boolean);
        return rCandidates.some((c) => c === rawName || (normalizedRawLookup && normalizeSpeakerLookupKey(c) === normalizedRawLookup));
      })
    )) || null;

    const hasAudioRef = Boolean(seg.audioFile || seg.audioPath || seg.audioUrl);
    const generatedVoice = extractGeneratedVoiceFromSegment(seg);
    const currentDeclaredVoice = seg.voiceOverride || seg.voiceId || seg.khmerVoiceId || seg.voice || '';
    const isAudioReadyState = seg.audioOutdated !== true && seg.ttsStatus !== 'outdated' && !seg.isVoiceSwitching;
    const isVoiceMismatchedWithReadyAudio = Boolean(
      hasAudioRef &&
      generatedVoice &&
      currentDeclaredVoice &&
      currentDeclaredVoice.toLowerCase() !== generatedVoice.toLowerCase() &&
      isAudioReadyState
    );
    // Exact fingerprint of legacy glossary-poisoned clips: voiceId was overwritten without voiceOverride,
    // without genderSource='manual', and without manualCharacterOverridden while ready audio still exists.
    const isLegacyGlossaryPoisoned = Boolean(
      healPoisonedVoiceMismatch &&
      isVoiceMismatchedWithReadyAudio &&
      !seg.voiceOverride &&
      seg.genderSource !== 'manual' &&
      !seg.manualCharacterOverridden
    );
    const hasReadyGeneratedAudio = Boolean(
      preserveGeneratedAudio &&
      hasAudioRef &&
      generatedVoice &&
      isAudioReadyState
    );

    const regIsManualRaw = Boolean(reg?.userOverridden) || reg?.voiceAssignmentSource === 'manual';
    const regIsManual = regIsManualRaw && (!isGenericRole || Boolean(reg?.manualCharacterOverridden));
    const segIsManual = !isLegacyGlossaryPoisoned && (
      Boolean(seg.userOverridden) ||
      seg.voiceAssignmentSource === 'manual' ||
      Boolean(seg.voiceOverride)
    );
    const isManual = segIsManual || regIsManual;

    // Detect character gender identity independently from voice assignment (never override with Khmer dialogue text!)
    const regKnownGender = (reg?.gender === 'FEMALE' || reg?.gender === 'MALE') ? reg.gender : '';
    const segKnownGender = (seg.speakerGender === 'FEMALE' || seg.speakerGender === 'MALE')
      ? seg.speakerGender
      : (seg.voiceAssignmentSource === 'pitch_scan' && (seg.voiceGender === 'female' || seg.voiceGender === 'male')
          ? seg.voiceGender.toUpperCase()
          : '');
    const hasStep1Verified = Boolean(
      seg.speakerStatus === 'verified' ||
      seg.voiceAssignmentSource === 'multimodal_verified' ||
      seg.voiceAssignmentSource === 'series_glossary' ||
      seg.voiceAssignmentSource === 'pitch_scan'
    );
    const titleGender = (isManual || hasStep1Verified) ? 'UNKNOWN' : detectSpeakerGender(rawName, '', '');
    const resolvedSpeakerGender = (isManual || hasStep1Verified) && segKnownGender
      ? segKnownGender
      : (titleGender !== 'UNKNOWN'
          ? titleGender
          : (regKnownGender || segKnownGender || detectSpeakerGender(rawName, seg.gender || seg.voiceGender, '')));
    const resolvedVoiceGender = resolvedSpeakerGender === 'FEMALE' ? 'female' : (resolvedSpeakerGender === 'MALE' ? 'male' : (reg?.voiceGender || 'unknown'));

    // Consistent voice selection priority:
    // 1. Explicit manual segment voice override (never poisoned)
    // 2. Existing ready generated audio on disk (never silently overwrite ready clips on episode open)
    // 3. Explicit manual character voice assignment (non-generic, or explicitly character-overridden)
    // 4. Confirmed series-level character voice assignment (non-generic)
    // 5. Reliable detected character gender (male -> Piseth, female -> Sreymom)
    // 6. Existing valid voice assignment / Default fallback (Piseth)
    const isPitchScanWithGender = seg.voiceAssignmentSource === 'pitch_scan' && Boolean(segKnownGender);
    let voiceId;
    if (segIsManual && (seg.voiceOverride || seg.voiceId || seg.khmerVoiceId || seg.voice)) {
      voiceId = seg.voiceOverride || seg.voiceId || seg.khmerVoiceId || seg.voice;
    } else if (hasReadyGeneratedAudio) {
      voiceId = generatedVoice;
    } else if (regIsManual && (reg?.voiceId || reg?.khmerVoiceId || reg?.voice)) {
      voiceId = reg.voiceId || reg.khmerVoiceId || reg.voice;
    } else if (!isGenericRole && !isPitchScanWithGender && reg?.voiceAssignmentSource === 'series_glossary' && (reg?.voiceId || reg?.khmerVoiceId || reg?.voice)) {
      voiceId = reg.voiceId || reg.khmerVoiceId || reg.voice;
    } else if (resolvedSpeakerGender !== 'UNKNOWN') {
      voiceId = getDefaultVoiceForGender(resolvedSpeakerGender);
    } else {
      voiceId = (!isGenericRole ? (reg?.khmerVoiceId || reg?.voiceId) : null) || seg.khmerVoiceId || seg.voiceId || getDefaultVoiceForGender('MALE');
    }

    const isFemaleVoice = voiceId ? voiceId.toLowerCase().includes('sreymom') : (resolvedVoiceGender === 'female');
    const voiceLabel = isFemaleVoice ? 'ស្រីមុំ (Sreymom)' : 'ពិសិដ្ឋ (Piseth)';
    const avatar = isFemaleVoice ? '👩' : '👨';
    const badgeColor = isFemaleVoice ? '#ec4899' : '#38bdf8';
    const speed = seg.speed || reg?.speed || 'normal';

    const segId = seg.segmentId || seg.id || `seg_${idx + 1}`;
    const origChinese = (seg.chineseText || seg.originalChineseText || seg.originalText || seg.original || seg.chinese || '').trim();
    const khmerTrans = (seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();

    const matchingVariant = voiceId && seg.voiceAudioVariants?.[voiceId]?.provenanceVerified === true
      ? seg.voiceAudioVariants[voiceId]
      : null;
    const stillMismatchedWithDiskAudio = Boolean(
      hasAudioRef &&
      generatedVoice &&
      voiceId &&
      voiceId.toLowerCase() !== generatedVoice.toLowerCase() &&
      !matchingVariant
    );
    const nextAudioOutdated = stillMismatchedWithDiskAudio ? true : Boolean(seg.audioOutdated);
    const nextTtsStatus = stillMismatchedWithDiskAudio
      ? 'outdated'
      : (seg.ttsStatus || (seg.audioFile ? 'ready' : 'pending'));

    // Never stamp a registry-level manual flag onto individual untouched segments as userOverridden=true
    const nextVoiceAssignmentSource = segIsManual
      ? (seg.voiceAssignmentSource || 'manual')
      : (isLegacyGlossaryPoisoned
          ? 'automatic'
          : (hasReadyGeneratedAudio
              ? ((seg.voiceAssignmentSource && seg.voiceAssignmentSource !== 'manual') ? seg.voiceAssignmentSource : 'automatic')
              : (!isGenericRole && !isPitchScanWithGender && reg?.voiceAssignmentSource === 'series_glossary'
                  ? 'series_glossary'
                  : (seg.voiceAssignmentSource && seg.voiceAssignmentSource !== 'manual' ? seg.voiceAssignmentSource : 'automatic'))));

    return {
      ...seg,
      id: segId,
      segmentId: segId,
      chineseText: origChinese,
      originalChineseText: origChinese,
      originalText: origChinese,
      original: origChinese,
      khmerTranslatedText: khmerTrans,
      khmerText: khmerTrans,
      khmer: khmerTrans,
      speaker: rawName,
      speakerName: rawName,
      speakerId: spkId,
      speakerGender: resolvedSpeakerGender,
      voiceGender: resolvedVoiceGender,
      gender: resolvedVoiceGender,
      genderConfidence: reg?.genderConfidence ?? seg.genderConfidence ?? (resolvedVoiceGender === 'unknown' ? 0.5 : 0.85),
      voiceId,
      khmerVoiceId: voiceId,
      voice: voiceId,
      voiceLabel,
      avatar,
      badgeColor,
      voiceAssignmentSource: nextVoiceAssignmentSource,
      userOverridden: segIsManual,
      speed,
      voiceProvider: 'edge-tts',
      translationStatus: seg.translationStatus || (khmerTrans ? 'translated' : (origChinese ? 'review_needed' : 'pending')),
      audioOutdated: nextAudioOutdated,
      ttsStatus: nextTtsStatus,
    };
  });
}

/**
 * Quick Helper: Detect gender (male/female) from speaker name
 */
export function detectGender(speakerName = '') {
  const g = detectSpeakerGender(speakerName);
  if (g === 'FEMALE') return 'female';
  if (g === 'MALE') return 'male';
  return 'male';
}

/**
 * Quick Helper: Map gender to Microsoft Edge Neural voice
 */
export function getVoiceForGender(gender = 'male') {
  const norm = String(gender || '').toLowerCase();
  if (norm === 'female' || norm === 'ស្រី') return 'km-KH-SreymomNeural';
  return 'km-KH-PisethNeural';
}
