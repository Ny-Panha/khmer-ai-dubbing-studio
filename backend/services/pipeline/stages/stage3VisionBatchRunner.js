const fs = require('fs');
const path = require('path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const execFileAsync = promisify(execFile);
const { formatSecondsToTimecode } = require('../pipelineTypes');
const { createAbortError, createSemaphore } = require('../../../utils/asyncSemaphore');
const visionCropSemaphore = createSemaphore(6, 'vision-crop');
const { VISION_CASCADE_MODELS } = require('../../geminiModelCatalog');
const { geminiQuotaTracker } = require('../../geminiQuotaTracker');
const {
  classifyTextEvent,
  consolidateContinuousIntroductionCues,
  isIntroductionCategory,
  isNonSpokenMetadataCategory,
} = require('../../../utils/textEventClassifier');
const { formatOcrRoiCacheTag, buildFfmpegRoiCropFilter } = require('../../ocr/ocrRoiResolver');

function sleepOrAbort(ms, signal) {
  if (!signal) {
    return new Promise((r) => setTimeout(r, ms));
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError('Stage 3 OCR aborted'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError('Stage 3 OCR aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const VALID_SCENE_RELATION_HINTS = new Set([
  'couple',
  'family_elder',
  'workplace',
  'hostile',
  'casual',
  'alone',
]);

const SCENE_RELATION_HINT_ALIASES = {
  intimate: 'couple',
  'intimate/couple': 'couple',
  romantic: 'couple',
  lover: 'couple',
  lovers: 'couple',
  husband_wife: 'couple',
  married: 'couple',
  'family/elder': 'family_elder',
  family: 'family_elder',
  elder: 'family_elder',
  grandparent: 'family_elder',
  grandparent_grandchild: 'family_elder',
  parent: 'family_elder',
  parent_child: 'family_elder',
  office: 'workplace',
  boss: 'workplace',
  boss_staff: 'workplace',
  corporate: 'workplace',
  business: 'workplace',
  'argument/hostile': 'hostile',
  argument: 'hostile',
  fight: 'hostile',
  fighting: 'hostile',
  enemy: 'hostile',
  angry: 'hostile',
  confrontation: 'hostile',
  conflict: 'hostile',
  friend: 'casual',
  friends: 'casual',
  friendly: 'casual',
  peer: 'casual',
  peers: 'casual',
  neutral: 'casual',
  everyday: 'casual',
  inner_thought: 'alone',
  self_monologue: 'alone',
  monologue: 'alone',
  solo: 'alone',
  solitary: 'alone',
  self: 'alone',
};

function normalizeListenerVisualHint(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'null' || lower === 'none' || lower === 'unknown' || lower === 'n/a') {
    return null;
  }
  return trimmed.slice(0, 120);
}

function normalizeSceneRelationHint(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed || trimmed === 'null' || trimmed === 'none' || trimmed === 'unknown' || trimmed === 'n/a') {
    return null;
  }
  const underscored = trimmed.replace(/[\s-]+/g, '_');
  if (VALID_SCENE_RELATION_HINTS.has(underscored)) return underscored;
  if (SCENE_RELATION_HINT_ALIASES[trimmed]) return SCENE_RELATION_HINT_ALIASES[trimmed];
  if (SCENE_RELATION_HINT_ALIASES[underscored]) return SCENE_RELATION_HINT_ALIASES[underscored];
  return null;
}

const defaultCacheDir = path.resolve(__dirname, '../../../uploads/cache');
const OCR_SCOPE_VERSION = 'v6_aspect_aware_custom_roi';

// A final scope check for automatic OCR observations/cues. Missing legacy metadata
// is tolerated only within the versioned, physically cropped OCR pipeline.
const LICENSE_PLATE_OCR_RE = /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领军海空]?[A-Za-z][·•.\-\s]?[A-Za-z0-9]{4,7}$/;

function isBottomDialogueOcrCue(cue = {}) {
  const position = String(cue.position || '').trim().toLowerCase();
  const orientation = String(cue.orientation || '').trim().toLowerCase();
  const region = String(cue.textRegion || '').trim().toLowerCase();
  const text = String(cue.originalChineseText || cue.chineseText || cue.textZh || '').trim();
  if (!text || LICENSE_PLATE_OCR_RE.test(text) ||
      (position && position !== 'bottom_subtitle') ||
      (orientation && orientation !== 'horizontal') ||
      (region && !/(?:^|_)bottom(?:_|$)/.test(region))) return false;
  const category = classifyTextEvent({
    text, textCategory: cue.textCategory, position: 'bottom_subtitle',
    orientation: 'horizontal', textRegion: region, deliveryType: cue.deliveryType,
  });
  return !isNonSpokenMetadataCategory(category) && !isIntroductionCategory(category) &&
    !['time_card', 'story_lore'].includes(category);
}

function scopeBottomOcrObservation(obs) {
  if (!obs) return obs;
  const { secondaryCard: _secondaryCard, ...scoped } = obs;
  if (!scoped.hasText || isBottomDialogueOcrCue(scoped)) return scoped;
  const verified = scoped.isVerified === true && !scoped.ocrFailed;
  return {
    ...scoped, hasText: false, textZh: '', chineseText: '', originalChineseText: '',
    position: 'bottom_subtitle', orientation: 'horizontal', textRegion: 'center_bottom',
    textCategory: 'dialogue', isVerifiedEmpty: verified,
    ocrStatus: verified ? 'verified_empty' : scoped.ocrStatus,
  };
}

// Cloud OCR sees only the same physical ROI as RapidOCR. Keep the original
// extracted image unchanged for Speaker ID and other full-frame consumers.
async function cropBottomOcrJpeg(filePath, signal, ocrRoi = null) {
  if (signal?.aborted) throw createAbortError('Stage 3 OCR aborted');
  const cropFilter = (ocrRoi && typeof ocrRoi.roiYMin === 'number' && typeof ocrRoi.roiYMax === 'number')
    ? buildFfmpegRoiCropFilter(ocrRoi)
    : 'crop=w=iw:h=ih-ceil(ih*0.70):x=0:y=ceil(ih*0.70):exact=1';
  const { stdout } = await execFileAsync(ffmpegInstaller.path, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1', '-filter_threads', '1',
    '-i', filePath, '-vf', cropFilter,
    '-frames:v', '1', '-an', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj444p', '-q:v', '3',
    '-f', 'image2pipe', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 10000, windowsHide: true,
    ...(signal ? { signal } : {}) });
  if (!stdout || stdout.length < 4 || stdout[0] !== 0xff || stdout[1] !== 0xd8) {
    throw new Error('Stage 3 OCR bottom crop failed: no JPEG output');
  }
  return stdout;
}

function getOcrCachePath(videoPath, startOffsetSec = 0, durationSec = 0, modelName = '', cacheDir = defaultCacheDir, ocrEngineMode = '', ocrRoi = null) {
  try {
    // កែពី ../../../../uploads/cache មកជា ../../../uploads/cache ឱ្យត្រូវជាមួយ Stage 1, 4 និង 9
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    const stat = fs.statSync(videoPath);
    const safeBase = path.basename(videoPath).replace(/[^a-zA-Z0-9_-]/g, '_');
    const signature = `${stat.size}_${Math.round(stat.mtimeMs)}`;
    const modeTag = ocrEngineMode ? `_${String(ocrEngineMode).replace(/[^a-zA-Z0-9_-]/g, '_')}` : '';
    const roiPart = formatOcrRoiCacheTag(ocrRoi);
    const roiTag = roiPart ? `_${roiPart}` : '';
    return path.join(cacheDir, `ocr_${OCR_SCOPE_VERSION}_${safeBase}_${signature}_${Math.round(startOffsetSec)}_${Math.round(durationSec)}_${modelName}${modeTag}${roiTag}.json`);
  } catch (_) {
    return null;
  }
}

function getOcrCheckpointPath(videoPath, startOffsetSec = 0, durationSec = 0, cacheDir = defaultCacheDir, ocrRoi = null) {
  try {
    const checkpointDir = path.join(cacheDir, 'ocr_checkpoints');
    if (!fs.existsSync(checkpointDir)) {
      fs.mkdirSync(checkpointDir, { recursive: true });
    }
    const stat = fs.statSync(videoPath);
    const safeBase = path.basename(videoPath).replace(/[^a-zA-Z0-9_-]/g, '_');
    const signature = `${stat.size}_${Math.round(stat.mtimeMs)}`;
    const roiPart = formatOcrRoiCacheTag(ocrRoi);
    const roiTag = roiPart ? `_${roiPart}` : '';
    return path.join(checkpointDir, `ocr_ckpt_${OCR_SCOPE_VERSION}_${safeBase}_${signature}_${Math.round(startOffsetSec)}_${Math.round(durationSec)}${roiTag}.json`);
  } catch (_) {
    return null;
  }
}

function saveOcrCheckpoint(checkpointPath, data) {
  if (!checkpointPath || !data) return false;
  const tempPath = `${checkpointPath}.tmp.${Date.now()}_${process.pid}`;
  try {
    const dir = path.dirname(checkpointPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempPath, checkpointPath);
    return true;
  } catch (err) {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
    console.warn('[Stage 3 OCR] Failed to persist OCR checkpoint atomically:', err.message);
    return false;
  }
}

