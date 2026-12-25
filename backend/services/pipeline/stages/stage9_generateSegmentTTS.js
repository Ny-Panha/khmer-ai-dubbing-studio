const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  generateSingleSegmentSpeech,
  markNonSpeechSkipped,
  cleanTextForTts,
  isPlaceholderOrEmptyTtsText,
  speedToEdgeRate,
  computeSegmentAudioSignature,
  atomicCommitFile,
} = require('../../ttsService');
const { getMediaDuration } = require('../../ffmpegService');
const {
  loadSegmentLedger,
  recordSegmentCompletion,
  verifySegmentAudioIntegrity,
} = require('../segmentLedger');
const { detectSpeakerGender } = require('../../../models/speakerRegistry');
const { shouldSkipNonSpeechTts, containsChineseHanzi, KHMER_SEMANTIC_FIDELITY_RULES, isSuspiciouslyShortKhmerTranslation } = require('../../../utils/translationQuality');
const { isIntroductionCategory, NARRATOR_SPEAKER_LABEL, NARRATOR_SPEAKER_ID } = require('../../../utils/textEventClassifier');
const { TRANSLATION_CASCADE_MODELS } = require('../../geminiModelCatalog');
const {
  isPlaceholderTranslationText,
  cleanKhmerDialogueText,
  parseJsonResponseText,
  extractSegmentsFromParsedResponse,
} = require('./stage6PromptAndConsistency');

const MIN_SHORTENED_TEXT_RETENTION = 0.4;

/**
 * Identify TTS-synthesized segments that STILL overflow their subtitle slot even after
 * auto-stretch, excluding user-overridden or custom-speed clips.
 */
function findOverflowShortenCandidates(segments = [], {
  maxOverflowThresholdSec = 0.15,
  maxSegments = 20,
} = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const candidates = [];

  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    if (!seg || shouldSkipNonSpeechTts(seg) || seg.userOverridden || seg.userCustomSpeed || seg.manualTextOverridden || seg.translationSource === 'manual') continue;
    if (seg.ttsStatus === 'empty_text' || seg.ttsStatus === 'error' || seg.ttsStatus === 'failed') continue;

    const currentKhmer = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
    const hasHanzi = containsChineseHanzi(currentKhmer);
    if (!currentKhmer) continue;

    const segStart = typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)
      ? seg.audioStartSec
      : (typeof seg.startSec === 'number' && !isNaN(seg.startSec) ? seg.startSec : 0);
    const nextSeg = segments[idx + 1];
    const nextStart = nextSeg
      ? (typeof nextSeg.audioStartSec === 'number' && !isNaN(nextSeg.audioStartSec)
        ? nextSeg.audioStartSec
        : (typeof nextSeg.startSec === 'number' && !isNaN(nextSeg.startSec) ? nextSeg.startSec : null))
      : null;

    let slotSec = Number(seg.availableSlotDuration || seg.slotDuration || seg.duration || 0);
    if (nextStart !== null && nextStart > segStart) {
      const gapSlot = parseFloat((nextStart - segStart).toFixed(3));
      slotSec = slotSec > 0 ? Math.min(slotSec, gapSlot) : gapSlot;
    }
    if (!Number.isFinite(slotSec) || slotSec <= 0) continue;

    const actualDur = Number(seg.finalAudioDuration || seg.audioDurationSec || seg.audioDuration || 0);
    const computedOverflow = actualDur > slotSec ? parseFloat((actualDur - slotSec).toFixed(3)) : 0;
    const overflowSec = Math.max(Number(seg.overflowSec || 0), computedOverflow);

    if (overflowSec > maxOverflowThresholdSec || hasHanzi) {
      const staticMaxChars = Math.floor(slotSec * 15);
      const refBaseDur = Number(seg.baseAudioDurationSec || seg.rawAudioDurationSec || actualDur);
      const measuredMaxChars = (refBaseDur > 0 && currentKhmer.length > 0 && !hasHanzi)
        ? Math.floor(currentKhmer.length * ((slotSec * 1.15) / refBaseDur))
        : staticMaxChars;
      const minRetainedChars = hasHanzi ? 6 : Math.ceil(currentKhmer.length * MIN_SHORTENED_TEXT_RETENTION);
      const targetMaxChars = Math.max(
        6,
        minRetainedChars,
        Math.min(70, staticMaxChars, measuredMaxChars)
      );
      candidates.push({
        idx,
        seg,
        currentKhmer,
        hasHanzi,
        slotSec: parseFloat(slotSec.toFixed(2)),
        actualDur: parseFloat(actualDur.toFixed(2)),
        overflowSec: parseFloat(overflowSec.toFixed(3)),
        maxKhmerChars: targetMaxChars,
      });
    }
  }

  // Prioritize largest overlaps / Hanzi leaks first
  candidates.sort((a, b) => (Number(b.hasHanzi) - Number(a.hasHanzi)) || (b.overflowSec - a.overflowSec));
  return candidates.slice(0, maxSegments);
}

/**
 * Post-TTS Auto-Shorten Pass:
 * Sends ONLY overflowing segments (typically 3-10 lines/episode) in one tiny Gemini call
 * to condense verbose Khmer lines so they fit naturally inside their subtitle slot without
 * audio collisions, then re-synthesizes only those shortened clips.
 * Non-fatal: if AI client is unavailable or fails, returns original segments safely.
 */