function loadOcrCheckpoint(checkpointPath) {
  if (!checkpointPath || !fs.existsSync(checkpointPath)) return null;
  try {
    const content = fs.readFileSync(checkpointPath, 'utf8');
    const parsed = JSON.parse(content);
    if (parsed && Array.isArray(parsed.rawObservations)) {
      return parsed;
    }
  } catch (err) {
    console.warn('[Stage 3 OCR] Failed to load checkpoint:', err.message);
  }
  return null;
}

function needsIndependentRead(obs) {
  return !obs.userOverridden && (obs.isDeduped || obs.ocrEngine === 'rapidocr-local');
}

const HANZI_CHAR_REGEX = /[\u3400-\u4dbf\u4e00-\u9fa5]/;

function hasChineseHanzi(str = '') {
  return HANZI_CHAR_REGEX.test(String(str || ''));
}

function extractCueChunkOrigin(sourceCueId = '') {
  const m = String(sourceCueId || '').trim().match(/^cue_(\d+)_\d+_\d+$/);
  return m ? m[1] : null;
}

function isCrossChunkOriginPair(cueA, cueB) {
  const idA = String(cueA?.sourceCueId || '').trim();
  const idB = String(cueB?.sourceCueId || '').trim();
  if (!idA || !idB || idA === idB) return false;
  const originA = extractCueChunkOrigin(idA);
  const originB = extractCueChunkOrigin(idB);
  return Boolean(originA !== null && originB !== null && originA !== originB);
}

function normalizeChineseChars(str = '') {
  return String(str)
    .replace(/[\s\r\n\t,，.。!！?？:：;；"'"'《》「」『』【】〖〗〈〉〔〕［］｛｝()（）—–\-_·、…⋯]/g, '')
    .trim();
}

const ONSCREEN_TIME_CARD_PREFIX_REGEX = /^(?:几个月前|数月前|几年前|数年前|一年前|两年前|三年前|半年前|几天前|数日前|三日前|三天前|三天后|几日后|数日后|片刻后|半晌后|半个时辰后|一炷香后|次日|翌日|多年后|数年后|几月后|半年后|数月后|与此同时|另一边)/;
const ONSCREEN_TIME_CARD_EXACT_REGEX = /^(?:几个月前|数月前|几年前|数年前|一年前|两年前|三年前|半年前|几天前|数日前|三日前|三天前|三天后|几日后|数日后|片刻后|半晌后|半个时辰后|一炷香后|次日|翌日|多年后|数年后|几月后|半年后|数月后|与此同时|另一边)$/;

/**
 * Strip decorative brackets, music notes (♪/♫), and watermark noise from raw OCR subtitle text.
 * If OCR joined a side/corner time-card line with a dialogue line via newline (e.g. "几个月前\n再快一点"),
 * strips the time-card line and preserves only the spoken dialogue line.
 */
function stripDecorativeSubtitleNoise(str = '') {
  let cleaned = String(str || '')
    .replace(/[♪♫♬♩]+/g, '')
    .trim();

  if (cleaned.includes('\n')) {
    const parts = cleaned.split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const nonTimeCardParts = parts.filter((p) => !ONSCREEN_TIME_CARD_EXACT_REGEX.test(p));
      if (nonTimeCardParts.length > 0 && nonTimeCardParts.length < parts.length) {
        cleaned = nonTimeCardParts.join('');
      }
    }
  }

  cleaned = cleaned
    .replace(/^《第[0-9一二三四五六七八九十百千万]+[集话章]》$/, '')
    .replace(/^[【〖『[]([^】〗』\]]+)[】〗』\]]$/, '$1')
    .trim();
  return cleaned;
}

/**
 * Removes persistent on-screen time-card overlay prefixes (e.g. "几个月前") that OCR
 * accidentally glued onto 2+ consecutive spoken dialogue cues (e.g. "几个月前再快一点"
 * followed by "几个月前那位首座正在讲道呢").
 * Never strips single-cue spoken dialogue, preserving natural speech like "一年前我见过他".
 */
function stripRepeatedLeadingTimeCardPrefix(cues = []) {
  if (!Array.isArray(cues) || cues.length < 2) return cues;
  const result = cues.map((c) => ({ ...c }));

  let i = 0;
  while (i < result.length) {
    const textI = String(result[i]?.originalChineseText || result[i]?.chineseText || result[i]?.textZh || '').trim();
    const matchI = textI.match(ONSCREEN_TIME_CARD_PREFIX_REGEX);
    if (!matchI) {
      i++;
      continue;
    }
    const prefix = matchI[0];
    const remI = textI.slice(prefix.length).replace(/^[\s:：,，\-—]+/, '').trim();
    if (remI.length < 2) {
      i++;
      continue;
    }

    let j = i + 1;
    while (j < result.length) {
      const prev = result[j - 1];
      const curr = result[j];
      const gap = (Number(curr.startSec) || 0) - (Number(prev.endSec) || 0);
      const textJ = String(curr?.originalChineseText || curr?.chineseText || curr?.textZh || '').trim();
      const remJ = textJ.startsWith(prefix)
        ? textJ.slice(prefix.length).replace(/^[\s:：,，\-—]+/, '').trim()
        : '';
      if (gap <= 2.0 && textJ.startsWith(prefix) && remJ.length >= 2) {
        j++;
      } else {
        break;
      }
    }

    if (j - i >= 2) {
      for (let k = i; k < j; k++) {
        const orig = String(result[k]?.originalChineseText || result[k]?.chineseText || result[k]?.textZh || '').trim();
        const stripped = orig.slice(prefix.length).replace(/^[\s:：,，\-—]+/, '').trim();
        if (stripped.length >= 2) {
          result[k].textZh = stripped;
          result[k].chineseText = stripped;
          result[k].originalChineseText = stripped;
          if (typeof result[k].ocrSubtitleText === 'string' && result[k].ocrSubtitleText.startsWith(prefix)) {
            result[k].ocrSubtitleText = stripped;
          }
        }
      }
    }
    i = j;
  }

  return result;
}

function sameSubtitleText(a, b) {
  const left = normalizeChineseChars(a);
  return left.length > 0 && left === normalizeChineseChars(b);
}

const NEGATION_FLICKER_CHARS = new Set(['不', '没', '沒', '别', '別', '非', '无', '無', '未', '莫']);
const PRONOUN_FLICKER_CHARS = new Set(['你', '我', '他', '她', '它', '咱', '谁', '誰', '哪']);
const NUMBER_FLICKER_CHARS = new Set(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '百', '千', '万', '萬', '两', '兩']);
const ANTONYM_FLICKER_CHARS = new Set(['上', '下', '左', '右', '前', '后', '後', '大', '小', '多', '少', '早', '晚', '男', '女']);

function isPairedSemanticDifference(chA, chB) {
  if (NEGATION_FLICKER_CHARS.has(chA) || NEGATION_FLICKER_CHARS.has(chB)) return true;
  if (PRONOUN_FLICKER_CHARS.has(chA) && PRONOUN_FLICKER_CHARS.has(chB)) return true;
  if (NUMBER_FLICKER_CHARS.has(chA) && NUMBER_FLICKER_CHARS.has(chB)) return true;
  if (ANTONYM_FLICKER_CHARS.has(chA) && ANTONYM_FLICKER_CHARS.has(chB)) return true;
  return false;
}

/**
 * Picks the cleaner Chinese text between two 1-char OCR flicker variants
 * (e.g. prefers "20万" over "20方", "生日" over "生目", or longer-duration cue).
 */
function shouldPreferFlickerReplacement(prevText = '', cueText = '', prevDur = 0, cueDur = 0) {
  if (/\d方/.test(prevText) && /\d万/.test(cueText)) return true;
  if (/\d万/.test(prevText) && /\d方/.test(cueText)) return false;
  if (prevText.includes('生目') && cueText.includes('生日')) return true;
  if (prevText.includes('生日') && cueText.includes('生目')) return false;
  return cueDur > prevDur;
}

/**
 * Detects a single-character OCR glyph flicker between two continuous reads of the same
 * Chinese subtitle (e.g. "大小姐你是不是又憨了什么坏" vs "大小姐你是不是又憋了什么坏",
 * "过生目也没什么好处" vs "过生日也没什么好处", "姐怪不得林川管你要20方" vs "姐怪不得林川管你要20万").
 * Strictly requires identical normalized length >= 6 and exactly 1 non-semantic substitution.
 */
function isSingleCharOcrFlickerMatch(a = '', b = '') {
  const normA = normalizeChineseChars(a);
  const normB = normalizeChineseChars(b);
  if (!normA || !normB || normA === normB) return false;
  if (normA.length < 6 || normA.length !== normB.length) return false;
  if (!/[\u4e00-\u9fa5]/.test(normA) || !/[\u4e00-\u9fa5]/.test(normB)) return false;

  let diffIdx = -1;
  for (let i = 0; i < normA.length; i++) {
    if (normA[i] !== normB[i]) {
      if (diffIdx !== -1) return false; // More than 1 char differs
      diffIdx = i;
    }
  }
  if (diffIdx === -1) return false;
  if (isPairedSemanticDifference(normA[diffIdx], normB[diffIdx])) {
    return false;
  }
  return true;
}

function isExactChineseSubtitleMatch(a = '', b = '') {
  const normA = normalizeChineseChars(a);
  const normB = normalizeChineseChars(b);
  return normA.length > 0 && normA === normB;
}

function getChineseLcsLength(a = '', b = '') {
  let previous = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const current = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      current[j] = a[i - 1] === b[j - 1]
        ? previous[j - 1] + 1
        : Math.max(previous[j], current[j - 1]);
    }
    previous = current;
  }
  return previous[b.length];
}

function hasConflictingSemanticMarkers(a = '', b = '') {
  const negationChars = ['不', '没', '沒', '别', '別', '非', '无', '無', '未', '莫'];
  if (negationChars.some((char) => a.includes(char) !== b.includes(char))) return true;

  const antonymPairs = [['上', '下'], ['左', '右'], ['前', '后'], ['大', '小'], ['多', '少'], ['早', '晚'], ['男', '女']];
  if (antonymPairs.some(([left, right]) =>
    (a.includes(left) && b.includes(right) && !b.includes(left)) ||
    (a.includes(right) && b.includes(left) && !b.includes(right))
  )) return true;

  const pronounChars = ['你', '我', '他', '她', '它', '咱', '谁', '誰', '哪'];
  const pronounsA = pronounChars.filter((char) => a.includes(char));
  const pronounsB = pronounChars.filter((char) => b.includes(char));
  if (pronounsA.length > 0 && pronounsB.length > 0 &&
      !pronounsA.some((char) => pronounsB.includes(char))) return true;

  const numberTokensA = a.match(/[0-9零〇一二两兩三四五六七八九十百千万萬亿億]+/g) || [];
  const numberTokensB = b.match(/[0-9零〇一二两兩三四五六七八九十百千万萬亿億]+/g) || [];
  return numberTokensA.length > 0 && numberTokensA.length === numberTokensB.length &&
    numberTokensA.some((token, index) =>
      !numberTokensB[index].includes(token) && !token.includes(numberTokensB[index])
    );
}

function isFuzzyChineseOcrDuplicate(a = '', b = '') {
  const normA = normalizeChineseChars(a);
  const normB = normalizeChineseChars(b);
  if (normA.length < 4 || normB.length < 4 ||
      !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(normA) ||
      !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(normB) ||
      hasConflictingSemanticMarkers(normA, normB)) {
    return false;
  }

  if (normA.includes(normB) || normB.includes(normA)) return true;
  return getChineseLcsLength(normA, normB) / Math.max(normA.length, normB.length) >= 0.65;
}

function getOcrCueText(cue = {}) {
  return String(cue.originalChineseText || cue.chineseText || cue.textZh || cue.text || '').trim();
}

function mergeFuzzyOcrCuePair(first, second) {
  const firstText = getOcrCueText(first);
  const secondText = getOcrCueText(second);
  const firstStart = Number(first.startSec) || 0;
  const secondStart = Number(second.startSec) || 0;
  const firstEnd = Number(first.endSec) || firstStart;
  const secondEnd = Number(second.endSec) || secondStart;
  const firstNormLength = normalizeChineseChars(firstText).length;
  const secondNormLength = normalizeChineseChars(secondText).length;
  const preferSecond = secondNormLength > firstNormLength ||
    (secondNormLength === firstNormLength &&
      (shouldPreferFlickerReplacement(
        firstText,
        secondText,
        Math.max(0, firstEnd - firstStart),
        Math.max(0, secondEnd - secondStart)
      ) || (isSingleCharOcrFlickerMatch(firstText, secondText) && secondEnd - secondStart > firstEnd - firstStart)));
  const preferredCue = preferSecond ? second : first;
  const preferredText = getOcrCueText(preferredCue);
  const startSec = Math.min(firstStart, secondStart);
  const endSec = Math.max(firstEnd, secondEnd);
  const merged = {
    ...first,
    startSec,
    endSec,
    duration: parseFloat(Math.max(0.35, endSec - startSec).toFixed(2)),
    textZh: preferredText,
    originalChineseText: preferredText,
    chineseText: preferredText,
  };

  if (typeof first.sourceStartSec === 'number' || typeof second.sourceStartSec === 'number') {
    merged.sourceStartSec = Math.min(
      typeof first.sourceStartSec === 'number' ? first.sourceStartSec : startSec,
      typeof second.sourceStartSec === 'number' ? second.sourceStartSec : startSec
    );
  }
  if (typeof first.sourceEndSec === 'number' || typeof second.sourceEndSec === 'number') {
    merged.sourceEndSec = Math.max(
      typeof first.sourceEndSec === 'number' ? first.sourceEndSec : endSec,
      typeof second.sourceEndSec === 'number' ? second.sourceEndSec : endSec
    );
  }
  if (Number.isFinite(first.frameCount) || Number.isFinite(second.frameCount)) {
    merged.frameCount = (Number(first.frameCount) || 0) + (Number(second.frameCount) || 0);
  }
  if (first.genderVotes || second.genderVotes) {
    merged.genderVotes = { ...(first.genderVotes || {}) };
    for (const [gender, votes] of Object.entries(second.genderVotes || {})) {
      merged.genderVotes[gender] = (merged.genderVotes[gender] || 0) + (Number(votes) || 0);
    }
  }
  if (first.ocrConfidence === 'low' || second.ocrConfidence === 'low') {
    merged.ocrConfidence = 'low';
    merged.reviewNeeded = true;
    merged.ocrDisagreement = true;
    merged.uncertainOcr = true;
  } else if (preferredCue.ocrConfidence) {
    merged.ocrConfidence = preferredCue.ocrConfidence;
  }
  const mergedListenerHint = normalizeListenerVisualHint(first.listenerVisualHint)
    || normalizeListenerVisualHint(second.listenerVisualHint);
  if (mergedListenerHint) {
    merged.listenerVisualHint = mergedListenerHint;
  }
  const mergedSceneHint = normalizeSceneRelationHint(first.sceneRelationHint)
    || normalizeSceneRelationHint(second.sceneRelationHint);
  if (mergedSceneHint) {
    merged.sceneRelationHint = mergedSceneHint;
  }
  if (!merged.addressee && second.addressee) merged.addressee = second.addressee;
  if (!merged.addresseeId && second.addresseeId) merged.addresseeId = second.addresseeId;
  if (!merged.relationshipType && second.relationshipType) merged.relationshipType = second.relationshipType;
  if (!merged.pronounPair && second.pronounPair) merged.pronounPair = second.pronounPair;
  return merged;
}

function deduplicateFuzzyOcrCues(rawCues = [], { maxGapSec = 1.5, windowGapSec = 2.5 } = {}) {
  if (!Array.isArray(rawCues) || rawCues.length < 2) {
    return Array.isArray(rawCues) ? [...rawCues] : [];
  }
  const sorted = [...rawCues].sort((a, b) => (Number(a?.startSec) || 0) - (Number(b?.startSec) || 0));
  const merged = [];
  const gapBetween = (a, b) => (Number(b?.startSec) || 0) - (Number(a?.endSec ?? a?.startSec) || 0);
  const canMerge = (a, b, maxGap) => gapBetween(a, b) <= maxGap &&
    isFuzzyChineseOcrDuplicate(getOcrCueText(a), getOcrCueText(b));

  for (let i = 0; i < sorted.length;) {
    const current = sorted[i];
    if (merged.length === 0) {
      merged.push(current);
      i += 1;
      continue;
    }

    const previous = merged[merged.length - 1];
    const next = sorted[i + 1];
    const collapseWindow = next &&
      gapBetween(previous, next) <= windowGapSec &&
      canMerge(previous, next, windowGapSec) &&
      (canMerge(previous, current, windowGapSec) || canMerge(current, next, windowGapSec));

    if (collapseWindow) {
      merged[merged.length - 1] = mergeFuzzyOcrCuePair(
        mergeFuzzyOcrCuePair(previous, current),
        next
      );
      i += 2;
      continue;
    }

    if (canMerge(previous, current, maxGapSec)) {
      merged[merged.length - 1] = mergeFuzzyOcrCuePair(previous, current);
      i += 1;
      continue;
    }

    merged.push(current);
    i += 1;
  }

  return merged;
}