async function autoShortenOverflowingSegments({
  segments = [],
  audioDir,
  aiClient = null,
  modelName = null,
  generateSingleFn = null,
  maxOverflowThresholdSec = 0.15,
  maxSegments = 20,
  signal = null,
  ttsOptions = {},
} = {}) {
  if (!Array.isArray(segments) || segments.length === 0 || !audioDir) {
    return { segments, shortenedCount: 0, shortenedIds: [] };
  }
  if (!aiClient?.models?.generateContent || signal?.aborted) {
    return { segments, shortenedCount: 0, shortenedIds: [] };
  }

  const candidates = findOverflowShortenCandidates(segments, {
    maxOverflowThresholdSec,
    maxSegments,
  });
  if (candidates.length === 0) {
    return { segments, shortenedCount: 0, shortenedIds: [] };
  }

  const payload = candidates.map((c) => ({
    index: c.idx + 1,
    segmentId: c.seg.segmentId || c.seg.id || (c.idx + 1),
    chinese: String(c.seg.originalChineseText || c.seg.chineseText || c.seg.originalText || '').trim(),
    currentKhmer: c.currentKhmer,
    previousKhmer: segments[c.idx - 1]?.khmer,
    nextKhmer: segments[c.idx + 1]?.khmer,
    currentAudioSec: c.actualDur,
    targetSlotSec: c.slotSec,
    maxKhmerChars: c.maxKhmerChars,
  }));

  const shortenPrompt = `អ្នកគឺជាអ្នកកែសម្រួល Script Dubbing កុនភាគខ្មែរអាជីព។ ឃ្លាខាងក្រោមមានសំឡេងអានខ្មែរវែងហួសប្រវែង slot វីដេអូ (overflow) ធ្វើឱ្យសំឡេងជាន់ឃ្លាបន្ទាប់។
សូមសម្រួលឃ្លាខ្មែរឱ្យខ្លីបែបភាសានិយាយពិតៗ (live spoken Khmer — hard target: ~13 Khmer chars/sec, min 6, max 78) តែបើអាចរក្សាអត្ថន័យពេញលេញនៃអត្ថបទចិនដើមបាន។ បើមិនអាចកាត់បន្ថយដោយមិនបាត់ន័យ សូមផ្តល់ currentKhmer ដដែល។
${KHMER_SEMANTIC_FIDELITY_RULES}

ច្បាប់តឹងរ៉ឹង៖
- ហាមមានតួអក្សរចិន (汉字) ឬតួអក្សរថៃ នៅក្នុង "khmerText" ដាច់ខាត (100% Khmer Script Only)!
- ZERO BOOKISH KHMER: ហាមប្រើភាសាសៀវភៅ (គឺ...តើ, តើអ្នក, ហេតុអ្វីបានជា, យ៉ាងណាក៏ដោយ, ប្រសិនបើ, ត្រូវបាន, ភាព+..., ...ឡើយ), ហាម trailing ឬ?, ហាម ellipsis (.../…), ហាម ។ កណ្តាលឃ្លា។ ប្រើសំណួរនិយាយតែមួយគត់ (ទេ?, អត់?, មែនអត់?, មែនទេ?, ហ្អេ?)។
- កុំបង្ខំកាត់បន្ថយប្រវែង។ ប្រសិនបើការកាត់បន្ថយបាត់ន័យ សូមរក្សា currentKhmer ដដែល។
- Prefer fewer spoken syllables and pauses. Khmer character count is an estimate. Keep speaker, pronouns, negation, names, numbers and each distinct question or action. Context is only for interpretation. Never move dialogue into another cue.
- រក្សា index និង segmentId ដូច Input ទាំងអស់។
- EXPRESSIVE SOUNDS PROTECTION: Preserve meaningful spoken interjections, hesitation and emotion. Omit non-speech cough, sneeze, breath or pure laughter imitations from mixed spoken dialogue; never synthesize standalone non-speech cues.

OVERFLOWING SEGMENTS TO CONDENSE:
${JSON.stringify(payload, null, 2)}

Return JSON ONLY matching this schema:
{
  "segments": [
    {
      "index": ${payload[0].index},
      "segmentId": ${payload[0].segmentId},
      "khmerText": "ប្រយោគខ្មែរខ្លីចំខ្លឹមសារ"
    }
  ]
}`;

  const failedModels = ttsOptions?.failedModels instanceof Set ? ttsOptions.failedModels : new Set();
  const shortenPriorityModels = [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    ...(TRANSLATION_CASCADE_MODELS || []),
  ];
  const uniqueModels = Array.from(new Set([modelName, ...shortenPriorityModels].filter(Boolean)));
  const orderedModels = [
    ...uniqueModels.filter((m) => !failedModels.has(m)),
    ...uniqueModels.filter((m) => failedModels.has(m)),
  ];
  const modelsToTry = orderedModels.slice(0, 4);

  const perModelTimeoutMs = Math.max(3000, Number(ttsOptions?.autoShortenTimeoutMs) || 10000);
  let parsedItems = [];
  let modelUsed = null;
  for (const candidateModel of modelsToTry) {
    if (signal?.aborted) break;
    let timeoutTimer = null;
    try {
      const genPromise = aiClient.models.generateContent({
        model: candidateModel,
        contents: [shortenPrompt],
        config: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      });
      const timeoutPromise = new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => reject(new Error(`Auto-shorten timeout after ${perModelTimeoutMs}ms`)), perModelTimeoutMs);
      });
      const resp = await Promise.race([genPromise, timeoutPromise]);
      const parsed = parseJsonResponseText(resp);
      parsedItems = extractSegmentsFromParsedResponse(parsed);
      if (parsedItems.length > 0) {
        modelUsed = candidateModel;
        console.log(`[Stage 9 Auto-Shorten] Model '${candidateModel}' returned ${parsedItems.length} item(s)`);
        break;
      }
    } catch (err) {
      failedModels.add(candidateModel);
      if (typeof ttsOptions?.onModelFailed === 'function') {
        try { ttsOptions.onModelFailed(candidateModel, err); } catch (_) {}
      }
      console.warn(`[Stage 9 Auto-Shorten] Model '${candidateModel}' failed: ${err?.message || err}`);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }

  if (parsedItems.length === 0) {
    return { segments, shortenedCount: 0, shortenedIds: [], modelUsed: null };
  }

  const byKey = new Map();
  for (const item of parsedItems) {
    if (!item || typeof item !== 'object') continue;
    const rawKh = item.khmerText || item.khmer || item.khmerTranslatedText || '';
    const cleaned = cleanKhmerDialogueText(rawKh);
    if (!cleaned || isPlaceholderTranslationText(cleaned)) continue;
    if (item.segmentId !== undefined && item.segmentId !== null) byKey.set(`sid:${item.segmentId}`, cleaned);
    else if (item.index !== undefined && item.index !== null) byKey.set(`idx:${item.index}`, cleaned);
  }

  const synthFn = generateSingleFn || generateSingleSegmentSpeech;
  // A provider may return a shared cached variant even for a speculative request.
  // Only clean up new, unshared scratch files produced by the standalone shortening pass.
  const existingFiles = !ttsOptions.attemptedRewrites && audioDir && fs.existsSync(audioDir)
    ? new Set(await fs.promises.readdir(audioDir)) : null;
  const updated = [...segments];
  const shortenedIds = [];
  let shortenedCount = 0;

  for (const c of candidates) {
    if (signal?.aborted) break;
    const segId = c.seg.segmentId || c.seg.id || (c.idx + 1);
    const rewritten = byKey.get(`sid:${segId}`) || byKey.get(`idx:${c.idx + 1}`);
    const sourceChinese = c.seg.originalChineseText || c.seg.chineseText || c.seg.originalText;
    if (!rewritten || isPlaceholderTranslationText(rewritten, sourceChinese) || isSuspiciouslyShortKhmerTranslation(sourceChinese, rewritten)) continue;
    const pronouns = ['ខ្ញុំ', 'យើង', 'អញ', 'គាត់', 'គេ', 'អ្នក', 'នាង', 'វា', 'ឯង'];
    if (pronouns.some(word => c.currentKhmer.includes(word) && !rewritten.includes(word))) continue;
    if ((c.currentKhmer.match(/[?？]/g) || []).length > 1 &&
        (rewritten.match(/[?？]/g) || []).length < 2) continue;
    const stripPunct = (str) => String(str || '').replace(/[!?！？.,។៖…\s]+/g, '');
    if (rewritten === c.currentKhmer || stripPunct(rewritten) === stripPunct(c.currentKhmer)) continue;
    if (!ttsOptions.compareBaseDur && !c.hasHanzi && rewritten.length >= c.currentKhmer.length) continue;
    const attemptKey = JSON.stringify([segId, rewritten]);
    if (ttsOptions.attemptedRewrites?.has(attemptKey)) continue;
    if (!c.hasHanzi && rewritten.length < Math.ceil(c.currentKhmer.length * MIN_SHORTENED_TEXT_RETENTION)) continue;

    const draftSeg = {
      ...updated[c.idx],
      speed: 1,
      rate: "+0%",
      textKh: rewritten,
      khmer: rewritten,
      khmerText: rewritten,
      khmerTranslatedText: rewritten,
      availableSlotDuration: c.slotSec,
      slotDuration: c.slotSec,
      // Strip prior file references during speculative re-TTS so generateSingleSegmentAudio never unlinks the working fallback MP3 before we know reTts is shorter
      audioPath: null,
      audioFile: null,
      audioFileName: null,
      audioUrl: null,
    };

    try {
      const fallbackGender = String(draftSeg.voiceGender || draftSeg.gender || draftSeg.speakerGender || '').trim().toLowerCase();
      const genderDefaultVoice = (fallbackGender === 'female' || fallbackGender === 'f' || fallbackGender === 'girl')
        ? 'km-KH-SreymomNeural'
        : 'km-KH-PisethNeural';
      const voiceId = draftSeg.voiceOverride || draftSeg.voiceId || draftSeg.khmerVoiceId || draftSeg.voice || genderDefaultVoice;
      const optAutoStretch = ttsOptions.autoStretch !== undefined ? Boolean(ttsOptions.autoStretch) : true;
      const optMaxSpeed = Number.isFinite(Number(ttsOptions.maxSpeed)) && Number(ttsOptions.maxSpeed) > 0
        ? Math.min(1.20, Math.max(1.0, Number(ttsOptions.maxSpeed)))
        : 1.18;
      ttsOptions.attemptedRewrites?.add(attemptKey);
      ttsOptions.onRewriteAttempt?.(c.idx);
      const reTts = await synthFn(draftSeg, audioDir, {
        ...ttsOptions,
        voiceId,
        honorResolvedVoice: true,
        speed: 1,
        rate: "+0%",
        targetDurationSec: c.slotSec,
        autoStretch: optAutoStretch,
        maxSpeed: optMaxSpeed,
        forceRegen: true,
        userCustomSpeed: false,
        preservePriorAudioOnDisk: true,
        batch: true,
        signal,
      });

      const newDur = Number(reTts?.finalAudioDuration || reTts?.audioDurationSec || reTts?.audioDuration || 0);
      const prevCompareDur = ttsOptions.compareBaseDur === true
        ? Number(c.seg.baseAudioDurationSec || c.seg.rawAudioDurationSec || c.actualDur)
        : c.actualDur;
      const voiceMatchesRequested = Boolean(
        !reTts?.voiceMismatch &&
        (!reTts?.actualVoiceId || reTts.actualVoiceId === voiceId)
      );
      const isAccepted = Boolean(
        reTts &&
        voiceMatchesRequested &&
        reTts.audioPath &&
        fs.existsSync(reTts.audioPath) &&
        (ttsOptions.attemptedRewrites || c.hasHanzi || (newDur > 0 && newDur < prevCompareDur))
      );
      if (isAccepted) {
        const newSig = computeSegmentAudioSignature(rewritten, voiceId, draftSeg.speed ?? draftSeg.rate, draftSeg.pitch);
        const origSeg = updated[c.idx];
        const preservedIdentity = {};
        for (const field of ['voiceId', 'khmerVoiceId', 'voice', 'voiceOverride', 'speaker', 'speakerName', 'speakerId', 'characterId', 'voiceGender', 'gender', 'speakerGender', 'voiceAssignmentSource', 'genderSource', 'manualCharacterOverridden']) {
          if (origSeg[field] !== undefined) preservedIdentity[field] = origSeg[field];
        }
        updated[c.idx] = {
          ...draftSeg,
          ...reTts,
          ...preservedIdentity,
          khmer: rewritten,
          khmerText: rewritten,
          khmerTranslatedText: rewritten,
          autoShortenedFrom: c.currentKhmer,
          audioSignature: newSig,
          audioGenerated: true,
          ttsStatus: 'ready',
          audioOutdated: false,
        };
        shortenedCount++;
        shortenedIds.push(segId);
      } else if (existingFiles && reTts?.audioPath && path.dirname(path.resolve(reTts.audioPath)) === path.resolve(audioDir) &&
          !existingFiles.has(path.basename(reTts.audioPath)) && !fs.existsSync(reTts.audioPath.replace(/\.[^.]+$/, '.json')) &&
          !updated.some(s => s?.audioPath === reTts.audioPath || s?.rawAudioPath === reTts.audioPath)) {
        await fs.promises.unlink(reTts.audioPath).catch(() => {});
      }
    } catch (reTtsErr) {
      console.warn(`[Stage 9 Auto-Shorten] Re-TTS failed for segment #${segId}: ${reTtsErr?.message || reTtsErr}`);
    }
  }

  if (shortenedCount > 0) {
    console.log(`[Stage 9 Auto-Shorten] ✂️ Condensed & re-synthesized ${shortenedCount}/${candidates.length} overflowing segment(s): [${shortenedIds.join(', ')}]`);
  }

  return {
    segments: updated,
    shortenedCount,
    shortenedIds,
    modelUsed,
  };
}

const MIN_VALID_AUDIO_BYTES = 500;
const MIN_VALID_AUDIO_DURATION_SEC = 0.10;

/**
 * Safely delete a corrupt/truncated cached MP3 and its provenance sidecar JSON
 * before falling through to fresh TTS synthesis.
 */
function evictCorruptAudioFile(filePath, reason = '') {
  if (!filePath || typeof filePath !== 'string') return false;
  let removed = false;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      removed = true;
    }
  } catch (_) {}
  const sidecarPath = filePath.replace(/\.[^.]+$/, '.json');
  if (sidecarPath !== filePath) {
    try {
      if (fs.existsSync(sidecarPath)) {
        fs.unlinkSync(sidecarPath);
      }
    } catch (_) {}
  }
  if (removed) {
    console.warn(`[Stage 9 TTS] 🧹 Deleted corrupt cached audio (${reason || 'invalid'}): ${path.basename(filePath)}`);
  }
  return removed;
}

/**
 * Strictly validate an audio file on disk (size >= 500 bytes + decodable ffprobe duration >= 0.10s).
 */
async function validateCachedAudioFile(filePath, probeDurationFn = getMediaDuration) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, reason: 'file_missing', durationSec: 0, size: 0 };
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    return { valid: false, reason: 'stat_failed', durationSec: 0, size: 0 };
  }
  if (!stat || stat.size < MIN_VALID_AUDIO_BYTES) {
    return { valid: false, reason: `size_too_small:${stat?.size || 0}`, durationSec: 0, size: stat?.size || 0 };
  }
  try {
    const dur = await probeDurationFn(filePath);
    if (!Number.isFinite(dur) || dur < MIN_VALID_AUDIO_DURATION_SEC) {
      return { valid: false, reason: `invalid_duration:${dur || 0}`, durationSec: 0, size: stat.size };
    }
    return { valid: true, reason: null, durationSec: dur, size: stat.size };
  } catch (err) {
    return { valid: false, reason: `ffprobe_failed:${err?.message || err}`, durationSec: 0, size: stat.size };
  }
}