function computeNormalizedLevenshtein(s1 = '', s2 = '') {
  if (s1 === s2) return 0;
  const m = s1.length;
  const n = s2.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

function areChineseTextsEquivalent(a = '', b = '') {
  const normA = normalizeChineseChars(a);
  const normB = normalizeChineseChars(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  // For Khmer or non-Chinese scripts, equivalence is exact normalized equality (prevents false phonetic character overlap)
  const hasChinese = /[\u4e00-\u9fa5]/.test(normA) && /[\u4e00-\u9fa5]/.test(normB);
  if (!hasChinese) {
    return false;
  }

  // Only allow ordered edit-distance tolerance for longer lines (>= 6 chars) to absorb minor ASR/OCR homophone noise
  // without merging short lines or 1-char negation differences (e.g. "我相信你" vs "我不相信你", "凶兆" vs "有一些凶兆").
  const minL = Math.min(normA.length, normB.length);
  const maxL = Math.max(normA.length, normB.length);
  if (minL >= 6 && minL / maxL >= 0.75) {
    const dist = computeNormalizedLevenshtein(normA, normB);
    if (1 - dist / maxL >= 0.78) return true;
  }
  return false;
}

const CASCADE_VISION_MODELS = VISION_CASCADE_MODELS;
const visionModelCooldownMap = new Map();

/**
 * Distinguishes HTTP 429, 503, 504, network failures, true client timeouts, and auth errors.
 */
function classifyVisionError(err) {
  if (!err) return { type: 'UNKNOWN', isRetryable: false, status: 0, message: '' };
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') {
    return { type: 'ABORT', isRetryable: false, status: 0, message: err.message || 'Aborted' };
  }
  const status = Number(err.status || err.statusCode || err.code) || 0;
  const rawMsg = String(err.message || err.toString() || '');
  const msgUpper = rawMsg.toUpperCase();

  // True client-side deadline or timeout
  if (
    msgUpper.includes('TIMEOUT: GEMINI VISION OCR') ||
    err.name === 'TimeoutError' ||
    err.code === 'ETIMEDOUT'
  ) {
    return { type: 'CLIENT_TIMEOUT', isRetryable: true, status: 504, message: rawMsg };
  }
  // Server-side gateway timeout
  if (status === 504 || msgUpper.includes('504') || msgUpper.includes('GATEWAY TIMEOUT') || msgUpper.includes('DEADLINE_EXCEEDED')) {
    return { type: 'SERVER_TIMEOUT', isRetryable: true, status: 504, message: rawMsg };
  }
  // Service Unavailable / High demand / Overloaded
  if (status === 503 || msgUpper.includes('503') || msgUpper.includes('UNAVAILABLE') || msgUpper.includes('HIGH DEMAND') || msgUpper.includes('OVERLOADED')) {
    return { type: 'SERVICE_UNAVAILABLE', isRetryable: true, status: 503, message: rawMsg };
  }
  // Rate limit / Resource exhausted
  if (
    status === 429 ||
    msgUpper.includes('429') ||
    msgUpper.includes('RESOURCE_EXHAUSTED') ||
    msgUpper.includes('RESOURCE HAS BEEN EXHAUSTED') ||
    msgUpper.includes('RATE LIMIT') ||
    msgUpper.includes('TOO MANY REQUESTS') ||
    msgUpper.includes('CHECK QUOTA')
  ) {
    return { type: 'RATE_LIMIT', isRetryable: true, status: 429, message: rawMsg };
  }
  // Network / Socket errors
  if (
    msgUpper.includes('ECONNRESET') ||
    msgUpper.includes('ENOTFOUND') ||
    msgUpper.includes('EAI_AGAIN') ||
    msgUpper.includes('FETCH FAILED') ||
    msgUpper.includes('NETWORK')
  ) {
    return { type: 'NETWORK_ERROR', isRetryable: true, status: 0, message: rawMsg };
  }
  // Auth errors
  if (status === 401 || status === 403 || msgUpper.includes('UNAUTHENTICATED') || msgUpper.includes('PERMISSION_DENIED')) {
    return { type: 'AUTH_ERROR', isRetryable: false, status, message: rawMsg };
  }

  return { type: 'OTHER', isRetryable: false, status, message: rawMsg };
}

/**
 * Respect server-provided Retry-After / RetryInfo when available.
 */
function extractRetryDelayMs(err, fallbackMs = 1500) {
  if (!err) return fallbackMs;
  const headerVal = err.response?.headers?.get?.('retry-after') || err.headers?.['retry-after'];
  if (headerVal) {
    const parsed = Number(headerVal);
    if (!isNaN(parsed) && parsed > 0) {
      return Math.min(30000, Math.max(1000, Math.ceil(parsed * 1000)));
    }
  }
  const details = err.statusDetails || err.details;
  if (Array.isArray(details)) {
    for (const d of details) {
      if (d && (d['@type']?.includes('RetryInfo') || d.retryDelay)) {
        const sec = typeof d.retryDelay === 'string' ? parseFloat(d.retryDelay) : Number(d.retryDelay?.seconds || 0);
        if (!isNaN(sec) && sec > 0) {
          return Math.min(30000, Math.max(1000, Math.ceil(sec * 1000)));
        }
      }
    }
  }
  const match = String(err.message || '').match(/retry\s+(?:in\s+)?(\d+(?:\.\d+)?)\s*s/i) ||
    String(err.message || '').match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (match) {
    const sec = parseFloat(match[1]);
    if (!isNaN(sec) && sec > 0) {
      return Math.min(30000, Math.max(1000, Math.ceil(sec * 1000)));
    }
  }
  return fallbackMs;
}

/**
 * Checks if an OCR vision error is retryable / temporary (429, 503, 504 Deadline Exceeded, timeouts).
 */
function isRetryableVisionError(err) {
  const classified = classifyVisionError(err);
  return classified.isRetryable;
}

function isTimeoutOrOverloadError(err) {
  const classified = classifyVisionError(err);
  return classified.type === 'SERVICE_UNAVAILABLE' ||
    classified.type === 'SERVER_TIMEOUT' ||
    classified.type === 'CLIENT_TIMEOUT' ||
    classified.type === 'NETWORK_ERROR';
}

let lastSuccessfulVisionModel = null;

/**
 * Helper: Call Gemini Vision with bounded retry/backoff, model cooldown handling,
 * and cancellation support for client timeouts and user aborts.
 * Point 1 & Point 2: Uses last successful model first, fast-splits large batches on timeout (<=16s),
 * and limits retries on cascade fallback models.
 */
async function callGeminiVisionWithRetry(
  aiClient,
  modelName,
  contents,
  maxRetries = 2,
  signal = null,
  onModelSuccess = null,
  batchMeta = {}
) {
  const isLastHealthy = lastSuccessfulVisionModel && (visionModelCooldownMap.get(lastSuccessfulVisionModel) || 0) <= Date.now();
  const preferred = isLastHealthy
    ? lastSuccessfulVisionModel
    : (modelName || geminiQuotaTracker.getPreferredPrimaryModel(CASCADE_VISION_MODELS[0]));
  const otherModels = CASCADE_VISION_MODELS.filter((m) => m !== preferred);
  const poolKeys = Array.isArray(aiClient?.pool?.keys) ? aiClient.pool.keys : [];
  const allCandidateModels = [preferred, ...otherModels];
  const now = Date.now();

  const prioritized = poolKeys.length > 0
    ? geminiQuotaTracker.prioritizeAvailableModels(allCandidateModels, poolKeys, now)
    : allCandidateModels;

  const topCandidates = prioritized.slice(0, 4);
  // Filter models not currently in cooldown
  let candidateList = topCandidates.filter((m) => (visionModelCooldownMap.get(m) || 0) <= Date.now());

  const telemetry = batchMeta?.telemetry || null;

  // If all models are in temporary cooldown, wait for shortest cooldown (Requirement 14)
  if (candidateList.length === 0 && topCandidates.length > 0) {
    const earliestExpiry = Math.min(...topCandidates.map((m) => visionModelCooldownMap.get(m) || 0));
    const waitMs = Math.min(10000, Math.max(1000, earliestExpiry - Date.now()));
    console.warn(`[Stage 3 OCR] ⏳ All cascade models in temporary cooldown. Waiting ${waitMs}ms before retrying...`);
    if (telemetry) telemetry.retrySleepMs = (telemetry.retrySleepMs || 0) + waitMs;
    await sleepOrAbort(waitMs, signal);
    visionModelCooldownMap.delete(preferred);
    candidateList = topCandidates.filter((m) => (visionModelCooldownMap.get(m) || 0) <= Date.now());
    if (candidateList.length === 0) candidateList = [preferred];
  }

  let lastErr = null;
  let classifiedLastErr = null;

  const explicitSize = Number(batchMeta?.batchSize);
  const batchSize = !isNaN(explicitSize) && explicitSize > 0
    ? explicitSize
    : (Array.isArray(contents)
        ? Math.max(1, contents.filter((c) => c && c.inlineData).length || contents.length)
        : 1);
  const fastSplitOnTimeout = Boolean(batchMeta?.fastSplitOnTimeout);

  // Point 1: 16s deadline for normal batches, 12s for sub-batches <= 4 (prevents 25s hangs)
  const timeoutMs = batchSize <= 4 ? 12000 : 16000;

  for (const currentModel of candidateList) {
    let attempt = 0;
    // For fallback models in cascade, limit to 1 attempt to fail fast and trigger batch split
    const modelMaxAttempts = (currentModel === candidateList[0]) ? maxRetries : 1;

    while (attempt < modelMaxAttempts) {
      if (signal?.aborted) {
        throw createAbortError('Stage 3 OCR aborted');
      }

      const abortController = new AbortController();
      let timeoutId = null;

      const onSignalAbort = () => {
        abortController.abort(signal?.reason || createAbortError('Stage 3 OCR aborted'));
      };
      if (signal) {
        signal.addEventListener('abort', onSignalAbort, { once: true });
      }

      timeoutId = setTimeout(() => {
        const tErr = new Error(`Timeout: Gemini Vision OCR on ${currentModel} exceeded ${timeoutMs}ms deadline`);
        tErr.name = 'TimeoutError';
        tErr.code = 'ETIMEDOUT';
        abortController.abort(tErr);
      }, timeoutMs);

      let abortReject;
      const abortPromise = new Promise((_, reject) => { abortReject = reject; });
      const onAbortEvent = () => {
        abortReject(abortController.signal.reason || createAbortError('Stage 3 OCR aborted'));
      };
      abortController.signal.addEventListener('abort', onAbortEvent, { once: true });

      const callStart = Date.now();
      try {
        if (telemetry) telemetry.attempts = (telemetry.attempts || 0) + 1;
        const callPromise = aiClient.models.generateContent({
          model: currentModel,
          contents,
          config: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            abortSignal: abortController.signal,
          },
        });

        const resp = await Promise.race([callPromise, abortPromise]);
        if (telemetry) {
          telemetry.apiTotalMs = (telemetry.apiTotalMs || 0) + (Date.now() - callStart);
          telemetry.successfulCalls = (telemetry.successfulCalls || 0) + 1;
          const um = resp?.usageMetadata || resp?.response?.usageMetadata || null;
          if (um) {
            telemetry.promptTokens = (telemetry.promptTokens || 0) + (Number(um.promptTokenCount ?? um.inputTokens ?? 0) || 0);
            telemetry.outputTokens = (telemetry.outputTokens || 0) + (Number(um.candidatesTokenCount ?? um.outputTokens ?? 0) || 0);
            telemetry.totalTokens = (telemetry.totalTokens || 0) + (Number(um.totalTokenCount ?? 0) || 0);
          }
        }
        clearTimeout(timeoutId);
        abortController.signal.removeEventListener('abort', onAbortEvent);
        if (signal) signal.removeEventListener('abort', onSignalAbort);

        // Success: record model as lastSuccessfulVisionModel & clear cooldown
        lastSuccessfulVisionModel = currentModel;
        visionModelCooldownMap.delete(currentModel);
        try {
          geminiQuotaTracker.recordModelProbeStatus(currentModel, { statusCode: 200, latencyMs: 1000 });
        } catch (_) {}

        if (typeof onModelSuccess === 'function') {
          onModelSuccess(currentModel);
        }
        return resp;
      } catch (err) {
        if (telemetry) telemetry.apiTotalMs = (telemetry.apiTotalMs || 0) + (Date.now() - callStart);
        if (timeoutId) clearTimeout(timeoutId);
        abortController.signal.removeEventListener('abort', onAbortEvent);
        if (signal) signal.removeEventListener('abort', onSignalAbort);

        if (signal?.aborted || err?.name === 'AbortError' || abortController.signal?.reason?.name === 'AbortError') {
          throw createAbortError('Stage 3 OCR aborted');
        }

        lastErr = err;
        attempt++;
        const classified = classifyVisionError(err);
        classifiedLastErr = classified;

        if (!classified.isRetryable) {
          throw err;
        }

        // Point 2: Fast Batch Splitting on Timeout:
        // If a multi-frame batch (> 4 frames) times out, don't waste 200s cascading through all models!
        // Immediately throw so the scheduler fast-splits the batch into smaller halves (8+7).
        if (fastSplitOnTimeout && batchSize > 4 && (classified.type === 'CLIENT_TIMEOUT' || classified.type === 'SERVER_TIMEOUT')) {
          console.warn(`[Stage 3 OCR] ⚡ Batch of ${batchSize} frames timed out on ${currentModel} (${timeoutMs}ms). Fast-splitting batch into smaller halves...`);
          const splitErr = new Error(`Batch timeout on ${currentModel} (${batchSize} frames). Fast-splitting batch.`);
          splitErr.name = 'TimeoutError';
          splitErr.code = 'ERR_BATCH_TIMEOUT';
          splitErr.fastSplit = true;
          splitErr.status = 504;
          throw splitErr;
        }

        const serverRetryDelay = extractRetryDelayMs(err, Math.min(2500, 1000 * Math.pow(1.5, attempt)));

        if (attempt < modelMaxAttempts) {
          console.warn(`[Stage 3 OCR] Model ${currentModel} hit ${classified.type} (${err.message}). Retrying in ${serverRetryDelay}ms (attempt ${attempt}/${modelMaxAttempts})...`);
          if (telemetry) telemetry.retrySleepMs = (telemetry.retrySleepMs || 0) + serverRetryDelay;
          await sleepOrAbort(serverRetryDelay, signal);
        } else {
          // Model exhausted its attempts -> set cooldown (15s) and cascade to next model
          const modelCdMs = Math.max(15000, serverRetryDelay);
          visionModelCooldownMap.set(currentModel, Date.now() + modelCdMs);
          try {
            geminiQuotaTracker.recordModelProbeStatus(currentModel, {
              statusCode: classified.status || 503,
              message: err.message,
              latencyMs: 15000,
            });
          } catch (_) {}
          console.warn(`[Stage 3 OCR] Model ${currentModel} failed after ${modelMaxAttempts} attempt(s) (${err.message}). Cascading to next candidate model...`);
          break;
        }
      }
    }
  }

  const finalErr = new Error(`All cascade Gemini models exceeded quota/rate limits or timed out (429/503/504): ${lastErr?.message || 'unknown error'}`);
  if (classifiedLastErr) {
    finalErr.classification = classifiedLastErr.type;
    finalErr.statusCode = classifiedLastErr.status;
  }
  throw finalErr;
}