/**
 * Stage 9: Generate Segment TTS
 * Synthesizes Khmer speech per segment with bounded parallel concurrency (5 workers),
 * durable per-segment completion ledger persistence, cancellation & pause checks,
 * and selective audio reuse.
 * 
 * @param {object} params
 * @param {Array} params.segments
 * @param {string} params.audioDir - Physical episode audio directory
 * @param {string} [params.defaultVoiceId='km-KH-PisethNeural']
 * @param {boolean} [params.forceRegen=false]
 * @param {number} [params.concurrency=3]
 * @param {string} [params.jobId=null]
 * @param {string} [params.seriesId='series_default']
 * @param {string} [params.episodeId='ep_1']
 * @param {string} [params.baseUploadsDir=null]
 * @param {AbortSignal} [params.signal=null]
 * @param {Function} [params.onSegmentCompleted=null]
 * @returns {Promise<{ segmentsWithAudio: Array, ttsReport: object }>}
 */
async function generateSegmentTTS({
  segments = [],
  audioDir,
  defaultVoiceId = 'km-KH-PisethNeural',
  speakerRegistry = {},
  forceRegen = false,
  concurrency = 3,
  jobId = null,
  seriesId = 'series_default',
  episodeId = 'ep_1',
  baseUploadsDir = null,
  signal = null,
  onSegmentCompleted = null,
  aiClient = null,
  modelName = null,
  autoShortenOverflow = true,
  fitScriptSlots = false,
  generateSingleFn = null,
  durationValidatorFn = null,
  cacheDirOverride = null,
}) {
  if (signal?.aborted) {
    const abortErr = new Error('TTS generation interrupted by signal');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  if (!audioDir) {
    throw new Error('[Stage 9 TTS] Episode audio directory parameter is required');
  }

  if (!fs.existsSync(audioDir)) {
    fs.mkdirSync(audioDir, { recursive: true });
  }

  const cacheDir = cacheDirOverride || path.join(__dirname, '../../../uploads/cache');
  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  const synthFn = typeof generateSingleFn === 'function' ? generateSingleFn : generateSingleSegmentSpeech;
  const probeDurationFn = typeof durationValidatorFn === 'function' ? durationValidatorFn : getMediaDuration;

  // Load existing durable ledger if jobId provided
  const { segments: ledger } = jobId
    ? loadSegmentLedger(jobId, seriesId, episodeId, baseUploadsDir)
    : { segments: {} };

  const results = new Array(segments.length);
  let generatedCount = 0;
  let reusedCount = 0;
  let failedCount = 0;
  let skippedEmptyCount = 0;
  let skippedNonSpeechCount = 0;
  let currentIndex = 0;
  let isInterrupted = false;

  // បន្ថែមអថេរ uploadsRoot នៅខាងលើអនុគមន៍ worker() ក្នុង stage9_generateSegmentTTS.js
  const uploadsRoot = baseUploadsDir || path.resolve(__dirname, '../../../uploads');

  // បង្កើត Helper សម្រាប់បំប្លែងទីតាំងឯកសារសំឡេងទៅជា URL ត្រឹមត្រូវ
  function toPublicAudioUrl(targetAudioPath) {
    const relPath = path.relative(uploadsRoot, targetAudioPath).replace(/\\/g, '/');
    return `/uploads/${relPath}`;
  }

  async function worker() {
    while (currentIndex < segments.length) {
      if (signal?.aborted || isInterrupted) {
        isInterrupted = true;
        break;
      }

      const idx = currentIndex++;
      const seg = { ...segments[idx] };
      if (shouldSkipNonSpeechTts(seg)) {
        results[idx] = markNonSpeechSkipped(seg);
        skippedNonSpeechCount++;
        if (typeof onSegmentCompleted === 'function') {
          onSegmentCompleted(results[idx], idx, reusedCount + generatedCount + skippedNonSpeechCount);
        }
        continue;
      }
      const rawKhmer = cleanKhmerDialogueText(String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || ''));
      seg.khmerTranslatedText = rawKhmer;
      seg.khmerText = rawKhmer;
      seg.khmer = rawKhmer;
      const khmerText = cleanTextForTts ? cleanTextForTts(rawKhmer) : rawKhmer.trim();

      if (!khmerText || isPlaceholderOrEmptyTtsText(rawKhmer)) {
        seg.ttsStatus = 'empty_text';
        seg.audioPath = null;
        seg.audioFile = null;
        seg.audioUrl = null;
        seg.audioGenerated = false;
        results[idx] = seg;
        skippedEmptyCount++;
        continue;
      }

      // Speaker-to-voice assignment following 6-tier precedence:
      // 1. Explicit manual segment voice override
      // 2. Explicit manual character voice assignment
      // 3. Confirmed series-level character voice assignment
      // 4. Reliable detected character gender (male -> Piseth, female -> Sreymom)
      // 5. Existing valid voice assignment
      // 6. Default fallback (Piseth)
      const segSpkName = String(seg.speaker || seg.speakerName || '').trim();
      const isNarratorOrIntro = Boolean(
        seg.speakerId === NARRATOR_SPEAKER_ID ||
        segSpkName === NARRATOR_SPEAKER_LABEL ||
        isIntroductionCategory(seg.textCategory)
      );
      const isGenericSegSpk = !segSpkName || segSpkName === 'តួអង្គ' || segSpkName.toLowerCase() === 'speaker';
      const localReg = isNarratorOrIntro ? {} : (speakerRegistry || seg.speakerRegistry || {});
      const regEntry =
        (seg.speakerId && localReg[seg.speakerId]) ||
        (!isGenericSegSpk && localReg[segSpkName]) ||
        Object.values(localReg).find((r) => r && (
          (r.speakerId && (r.speakerId === seg.speakerId || r.id === seg.speakerId)) ||
          (!isGenericSegSpk && (r.speakerName === segSpkName || r.name === segSpkName))
        )) || null;
      const registryVoice = regEntry?.voiceId || regEntry?.khmerVoiceId || null;
      const regIsManual = Boolean(regEntry?.userOverridden) || regEntry?.voiceAssignmentSource === 'manual';
      const segHasManual = Boolean(seg.userOverridden || seg.manualCharacterOverridden || seg.genderSource === 'manual' || seg.voiceAssignmentSource === 'manual' || seg.voiceOverride);

      const preferCue = segHasManual || (!regIsManual && seg.voiceAssignmentSource === 'pitch_scan');
      const rawSegGender = String((preferCue && seg.voiceGender) || regEntry?.voiceGender || seg.voiceGender || seg.speakerGender || '').trim().toLowerCase();
      let knownSegGender = (rawSegGender === 'female' || rawSegGender === 'f' || rawSegGender === 'girl')
        ? 'female'
        : ((rawSegGender === 'male' || rawSegGender === 'm' || rawSegGender === 'boy') ? 'male' : '');
      const hasVerifiedStep1 = Boolean(
        seg.speakerStatus === 'verified' ||
        seg.speakerVerified === true ||
        seg.voiceAssignmentSource === 'pitch_scan' ||
        seg.voiceAssignmentSource === 'srt_gender_tag' ||
        seg.voiceAssignmentSource === 'csv_gender_import' ||
        seg.voiceAssignmentSource === 'multimodal_verified' ||
        seg.voiceAssignmentSource === 'series_glossary' ||
        seg.manualCharacterOverridden === true
      );
      if (!knownSegGender && !hasVerifiedStep1 && !segHasManual && !regIsManual) {
        // Step 2 never guesses gender from translated Khmer text
        const kwG = detectSpeakerGender(segSpkName, '', '');
        if (kwG === 'FEMALE') knownSegGender = 'female';
        else if (kwG === 'MALE') knownSegGender = 'male';
      }
      const genderDerivedVoice = knownSegGender === 'female'
        ? 'km-KH-SreymomNeural'
        : (knownSegGender === 'male' ? 'km-KH-PisethNeural' : null);

      let chosenVoiceId;
      if (segHasManual && (seg.voiceOverride || seg.khmerVoiceId || seg.voiceId || seg.voice)) {
        chosenVoiceId = seg.voiceOverride || seg.khmerVoiceId || seg.voiceId || seg.voice;
      } else if (regIsManual && registryVoice) {
        chosenVoiceId = registryVoice;
      } else if (hasVerifiedStep1 && (seg.khmerVoiceId || seg.voiceId || seg.voice)) {
        chosenVoiceId = seg.khmerVoiceId || seg.voiceId || seg.voice;
      } else if (regEntry?.voiceAssignmentSource === 'series_glossary' && registryVoice) {
        chosenVoiceId = registryVoice;
      } else if (genderDerivedVoice) {
        chosenVoiceId = genderDerivedVoice;
      } else if (registryVoice || seg.khmerVoiceId || seg.voiceId || seg.voice) {
        chosenVoiceId = registryVoice || seg.khmerVoiceId || seg.voiceId || seg.voice;
      } else {
        chosenVoiceId = defaultVoiceId || 'km-KH-PisethNeural';
      }

      seg.khmerVoiceId = chosenVoiceId;
      seg.voiceId = chosenVoiceId;
      seg.voice = chosenVoiceId;

      const isManualChoice = Boolean(segHasManual || regIsManual);
      const isFallbackChoice = !isManualChoice && !hasVerifiedStep1 && !genderDerivedVoice && !registryVoice;

      // Preserve Step 1 character identity & voice metadata strictly without reclassifying
      if (regEntry?.characterId && !seg.characterId) {
        seg.characterId = regEntry.characterId;
      }
      const resolvedGender = knownSegGender || (regEntry?.voiceGender || seg.voiceGender || 'unknown');
      seg.voiceGender = resolvedGender;
      seg.gender = resolvedGender;
      seg.speakerGender = resolvedGender === 'female' ? 'FEMALE' : (resolvedGender === 'male' ? 'MALE' : 'UNKNOWN');
      seg.isFallback = isFallbackChoice;
      if (isFallbackChoice || seg.speakerStatus === 'review_needed' || seg.speakerReviewNeeded) {
        seg.reviewNeeded = true;
        if (isFallbackChoice) {
          seg.voiceAssignmentSource = 'fallback';
        }
      }

      const segKey = String(seg.id || `seg_${idx + 1}`);

      // Finding 1: Compute effectiveTargetDuration once per segment before Ledger Verification
      const effectiveTargetDuration =
        Number.isFinite(seg.duration) && seg.duration > 0
          ? (
              Number.isFinite(seg.slotDuration) && seg.slotDuration > 0
                ? Math.min(seg.duration, seg.slotDuration)
                : seg.duration
            )
          : null;

      if (effectiveTargetDuration === null) {
        seg.ttsStatus = 'failed';
        seg.validationErrors = [...(seg.validationErrors || []), 'INVALID_TARGET_DURATION'];
        results[idx] = seg;
        failedCount++;
        continue;
      }

      const segSpeedInfo = speedToEdgeRate(seg.speed ?? seg.rate);
      const hasCustomSegSpeed = Boolean(seg.userCustomSpeed || segSpeedInfo.isCustomNonDefault);
      const audioSignature = computeSegmentAudioSignature(khmerText, chosenVoiceId, seg.speed ?? seg.rate, seg.pitch);

      // 1. Check Durable Segment Ledger First (Phase 4.2 & 4.3 Requirement)
      const existingLedgerRecord = jobId ? ledger[segKey] : null;
      if (existingLedgerRecord && !forceRegen && !hasCustomSegSpeed) {
        const integrity = await verifySegmentAudioIntegrity({
          record: existingLedgerRecord,
          expectedText: khmerText,
          expectedVoiceId: chosenVoiceId,
          expectedTargetDurationSec: effectiveTargetDuration,
          jobId,
          seriesId,
          episodeId,
          baseUploadsDir,
          durationValidatorFn: getMediaDuration,
        });

        if (integrity.valid) {
          reusedCount++;
          seg.audioPath = integrity.audioPath;
          seg.audioFile = path.basename(integrity.audioPath);
          seg.audioUrl = toPublicAudioUrl(integrity.audioPath);
          seg.audioDurationSec = integrity.durationSec;
          seg.ttsStatus = 'ready';
          seg.audioOutdated = false;
          seg.audioSignature = audioSignature;
          results[idx] = seg;

          if (typeof onSegmentCompleted === 'function') {
            onSegmentCompleted(seg, idx, reusedCount + generatedCount + skippedNonSpeechCount);
          }
          continue;
        }
      }

      // 2. Check if existing episode audio file is valid (Smart TTS Cache v2: verify audioSignature & size >= 500B)
      const existingAudioPath = seg.audioPath || (seg.audioFile ? path.join(audioDir, path.basename(seg.audioFile)) : null);
      const customSpeedMatchesExisting = !hasCustomSegSpeed || Boolean(seg.ttsRate && segSpeedInfo.valid && seg.ttsRate === segSpeedInfo.rate);

      // A segment without audioSignature MUST NOT be trusted on file existence alone unless verified against a trusted ledger/metadata file that recorded the exact text and voice
      let sigMatches = Boolean(seg.audioSignature && seg.audioSignature === audioSignature);
      if (!sigMatches && !seg.audioSignature && existingAudioPath && fs.existsSync(existingAudioPath)) {
        const metaPath = existingAudioPath.replace(/\.[^.]+$/, '.json');
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (
              meta &&
              meta.text &&
              cleanTextForTts(meta.text) === cleanTextForTts(khmerText) &&
              (meta.voiceId === chosenVoiceId || meta.voice === chosenVoiceId) &&
              (!meta.audioSignature || meta.audioSignature === audioSignature)
            ) {
              sigMatches = true;
              seg.audioSignature = audioSignature;
            }
          } catch (_) {}
        }
      }
      const canAttemptReuseExisting = !forceRegen && !seg.audioOutdated && customSpeedMatchesExisting && sigMatches && existingAudioPath && fs.existsSync(existingAudioPath);

      if (canAttemptReuseExisting) {
        const existingCheck = await validateCachedAudioFile(existingAudioPath, probeDurationFn);
        if (existingCheck.valid) {
          reusedCount++;
          seg.audioPath = existingAudioPath;
          seg.audioFile = path.basename(existingAudioPath);
          seg.audioUrl = toPublicAudioUrl(existingAudioPath);
          seg.audioSignature = audioSignature;
          seg.audioDurationSec = existingCheck.durationSec;
          seg.finalAudioDuration = existingCheck.durationSec;
          seg.rawAudioDur = existingCheck.durationSec;
          seg.originalAudioDuration = existingCheck.durationSec;
          const startSec = typeof seg.audioStartSec === 'number' ? seg.audioStartSec : (seg.startSec || 0);
          seg.audioEndSec = parseFloat((startSec + existingCheck.durationSec).toFixed(2));
          seg.ttsStatus = 'ready';
          seg.audioOutdated = false;
          results[idx] = seg;

          if (jobId) {
            recordSegmentCompletion({
              jobId,
              seriesId,
              episodeId,
              segmentId: segKey,
              segmentIndex: idx,
              text: khmerText,
              voiceId: chosenVoiceId,
              targetDurationSec: effectiveTargetDuration,
              audioPath: existingAudioPath,
              fileSize: existingCheck.size,
              durationSec: existingCheck.durationSec,
              baseUploadsDir,
            });
          }

          if (typeof onSegmentCompleted === 'function') {
            onSegmentCompleted(seg, idx, reusedCount + generatedCount + skippedNonSpeechCount);
          }
          continue;
        }
        // Existing episode MP3 failed size/ffprobe integrity -> delete corrupt file & sidecar before re-synthesizing
        evictCorruptAudioFile(existingAudioPath, `existing:${existingCheck.reason}`);
        seg.audioPath = null;
        seg.audioFile = null;
        seg.audioFileName = null;
        seg.audioUrl = null;
      }

      // 3. Check persistent disk TTS cache (Smart TTS Cache v2: keyed by audioSignature)
      const cacheKey = audioSignature;
      const cachedAudioPath = path.join(cacheDir, `tts_${cacheKey}.mp3`);
      const cachedMetaPath = path.join(cacheDir, `tts_${cacheKey}.json`);

      if (!forceRegen && !hasCustomSegSpeed && fs.existsSync(cachedAudioPath)) {
        const diskCacheCheck = await validateCachedAudioFile(cachedAudioPath, probeDurationFn);
        if (!diskCacheCheck.valid) {
          // Delete corrupt shared cache entry so future runs never copy broken audio
          evictCorruptAudioFile(cachedAudioPath, `disk_cache:${diskCacheCheck.reason}`);
        } else {
          try {
            let cachedDuration = diskCacheCheck.durationSec;
            let cacheVoiceValid = true;
            if (fs.existsSync(cachedMetaPath)) {
              const meta = JSON.parse(fs.readFileSync(cachedMetaPath, 'utf8'));
              const recordedVoice = meta?.actualVoiceId || meta?.voiceId;
              if (recordedVoice && recordedVoice !== chosenVoiceId) {
                cacheVoiceValid = false;
              }
            }
            if (cacheVoiceValid) {
              const destFile = `seg_${seg.id || idx + 1}_${cacheKey.substring(0, 8)}.mp3`;
              const destPath = path.join(audioDir, destFile);
              fs.copyFileSync(cachedAudioPath, destPath);

              reusedCount++;
              seg.audioFile = destFile;
              seg.audioPath = destPath;
              seg.audioUrl = toPublicAudioUrl(destPath);
              seg.audioDurationSec = cachedDuration;
              seg.finalAudioDuration = cachedDuration;
              seg.audioSignature = audioSignature;
              seg.actualVoiceId = chosenVoiceId;
              seg.ttsStatus = 'ready';
              seg.audioOutdated = false;
              results[idx] = seg;

              if (jobId) {
                recordSegmentCompletion({
                  jobId,
                  seriesId,
                  episodeId,
                  segmentId: segKey,
                  segmentIndex: idx,
                  text: khmerText,
                  voiceId: chosenVoiceId,
                  targetDurationSec: effectiveTargetDuration,
                  audioPath: destPath,
                  fileSize: diskCacheCheck.size,
                  durationSec: cachedDuration,
                  baseUploadsDir,
                });
              }

              if (typeof onSegmentCompleted === 'function') {
                onSegmentCompleted(seg, idx, reusedCount + generatedCount + skippedNonSpeechCount);
              }
              continue;
            }
          } catch (_) {}
        }
      }

      // 4. Synthesize new audio via Edge TTS (batch mode preserves interactive fast-lane & enables yield-retries)
      try {
        const result = await synthFn(
          seg,
          audioDir,
          {
            voiceId: chosenVoiceId,
            ...(fitScriptSlots ? { autoStretch: false, honorResolvedVoice: true, preservePriorAudioOnDisk: true } : {}),
            targetDurationSec: effectiveTargetDuration,
            maxSpeed: 1.18,
            speed: seg.speed,
            rate: segSpeedInfo.valid ? segSpeedInfo.rate : undefined,
            userCustomSpeed: hasCustomSegSpeed,
            batch: true,
            signal,
          }
        );

        const synthCheck = await validateCachedAudioFile(result?.audioPath, probeDurationFn);
        if (!synthCheck.valid) {
          evictCorruptAudioFile(result?.audioPath, `post_synth:${synthCheck.reason}`);
          throw new Error(`Synthesized audio failed integrity check (${synthCheck.reason})`);
        }

        const verifiedDurSec = Number.isFinite(result.audioDurationSec) && result.audioDurationSec >= MIN_VALID_AUDIO_DURATION_SEC
          ? result.audioDurationSec
          : synthCheck.durationSec;

        generatedCount++;
        seg.audioFile = result.audioFile;
        seg.audioPath = result.audioPath;
        seg.audioUrl = result.audioUrl;
        seg.audioDurationSec = verifiedDurSec;
        seg.audioDuration = result.audioDuration ?? verifiedDurSec;
        seg.finalAudioDuration = result.finalAudioDuration ?? verifiedDurSec;
        seg.originalAudioDuration = result.originalAudioDuration ?? verifiedDurSec;
        seg.rawAudioDur = result.rawAudioDur ?? verifiedDurSec;
        seg.audioEndSec = result.audioEndSec;
        seg.appliedSpeed = result.appliedSpeed;
        seg.userCustomSpeed = result.userCustomSpeed;
        seg.ttsRate = result.ttsRate;
        seg.speed = result.speed;
        seg.overflowSec = result.overflowSec;
        seg.ttsStatus = 'ready';
        seg.audioOutdated = false;
        seg.audioSignature = audioSignature;
        seg.actualVoiceId = result.actualVoiceId || chosenVoiceId;

        // Persist sidecar metadata next to audio file while preserving PROVENANCE_VERSION metadata written by ttsService
        if (result.audioPath && fs.existsSync(result.audioPath)) {
          try {
            const sidecarMeta = result.audioPath.replace(/\.[^.]+$/, '.json');
            let existingSidecar = {};
            if (fs.existsSync(sidecarMeta)) {
              try {
                existingSidecar = JSON.parse(fs.readFileSync(sidecarMeta, 'utf8')) || {};
              } catch (_) {}
            }
            fs.writeFileSync(sidecarMeta, JSON.stringify({
              ...existingSidecar,
              text: khmerText,
              voiceId: chosenVoiceId,
              actualVoiceId: seg.actualVoiceId,
              audioSignature,
              audioDurationSec: verifiedDurSec,
              timestamp: Date.now(),
            }, null, 2), 'utf8');
          } catch (_) {}
        }

        // Persist to segment ledger atomically
        if (jobId && result.audioPath && fs.existsSync(result.audioPath)) {
          recordSegmentCompletion({
            jobId,
            seriesId,
            episodeId,
            segmentId: segKey,
            segmentIndex: idx,
            text: khmerText,
            voiceId: chosenVoiceId,
            ...(fitScriptSlots ? { autoStretch: false, honorResolvedVoice: true, preservePriorAudioOnDisk: true } : {}),
            targetDurationSec: effectiveTargetDuration,
            audioPath: result.audioPath,
            fileSize: synthCheck.size,
            durationSec: verifiedDurSec,
            baseUploadsDir,
          });
        }

        // Persist to disk cache atomically only after integrity validation (default-speed audio only)
        if (!hasCustomSegSpeed && result.audioPath && fs.existsSync(result.audioPath)) {
          try {
            const suffix = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
            const tmpCacheAudio = `${cachedAudioPath}.tmp_${suffix}`;
            const tmpCacheMeta = `${cachedMetaPath}.tmp_${suffix}`;
            fs.copyFileSync(result.audioPath, tmpCacheAudio);
            atomicCommitFile(tmpCacheAudio, cachedAudioPath);
            fs.writeFileSync(tmpCacheMeta, JSON.stringify({
              audioDurationSec: verifiedDurSec,
              voiceId: chosenVoiceId,
              actualVoiceId: seg.actualVoiceId,
              text: khmerText,
              timestamp: Date.now(),
            }, null, 2), 'utf8');
            atomicCommitFile(tmpCacheMeta, cachedMetaPath);
          } catch (_) {}
        }

        if (typeof onSegmentCompleted === 'function') {
          onSegmentCompleted(seg, idx, reusedCount + generatedCount + skippedNonSpeechCount);
        }
      } catch (ttsErr) {
        failedCount++;
        console.warn(`[Stage 9 TTS] Audio generation failed for segment #${seg.id || idx + 1}:`, ttsErr.message);
        seg.ttsStatus = 'error';
        seg.audioGenerated = false;
        seg.audioOutdated = true;
        seg.reviewNeeded = true;
        seg.ttsError = ttsErr.message;
      }

      results[idx] = seg;
    }
  }

  const poolSize = Math.max(1, Math.min(concurrency, segments.length));
  console.log(`[Stage 9 TTS] Starting parallel TTS synthesis for ${segments.length} segments with ${poolSize} concurrent workers...`);
  const workers = Array.from({ length: poolSize }, () => worker());
  await Promise.all(workers);

  if (signal?.aborted || isInterrupted) {
    const abortErr = new Error('TTS generation interrupted by signal');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  let finalSegments = results;
  let autoShortenedCount = 0;
  let autoShortenedIds = [];
  let reviewCues = [];
  if (fitScriptSlots) {
    const { fitEpisodeVoiceSlots } = require('../../../routes/audio/fitEpisodeVoiceSlots');
    const { placementRes, shortenedCount } = await fitEpisodeVoiceSlots(results, {
      seriesId, episodeId, signal: signal || new AbortController().signal, aiClient,
      allowShorten: autoShortenOverflow !== false && Boolean(aiClient?.models?.generateContent),
    });
    finalSegments = placementRes.segments;
    for (const seg of finalSegments) delete seg._wasAutoFitted;
    reviewCues = placementRes.reviewCues;
    autoShortenedCount = shortenedCount;
    autoShortenedIds = finalSegments.filter(s => s.autoFitSpokenText).map(s => s.segmentId ?? s.id);
  } else if (autoShortenOverflow !== false && aiClient?.models?.generateContent && !signal?.aborted) {
    try {
      const shortenRes = await autoShortenOverflowingSegments({
        segments: results,
        audioDir,
        aiClient,
        modelName,
        signal,
      });
      finalSegments = shortenRes.segments;
      autoShortenedCount = shortenRes.shortenedCount;
      autoShortenedIds = shortenRes.shortenedIds;
    } catch (shortenErr) {
      console.warn(`[Stage 9 TTS] Auto-shorten pass skipped: ${shortenErr?.message || shortenErr}`);
    }
  }

  const failedSegmentIds = finalSegments
    .filter((s) => s && (s.ttsStatus === 'error' || s.ttsStatus === 'failed' || s.ttsStatus === 'voice_mismatch'))
    .map((s) => s.sourceCueId || s.segmentId || s.id);
  const ttsComplete = failedCount === 0 && failedSegmentIds.length === 0 && !reviewCues.length;

  return {
    segmentsWithAudio: finalSegments,
    ttsReport: {
      status: ttsComplete ? 'completed' : 'review_needed',
      isComplete: ttsComplete,
      ...(fitScriptSlots ? { placementChecked: true, reviewCues } : {}),
      totalSegments: segments.length,
      generatedCount,
      reusedCount,
      failedCount,
      failedSegmentIds,
      skippedEmptyCount,
      skippedNonSpeechCount,
      autoShortenedCount,
      autoShortenedIds,
    },
  };
}

module.exports = {
  generateSegmentTTS,
  findOverflowShortenCandidates,
  autoShortenOverflowingSegments,
  evictCorruptAudioFile,
  validateCachedAudioFile,
};