/**
 * Helper: Parse Gemini Vision JSON response and return frame observations.
 * Distinguishes verified empty subtitle frames from failed or missing OCR responses.
 * Never classifies OCR failure or missing frame responses as verified completed frames.
 */
function parseVisionResponseFrames(resp, batchFrames = [], _options = {}) {
  // Never auto-verify omitted/failed frames as completed_empty (Req #11).
  const autoVerifyOmitted = false;
  const rawText = typeof resp?.text === 'function' ? resp.text() : resp?.text;
  const clean = String(rawText || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  let parsed = {};
  try {
    parsed = JSON.parse(clean);
  } catch (_jsonErr) {
    parsed = { frames: [] };
  }
  const returnedFrames = Array.isArray(parsed?.frames) ? parsed.frames : [];
  const claimedIndices = new Set();

  const batchObservations = [];
  for (let fIdx = 0; fIdx < batchFrames.length; fIdx++) {
    const batchFrame = batchFrames[fIdx];
    const targetTime = parseFloat(Number(batchFrame.timestampSec).toFixed(2));

    // 1. First try matching by timestamp within 0.20s tolerance
    let matchedIdx = -1;
    for (let rIdx = 0; rIdx < returnedFrames.length; rIdx++) {
      if (claimedIndices.has(rIdx)) continue;
      const rf = returnedFrames[rIdx];
      if (rf && typeof rf.timestampSec === 'number' && !isNaN(rf.timestampSec)) {
        if (Math.abs(rf.timestampSec - targetTime) <= 0.20) {
          matchedIdx = rIdx;
          break;
        }
      }
    }

    // 2. Fallback to positional index if not matched by timestamp
    if (matchedIdx === -1 && fIdx < returnedFrames.length && !claimedIndices.has(fIdx)) {
      const cand = returnedFrames[fIdx];
      if (!cand || typeof cand.timestampSec !== 'number' || isNaN(cand.timestampSec) || Math.abs(cand.timestampSec - targetTime) <= 0.50) {
        matchedIdx = fIdx;
      }
    }

    if (matchedIdx !== -1) {
      claimedIndices.add(matchedIdx);
      const f = returnedFrames[matchedIdx] || {};

      const hasExplicitHasText = typeof f.hasText === 'boolean';
      const rawChinese = String(f.textZh || f.chineseText || '').trim();
      const cText = stripDecorativeSubtitleNoise(rawChinese);
      const cleanChineseLen = hasChineseHanzi(cText) ? normalizeChineseChars(cText).length : 0;

      // If entry is empty object or missing explicit boolean / text, treat as missing response (or completed_empty in auto-verify mode)
      if (!hasExplicitHasText && cleanChineseLen === 0 && !f.position && !f.visualGender && !f.speakerGender) {
        if (autoVerifyOmitted) {
          batchObservations.push({
            timestampSec: targetTime,
            reportedSec: targetTime,
            hasText: false,
            textZh: '',
            chineseText: '',
            position: 'bottom_subtitle',
            isSharp: true,
            visualGender: 'unknown',
            speakerGender: 'unknown',
            speakerVisualHint: '',
            listenerVisualHint: null,
            sceneRelationHint: null,
            deliveryType: 'dialogue',
            genderConfidence: 0.5,
            ocrStatus: 'completed_empty',
            ocrFailed: false,
            isVerified: true,
            isVerifiedEmpty: true,
            reviewNeeded: false,
            uncertainOcr: false,
            failureReason: null,
          });
        } else {
          batchObservations.push({
            timestampSec: targetTime,
            reportedSec: targetTime,
            hasText: false,
            textZh: '',
            chineseText: '',
            position: 'bottom_subtitle',
            isSharp: false,
            visualGender: 'unknown',
            speakerGender: 'UNKNOWN',
            speakerVisualHint: '',
            listenerVisualHint: null,
            sceneRelationHint: null,
            deliveryType: 'dialogue',
            genderConfidence: 0.5,
            ocrStatus: 'missing',
            ocrFailed: true,
            isVerified: false,
            isVerifiedEmpty: false,
            reviewNeeded: true,
            uncertainOcr: true,
            failureReason: 'Model response omitted evaluation for this frame',
          });
        }
        continue;
      }

      const hasCleanText = Boolean(cleanChineseLen > 0 && f.hasText !== false);
      const isVerifiedEmpty = Boolean(f.hasText === false && cleanChineseLen === 0);
      const tSec = typeof f.timestampSec === 'number' && !isNaN(f.timestampSec)
        ? parseFloat(f.timestampSec.toFixed(2))
        : targetTime;

      const rawGender = String(f.visualGender || f.speakerGender || 'unknown').toLowerCase();
      const validGender = rawGender === 'female' ? 'female' : (rawGender === 'male' ? 'male' : 'unknown');
      const conf = typeof f.genderConfidence === 'number' && !isNaN(f.genderConfidence)
        ? Math.min(1.0, Math.max(0.0, f.genderConfidence))
        : (validGender === 'unknown' ? 0.5 : 0.85);
      const speakerVisualHint = String(f.speakerVisualHint || '').trim();
      const listenerVisualHint = normalizeListenerVisualHint(f.listenerVisualHint);
      const sceneRelationHint = normalizeSceneRelationHint(f.sceneRelationHint);
      const rawOrientation = String(f.orientation || 'horizontal').toLowerCase();
      const validOrientation = rawOrientation === 'vertical' ? 'vertical' : 'horizontal';
      const validTextRegion = String(f.textRegion || 'center_bottom').trim().toLowerCase();
      const isNonBottomRegion = ['top_center', 'left_vertical', 'right_vertical', 'full_center', 'corner'].includes(validTextRegion);
      const isTitleOrVertical = f.position === 'title_card' || validOrientation === 'vertical' || isNonBottomRegion;
      const classifiedCategory = (hasCleanText && !isTitleOrVertical)
        ? classifyTextEvent({
            text: cText,
            textCategory: f.textCategory,
            position: 'bottom_subtitle',
            orientation: 'horizontal',
            textRegion: validTextRegion,
            deliveryType: f.deliveryType || 'dialogue',
          })
        : 'dialogue';
      const isNonSpokenMeta = hasCleanText && (isTitleOrVertical || isNonSpokenMetadataCategory(classifiedCategory) || isIntroductionCategory(classifiedCategory) || ['time_card', 'story_lore'].includes(classifiedCategory));
      const effectiveHasText = hasCleanText && !isNonSpokenMeta;
      const effectivePos = 'bottom_subtitle';
      const rawDelivery = String(f.deliveryType || 'dialogue').toLowerCase();
      const validDelivery = ['dialogue', 'inner_thought', 'narration'].includes(rawDelivery) ? rawDelivery : 'dialogue';

      const ocrStatus = effectiveHasText ? 'verified_text' : (isVerifiedEmpty || isNonSpokenMeta ? 'verified_empty' : (hasExplicitHasText ? 'verified_empty' : 'missing'));
      const isVerified = ocrStatus === 'verified_text' || ocrStatus === 'verified_empty';

      batchObservations.push({
        timestampSec: targetTime,
        reportedSec: tSec,
        hasText: effectiveHasText,
        textZh: effectiveHasText ? cText : '',
        chineseText: effectiveHasText ? cText : '',
        position: effectivePos,
        textCategory: effectiveHasText ? classifiedCategory : 'dialogue',
        orientation: 'horizontal',
        textRegion: effectiveHasText ? validTextRegion : 'center_bottom',
        isSharp: f.isSharp !== false,
        visualGender: validGender,
        speakerGender: validGender,
        speakerVisualHint,
        listenerVisualHint,
        sceneRelationHint,
        deliveryType: validDelivery,
        genderConfidence: conf,
        ocrStatus,
        isVerified,
        isVerifiedEmpty: ocrStatus === 'verified_empty',
        ocrFailed: !isVerified,
        reviewNeeded: !isVerified || f.isSharp === false,
        uncertainOcr: !isVerified || f.isSharp === false,
        failureReason: isVerified ? null : 'Uncertain or unverified OCR frame',
      });
    } else {
      // Frame omitted by Gemini
      if (autoVerifyOmitted && returnedFrames.length > 0) {
        batchObservations.push({
          timestampSec: targetTime,
          reportedSec: targetTime,
          hasText: false,
          textZh: '',
          chineseText: '',
          position: 'bottom_subtitle',
          isSharp: true,
          visualGender: 'unknown',
          speakerGender: 'unknown',
          speakerVisualHint: '',
          listenerVisualHint: null,
          sceneRelationHint: null,
          deliveryType: 'dialogue',
          genderConfidence: 0.5,
          ocrStatus: 'completed_empty',
          ocrFailed: false,
          isVerified: true,
          isVerifiedEmpty: true,
          reviewNeeded: false,
          uncertainOcr: false,
          failureReason: null,
        });
      } else {
        batchObservations.push({
          timestampSec: targetTime,
          reportedSec: targetTime,
          hasText: false,
          textZh: '',
          chineseText: '',
          position: 'bottom_subtitle',
          isSharp: false,
          visualGender: 'unknown',
          speakerGender: 'UNKNOWN',
          speakerVisualHint: '',
          listenerVisualHint: null,
          sceneRelationHint: null,
          deliveryType: 'dialogue',
          genderConfidence: 0.5,
          ocrStatus: 'missing',
          ocrFailed: true,
          isVerified: false,
          isVerifiedEmpty: false,
          reviewNeeded: true,
          uncertainOcr: true,
          failureReason: 'Missing frame entry in Gemini response array',
        });
      }
    }
  }
  return batchObservations;
}

/**
 * Stage 3: Extract Chinese Subtitles
 * Inspects candidate frames across the video or chunk using high-coverage sampling,
 * fast FFmpeg streaming frame extraction, and batched Gemini Vision OCR.
 * 
 * @param {object} params
 * @param {string} params.videoPath
 * @param {number} params.durationSec
 * @param {object} params.aiClient - Google Gen AI instance
 * @param {string} [params.modelName='gemini-3.5-flash-lite']
 * @param {number} [params.baseStepSec=0.75] - Default ~0.75s between frames
 * @param {number} [params.startOffsetSec=0] - Offset for chunk processing
 * @param {AbortSignal} [params.signal=null] - Cancellation signal
 * @returns {Promise<{ rawObservations: Array, visualSegments: Array, ocrMeta: object }>}
 */

// Helper: Read an already-cropped OCR-zone JPEG directly (0 extra FFmpeg spawns) while failing closed on missing/invalid data.
async function readPreCroppedOcrJpeg(filePath, signal) {
  if (signal?.aborted) throw createAbortError('Stage 3 OCR aborted');
  const buf = await fs.promises.readFile(filePath);
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error('Stage 3 OCR pre-cropped frame invalid: not a JPEG');
  }
  return buf;
}

// Helper: Build Vision OCR prompt contents for a batch of frames (strictly OCR-zone cropped, OCR-only prompt)
async function buildVisionBatchContents(batch, { signal, ocrRoi = null } = {}) {
  if (!Array.isArray(batch) || batch.length === 0) return null;
  const croppedBuffers = await Promise.all(
    batch.map((item) =>
      item.alreadyCropped === true
        ? readPreCroppedOcrJpeg(item.filePath, signal)
        : visionCropSemaphore.run(() => cropBottomOcrJpeg(item.filePath, signal, ocrRoi), { signal })
    )
  );
  const contents = [];
  for (let i = 0; i < batch.length; i++) {
    const item = batch[i];
    // Fail closed on missing/undecodable input; never send an uncropped frame.
    contents.push({
      text: `[FRAME_TIMESTAMP: ${item.timestampSec.toFixed(2)}s | Timecode: ${formatSecondsToTimecode(item.timestampSec)}]`,
    });
    contents.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: croppedBuffers[i].toString('base64'),
      },
    });
  }
  if (contents.length === 0) return null;

  const yMinPct = Math.round((ocrRoi?.roiYMin ?? 0.70) * 100);
  const yMaxPct = Math.round((ocrRoi?.roiYMax ?? 1.00) * 100);
  const xMinPct = Math.round((ocrRoi?.roiXMin ?? 0.00) * 100);
  const xMaxPct = Math.round((ocrRoi?.roiXMax ?? 1.00) * 100);

  contents.push({
    text: `You are a fast, exact Chinese subtitle OCR engine.
Read ONLY horizontal burned-in Chinese dialogue subtitles inside these ${batch.length} OCR-zone crops (already cropped to Y: ${yMinPct}%–${yMaxPct}%, X: ${xMinPct}%–${xMaxPct}%).

RULES:
1. Read the entire supplied crop as-is. Do NOT infer faces, speaker gender, listeners, or scene context (handled separately by audio pitch).
2. IGNORE watermarks, channel handles, corner IDs, red seals, vertical text fragments, titles/banners, and promo overlays (e.g. "内容虚构切勿带进现实", "下集更精彩", "点赞收藏").
3. If there is NO horizontal Chinese dialogue subtitle in the crop, return "hasText": false, "textZh": "".
4. "isSharp": true if crisply readable, false if motion-blurred or mid-fade.
5. "deliveryType": "dialogue" | "inner_thought" | "narration".
6. Preserve exact Chinese characters. Never invent or skip spoken subtitle text.

Return JSON ONLY:
{
  "frames": [
    {
      "timestampSec": 39.5,
      "hasText": true,
      "textZh": "我们今天必须完成这项工作",
      "isSharp": true,
      "deliveryType": "dialogue"
    }
  ]
}`,
  });
  return contents;
}

// Helper: Execute a single Vision OCR batch with model auto-cascade and cancellation
async function executeSingleVisionBatch(batchFrames, {
  checkAbort,
  geminiRequestedTimes,
  onApiCall,
  aiClient,
  getActiveWorkingModel,
  setActiveWorkingModel,
  signal,
  telemetry,
  fastOcrActive = false,
  ocrRoi = null,
} = {}) {
  if (typeof checkAbort === 'function') checkAbort();
  const contents = await buildVisionBatchContents(batchFrames, { signal, ocrRoi });
  if (typeof checkAbort === 'function') checkAbort();
  if (!contents) return [];

  if (geminiRequestedTimes) {
    for (const frame of batchFrames) geminiRequestedTimes.add(frame.timestampSec);
  }
  if (typeof onApiCall === 'function') onApiCall();

  const currentModel = typeof getActiveWorkingModel === 'function'
    ? getActiveWorkingModel()
    : 'gemini-3.5-flash-lite';
  const resp = await callGeminiVisionWithRetry(
    aiClient,
    currentModel,
    contents,
    2,
    signal,
    (winningModel) => {
      const latestModel = typeof getActiveWorkingModel === 'function' ? getActiveWorkingModel() : currentModel;
      if (winningModel && winningModel !== latestModel) {
        console.log(`[Stage 3 OCR] ⚡ Auto-Cascade switched active model: ${latestModel} -> ${winningModel}`);
        if (typeof setActiveWorkingModel === 'function') setActiveWorkingModel(winningModel);
      }
    },
    { batchSize: batchFrames.length, fastSplitOnTimeout: true, telemetry }
  );
  return parseVisionResponseFrames(resp, batchFrames, { autoVerifyOmitted: fastOcrActive });
}

function deduplicateFastOcrCues(rawCues = [], defaultGender = 'male') {
  if (!Array.isArray(rawCues) || rawCues.length === 0) return [];

  // Consolidate continuous non-dialogue introduction/title events (including OCR fluctuations & edge fragments)
  // BEFORE boundary deduplication while strictly preserving genuine repeated dialogue.
  const preConsolidated = consolidateContinuousIntroductionCues(rawCues, {
    maxGapSec: 0.75,
    dropNonSpokenMetadata: true,
  });
  const sorted = deduplicateFuzzyOcrCues(preConsolidated);
  const deduped = [];

  const defGen = (defaultGender || 'male').toLowerCase() === 'female' ? 'female' : 'male';
  const buildVoiceMeta = (gender) => {
    const isFemale = String(gender || '').toLowerCase() === 'female';
    return isFemale
      ? {
          voiceGender: 'female',
          voiceId: 'km-KH-SreymomNeural',
          voiceLabel: 'ស្រីមុំ (Sreymom)',
          avatar: '👩',
          badgeColor: '#ec4899',
        }
      : {
          voiceGender: 'male',
          voiceId: 'km-KH-PisethNeural',
          voiceLabel: 'ពិសិដ្ឋ (Piseth)',
          avatar: '👨',
          badgeColor: '#3b82f6',
        };
  };

  for (const cue of sorted) {
    const rawCueText = String(
      cue.originalChineseText || cue.chineseText || cue.textZh || cue.text ||
      cue.khmerTranslatedText || cue.khmerText || cue.khmer || ''
    ).trim();
    const cueText = stripDecorativeSubtitleNoise(rawCueText);
    if (!cueText) continue;

    const cStart = parseFloat(Number(cue.startSec || 0).toFixed(2));
    const cEnd = parseFloat(Number(cue.endSec || cStart + 1.25).toFixed(2));

    if (deduped.length === 0) {
      deduped.push({
        ...cue,
        startSec: cStart,
        endSec: cEnd,
        duration: parseFloat(Math.max(0.35, cEnd - cStart).toFixed(2)),
        textZh: cue.textZh || cueText,
        originalChineseText: cue.originalChineseText || cueText,
        chineseText: cue.chineseText || cueText,
        khmerTranslatedText: cue.khmerTranslatedText || cue.khmerText || cue.khmer || '',
        khmerText: cue.khmerText || cue.khmerTranslatedText || cue.khmer || '',
        khmer: cue.khmer || cue.khmerTranslatedText || cue.khmerText || '',
        visualGender: cue.visualGender || 'unknown',
        speakerVisualHint: cue.speakerVisualHint || '',
        listenerVisualHint: normalizeListenerVisualHint(cue.listenerVisualHint),
        sceneRelationHint: normalizeSceneRelationHint(cue.sceneRelationHint),
        deliveryType: cue.deliveryType || 'dialogue',
        source: cue.source || 'visual_ocr',
        evidenceSource: cue.evidenceSource || 'visual_ocr',
        evidenceType: cue.evidenceType || 'visual_only',
      });
      continue;
    }

    const prev = deduped[deduped.length - 1];
    const prevText = String(prev.originalChineseText || prev.chineseText || prev.textZh || '').trim();
    const isExactText = isExactChineseSubtitleMatch(prevText, cueText);
    const isFlickerMatch = !isExactText && isSingleCharOcrFlickerMatch(prevText, cueText);
    const hasDistinctSourceIds = Boolean(prev.sourceCueId && cue.sourceCueId && prev.sourceCueId !== cue.sourceCueId);
    const hasConflictingExplicitGender = Boolean(
      (prev.voiceAssignmentSource === 'srt_gender_tag' || prev.voiceAssignmentSource === 'csv_gender_import') &&
      (cue.voiceAssignmentSource === 'srt_gender_tag' || cue.voiceAssignmentSource === 'csv_gender_import') &&
      prev.voiceGender &&
      cue.voiceGender &&
      prev.voiceGender !== cue.voiceGender
    );
    const allowCrossChunkMerge = !hasDistinctSourceIds || isCrossChunkOriginPair(prev, cue);

    if (!hasConflictingExplicitGender && (isExactText || isFlickerMatch)) {
      const timeDiff = cStart - prev.startSec;
      const isChunkBoundaryRepeat = (Math.abs(timeDiff) <= 0.3) || (cStart < prev.endSec);
      const gap = parseFloat((cStart - prev.endSec).toFixed(2));
      const isContinuous = gap <= 0.25;

      if ((!hasDistinctSourceIds && isContinuous) || (allowCrossChunkMerge && isChunkBoundaryRepeat)) {
        const prevDur = Math.max(0, (prev.endSec || 0) - (prev.startSec || 0));
        const cueDur = Math.max(0, cEnd - cStart);
        if (cEnd > prev.endSec) {
          prev.endSec = parseFloat(Number(cEnd).toFixed(2));
          prev.duration = parseFloat(Math.max(0.35, prev.endSec - prev.startSec).toFixed(2));
          if (typeof prev.sourceEndSec === 'number') {
            prev.sourceEndSec = Math.max(prev.sourceEndSec, prev.endSec);
          }
        }
        const preferCueText = cueText.length > prevText.length ||
          (isFlickerMatch && shouldPreferFlickerReplacement(prevText, cueText, prevDur, cueDur));
        if (preferCueText) {
          prev.textZh = cue.textZh || cueText;
          prev.originalChineseText = cue.originalChineseText || cueText;
          prev.chineseText = cue.chineseText || cueText;
        }
        if (!prev.sourceCueId && cue.sourceCueId) {
          prev.sourceCueId = cue.sourceCueId;
        }
        if (cue.ocrConfidence === 'low') {
          prev.ocrConfidence = 'low';
          prev.reviewNeeded = true;
          prev.ocrDisagreement = true;
          prev.uncertainOcr = true;
        }
        if (prev.visualGender === 'unknown' && cue.visualGender && cue.visualGender !== 'unknown') {
          prev.visualGender = cue.visualGender;
        }
        if (!prev.speakerVisualHint && cue.speakerVisualHint) {
          prev.speakerVisualHint = cue.speakerVisualHint;
        }
        if (!prev.listenerVisualHint && cue.listenerVisualHint) {
          prev.listenerVisualHint = normalizeListenerVisualHint(cue.listenerVisualHint);
        }
        if (!prev.sceneRelationHint && cue.sceneRelationHint) {
          prev.sceneRelationHint = normalizeSceneRelationHint(cue.sceneRelationHint);
        }
        if (!prev.addressee && cue.addressee) prev.addressee = cue.addressee;
        if (!prev.addresseeId && cue.addresseeId) prev.addresseeId = cue.addresseeId;
        if (!prev.relationshipType && cue.relationshipType) prev.relationshipType = cue.relationshipType;
        if (!prev.pronounPair && cue.pronounPair) prev.pronounPair = cue.pronounPair;
        if ((!prev.deliveryType || prev.deliveryType === 'dialogue') && cue.deliveryType && cue.deliveryType !== 'dialogue') {
          prev.deliveryType = cue.deliveryType;
        }
        continue;
      }
    }

    // Prevent overlaps between adjacent cues with different text
    if (cStart < prev.endSec) {
      prev.endSec = parseFloat(Math.max(prev.startSec + 0.35, cStart).toFixed(2));
      prev.duration = parseFloat(Math.max(0.35, prev.endSec - prev.startSec).toFixed(2));
    }

    deduped.push({
      ...cue,
      startSec: cStart,
      endSec: cEnd,
      duration: parseFloat(Math.max(0.35, cEnd - cStart).toFixed(2)),
      textZh: cue.textZh || cueText,
      originalChineseText: cue.originalChineseText || cueText,
      chineseText: cue.chineseText || cueText,
      khmerTranslatedText: cue.khmerTranslatedText || cue.khmerText || cue.khmer || '',
      khmerText: cue.khmerText || cue.khmerTranslatedText || cue.khmer || '',
      khmer: cue.khmer || cue.khmerTranslatedText || cue.khmerText || '',
      visualGender: cue.visualGender || 'unknown',
      speakerVisualHint: cue.speakerVisualHint || '',
      listenerVisualHint: normalizeListenerVisualHint(cue.listenerVisualHint),
      sceneRelationHint: normalizeSceneRelationHint(cue.sceneRelationHint),
      deliveryType: cue.deliveryType || 'dialogue',
      source: cue.source || 'visual_ocr',
      evidenceSource: cue.evidenceSource || 'visual_ocr',
      evidenceType: cue.evidenceType || 'visual_only',
    });
  }

  const cleanedDeduped = stripRepeatedLeadingTimeCardPrefix(deduped);

  return cleanedDeduped.map((seg, idx) => {
    const isUserOverridden = Boolean(seg.userOverridden || seg.manualCharacterOverridden);
    const hasStep1IdentifiedSpeaker = Boolean(
      isUserOverridden ||
      seg.voiceAssignmentSource === 'manual' ||
      seg.voiceAssignmentSource === 'srt_gender_tag' ||
      seg.voiceAssignmentSource === 'csv_gender_import' ||
      seg.voiceAssignmentSource === 'multimodal_verified' ||
      seg.voiceAssignmentSource === 'series_glossary' ||
      seg.voiceAssignmentSource === 'local_system_rule' ||
      seg.voiceAssignmentSource === 'local_acoustic_visual' ||
      seg.speakerStatus === 'verified' ||
      seg.speakerStatus === 'review_needed' ||
      seg.speakerVerified === true ||
      Boolean(seg.speakerEvidence && seg.speakerEvidence.source)
    );
    let resolvedGender;
    let resolvedVoice;
    let voiceMeta;

    if (hasStep1IdentifiedSpeaker) {
      const existingVoice = seg.voiceId || seg.khmerVoiceId || seg.voice || '';
      const rawGender = String(seg.voiceGender || '').toLowerCase();
      if (rawGender === 'female' || rawGender === 'male') {
        resolvedGender = rawGender;
      } else if (seg.speakerStatus === 'review_needed' || seg.speakerGender === 'UNKNOWN') {
        resolvedGender = 'unknown';
      } else if (existingVoice.includes('Sreymom')) {
        resolvedGender = 'female';
      } else if (existingVoice.includes('Piseth')) {
        resolvedGender = 'male';
      } else {
        resolvedGender = defGen;
      }
      voiceMeta = buildVoiceMeta(resolvedGender);
      resolvedVoice = existingVoice || voiceMeta.voiceId;
      if (resolvedGender !== 'unknown') {
        if (resolvedVoice.includes('Sreymom')) {
          voiceMeta = buildVoiceMeta('female');
        } else if (resolvedVoice.includes('Piseth')) {
          voiceMeta = buildVoiceMeta('male');
        }
      }
    } else {
      // Rule 1: Non-overridden Fast OCR defaults ALWAYS re-derive voiceId/khmerVoiceId/voice from final voiceGender
      const rawVisual = String(seg.visualGender || seg.voiceGender || '').toLowerCase();
      if (rawVisual === 'female' || rawVisual === 'male') {
        resolvedGender = rawVisual;
      } else {
        resolvedGender = defGen;
      }
      voiceMeta = buildVoiceMeta(resolvedGender);
      resolvedVoice = voiceMeta.voiceId;
    }

    const resolvedSpeaker = hasStep1IdentifiedSpeaker ? (seg.speaker || seg.speakerName || 'តួអង្គ') : 'តួអង្គ';
    const resolvedSpeakerId = hasStep1IdentifiedSpeaker ? (seg.speakerId || `spk_review_${seg.sourceCueId || idx + 1}`) : `spk_ocr_${idx + 1}`;
    const resolvedUnverified = hasStep1IdentifiedSpeaker
      ? (seg.unverifiedSpeaker !== undefined ? Boolean(seg.unverifiedSpeaker) : (seg.speakerStatus === 'review_needed' || resolvedSpeaker === 'តួអង្គ'))
      : true;

    return {
      ...seg,
      id: idx + 1,
      segmentId: idx + 1,
      start: formatSecondsToTimecode(seg.startSec).substring(0, 5),
      end: formatSecondsToTimecode(seg.endSec).substring(0, 5),
      startTime: formatSecondsToTimecode(seg.startSec).substring(0, 5),
      endTime: formatSecondsToTimecode(seg.endSec).substring(0, 5),
      sourceStartSec: seg.startSec,
      sourceEndSec: seg.endSec,
      speechStartSec: seg.startSec,
      speechEndSec: seg.endSec,
      speechDuration: seg.duration,
      availableSlotDuration: seg.duration,
      slotDuration: seg.duration,

      visualGender: seg.visualGender || 'unknown',
      speakerVisualHint: seg.speakerVisualHint || '',
      listenerVisualHint: normalizeListenerVisualHint(seg.listenerVisualHint),
      sceneRelationHint: normalizeSceneRelationHint(seg.sceneRelationHint),
      deliveryType: seg.deliveryType || 'dialogue',

      ocrConfidence: seg.ocrConfidence || 'high',
      reviewNeeded: Boolean(seg.reviewNeeded),
      ocrDisagreement: Boolean(seg.ocrDisagreement),
      uncertainOcr: Boolean(seg.uncertainOcr || seg.ocrConfidence === 'low'),

      // STEP 3: Speaker/gender (preserve Step 1 multimodal identification if already run)
      speakerSource: hasStep1IdentifiedSpeaker ? (seg.speakerSource || seg.voiceAssignmentSource || 'multimodal_verified') : 'ocr_only',
      unverifiedSpeaker: resolvedUnverified,
      genderConfidence: hasStep1IdentifiedSpeaker ? (seg.genderConfidence ?? null) : null,
      voiceGender: resolvedGender,
      gender: resolvedGender,
      speakerGender: resolvedGender === 'unknown' ? 'UNKNOWN' : resolvedGender.toUpperCase(),
      speaker: resolvedSpeaker,
      speakerName: resolvedSpeaker,
      speakerId: resolvedSpeakerId,
      ...(seg.characterId ? { characterId: seg.characterId } : {}),
      ...(seg.voiceAssignmentSource ? { voiceAssignmentSource: seg.voiceAssignmentSource } : {}),
      ...(seg.speakerStatus ? { speakerStatus: seg.speakerStatus } : {}),
      ...(seg.speakerReviewNeeded !== undefined ? { speakerReviewNeeded: Boolean(seg.speakerReviewNeeded) } : {}),
      ...(seg.speakerEvidence ? { speakerEvidence: seg.speakerEvidence } : {}),
      ...(seg.recognitionConfidence !== undefined ? { recognitionConfidence: seg.recognitionConfidence } : {}),
      ...(seg.recognitionEvidence ? { recognitionEvidence: seg.recognitionEvidence } : {}),
      ...(seg.characterGender ? { characterGender: seg.characterGender } : {}),
      ...(seg.voiceActorTimbre ? { voiceActorTimbre: seg.voiceActorTimbre } : {}),
      voiceId: resolvedVoice,
      khmerVoiceId: resolvedVoice,
      voice: resolvedVoice,
      voiceLabel: voiceMeta.voiceLabel,
      avatar: voiceMeta.avatar,
      badgeColor: voiceMeta.badgeColor,

      audioUrl: null,
      audioFile: null,
      audioFileName: null,
      audioPath: null,
      audioDurationSec: 0,
      rawAudioDur: 0,
      ttsStatus: seg.ttsStatus || (seg.audioFile ? 'ready' : 'pending'),
      status: (seg.translationStatus === 'translated' || seg.khmerTranslatedText || seg.khmerText)
        ? 'translated'
        : (seg.status || 'needs_translation'),
      translationStatus: seg.translationStatus || (
        (seg.khmerTranslatedText || seg.khmerText) ? 'translated' : 'review_needed'
      ),
    };
  });
}

module.exports = {
  OCR_SCOPE_VERSION,
  VALID_SCENE_RELATION_HINTS,
  normalizeListenerVisualHint,
  normalizeSceneRelationHint,
  isBottomDialogueOcrCue,
  scopeBottomOcrObservation,
  sleepOrAbort,
  defaultCacheDir,
  getOcrCachePath,
  getOcrCheckpointPath,
  saveOcrCheckpoint,
  loadOcrCheckpoint,
  needsIndependentRead,
  hasChineseHanzi,
  extractCueChunkOrigin,
  isCrossChunkOriginPair,
  normalizeChineseChars,
  stripDecorativeSubtitleNoise,
  stripRepeatedLeadingTimeCardPrefix,
  sameSubtitleText,
  isSingleCharOcrFlickerMatch,
  shouldPreferFlickerReplacement,
  isExactChineseSubtitleMatch,
  isFuzzyChineseOcrDuplicate,
  deduplicateFuzzyOcrCues,
  areChineseTextsEquivalent,
  CASCADE_VISION_MODELS,
  visionModelCooldownMap,
  classifyVisionError,
  extractRetryDelayMs,
  isRetryableVisionError,
  isTimeoutOrOverloadError,
  callGeminiVisionWithRetry,
  parseVisionResponseFrames,
  buildVisionBatchContents,
  executeSingleVisionBatch,
  deduplicateFastOcrCues,
};
