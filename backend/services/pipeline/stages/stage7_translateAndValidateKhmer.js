const { spokenKhmerIssue } = require('../spokenKhmer');
const {
  stripPunctuationForSpeech,
  isSuspiciouslyShortKhmerTranslation,
  isExplicitFillerKhmer,
  containsChineseHanzi,
  containsForeignScriptLeak,
  isExpressiveVocalizationSource,
  isShortEnglishDialogueCue,
  getSegmentChineseText,
  shouldSkipNonSpeechTts,
  isPureDescriptiveSoundLabel,
  validateKhmerTranslationQuality,
} = require('../../../utils/translationQuality');
const { validateStrictSourceCueMapping } = require('../pipelineTypes');
const {
  cleanKhmerDialogueText,
  hasExplicitSegmentTiming,
  getSegmentEffectiveDuration,
} = require('./stage6PromptAndConsistency');
const { formatBookishRepairFeedback } = require('../../../utils/dubbingPromptRules');
const { verifyDialogue, computeDialogueBudget } = require('../../dialogueVerifier');
const {
  classifyTextEvent,
  isIntroductionCategory,
  areContinuousIntroductionEvents,
} = require('../../../utils/textEventClassifier');

/**
 * Stage 7: Translate and Validate Khmer
 * Preserves Chinese source text, links Khmer translation to segment ID & sourceCueId,
 * verifies semantic completeness, and flags uncertain OCR or missing translations.
 * 
 * @param {object} params
 * @param {Array} params.scriptSegments
 * @param {Array|null} [params.sourceCues=null]
 * @param {string} [params.mode='dialogue']
 * @returns {Promise<{ validatedSegments: Array, validationReport: object }>}
 */
async function translateAndValidateKhmer({ fastOcr = false, scriptSegments = [], sourceCues = null, mode = 'dialogue', genre = '' }) {
  const validatedSegments = [];
  let reviewNeededCount = 0;
  let translatedCount = 0;
  let missingTranslationCount = 0;

  const semanticReviewCueIds = [];
  const bookishReviewCueIds = [];
  const overBudgetCueIds = [];
  const missingCueIds = [];
  const invalidTimingCueIds = [];
  const seenCueIds = new Set();
  const duplicateCueIds = [];
  for (let idx = 0; idx < scriptSegments.length; idx++) {
    const seg = { ...scriptSegments[idx] };
    const cid = String(seg.sourceCueId || '').trim();
    if (cid) {
      if (seenCueIds.has(cid)) {
        duplicateCueIds.push(cid);
        seg.reviewNeeded = true;
      } else {
        seenCueIds.add(cid);
      }
    }
    const origChinese = getSegmentChineseText(seg);
    let khmerText = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
    const shortEnglishDialogueCue = isShortEnglishDialogueCue(origChinese);
    const keepOriginalCue = !shortEnglishDialogueCue && shouldSkipNonSpeechTts(seg);
    if (shortEnglishDialogueCue) {
      seg.skipTts = false;
      seg.skipTTS = false;
      seg.keepOriginal = false;
      if (seg.ttsStatus === 'skipped_non_speech') seg.ttsStatus = 'pending';
      if (seg.status === 'skipped_non_speech') seg.status = khmerText ? 'translated' : 'review_needed';
      if (seg.translationStatus === 'skipped_non_speech') {
        seg.translationStatus = khmerText ? 'translated' : 'review_needed';
      }
    }
    if (keepOriginalCue) {
      khmerText = '';
      seg.skipTts = true;
      seg.keepOriginal = true;
      seg.ttsStatus = 'skipped_non_speech';
      seg.translationStatus = 'skipped_non_speech';
      seg.reviewNeeded = false;
    }
    const hadThaiOrLaoBeforeClean = /[\u0E00-\u0EFF]/.test(khmerText);

    // Purge any accidental Thai/Lao characters or loanwords from Khmer translation
    if (khmerText) {
      khmerText = khmerText
        .replace(/ไอ้/g, "អា").replace(/ออกมานี่/g, "ចេញមកនេះ").replace(/ออกมา/g, "ចេញមក").replace(/អ្នក?ผู้?บรรยาย/g, "អ្នករៀបរាប់")
        .replace(/บรรยาย/g, "រៀបរាប់")
        .replace(/ยาก/g, "ពិបាក")
        .replace(/มั่ง/g, "ខ្លះ")
        .replace(/มึง/g, "ឯង").replace(/กู/g, "អញ").replace(/[\u0E00-\u0E7F]+/g, "").replace(/[\u0E80-\u0EFF]+/g, "").replace(/\s{2,}/g, " ")
        .trim();
    }
    khmerText = cleanKhmerDialogueText(khmerText);
    if (seg.speaker) {
      seg.speaker = seg.speaker.replace(/អ្នក?ผู้?บรรยาย/g, "អ្នករៀបរាប់").replace(/บรรยาย/g, "រៀបរាប់").replace(/[\u0E00-\u0E7F]+/g, "").replace(/[\u0E80-\u0EFF]+/g, "").trim() || "អ្នករៀបរាប់";
    }
    if (seg.speakerName) {
      seg.speakerName = seg.speakerName.replace(/អ្នក?ผู้?บรรยาย/g, "អ្នករៀបរាប់").replace(/บรรยาย/g, "រៀបរាប់").replace(/[\u0E00-\u0E7F]+/g, "").replace(/[\u0E80-\u0EFF]+/g, "").trim() || "អ្នករៀបរាប់";
    }

    const errors = [];

    const rawKhmerBeforeFilter = khmerText;
    const isPlaceholderKhmer = isExplicitFillerKhmer(khmerText);
    const isPunctuationOnlyKhmer = Boolean(khmerText) && !stripPunctuationForSpeech(khmerText);
    const hasChineseLeak = Boolean(khmerText) && containsChineseHanzi(khmerText);
    const hasForeignLeak = Boolean(khmerText) && containsForeignScriptLeak(khmerText);
    const isDescriptiveSoundSubstitution = Boolean(
      !shouldSkipNonSpeechTts(seg) && origChinese &&
      khmerText &&
      isExpressiveVocalizationSource(origChinese) &&
      isPureDescriptiveSoundLabel(khmerText)
    );
    const hasAnyKhmerLetter = /[\u1780-\u17B3]/.test(khmerText);
    const issue = fastOcr && !keepOriginalCue && !seg.manualTextOverridden && seg.translationSource !== 'manual' &&
      !seg.userOverridden && spokenKhmerIssue(origChinese, khmerText);
    const qualityCheck = issue || validateKhmerTranslationQuality(khmerText, origChinese, seg);
    const isRecapMode = mode === 'recap' || mode === 'cinematic_recap';
    const isManualText = Boolean(seg.manualTextOverridden || seg.translationSource === 'manual' || seg.userOverridden);
    const hasTiming = hasExplicitSegmentTiming(seg);
    const effectiveDurSec = hasTiming ? getSegmentEffectiveDuration(scriptSegments, idx) : null;
    const slotBudget = computeDialogueBudget(effectiveDurSec);
    const verifierCue = {
      ...seg,
      sourceChineseToTranslate: origChinese,
      durationSec: slotBudget.durationSec,
      slotSec: slotBudget.slotSec,
      maxKhmerChars: slotBudget.maxKhmerChars,
    };
    const verifierRes = (!keepOriginalCue && !isRecapMode && !isManualText)
      ? verifyDialogue(verifierCue, khmerText, { genre: seg.genre || genre })
      : null;
    const bookishIssues = verifierRes?.bookish
      || { hard: [], context: [], strictContextHits: [], totalHard: 0, totalContext: 0, total: 0, needsRepair: false };
    const blockingVerifierCodes = verifierRes
      ? verifierRes.issues.filter((code) => (
          code === 'ACKNOWLEDGMENT_GENDER_MISMATCH' ||
          code === 'PRONOUN_REPEATED_3PLUS' ||
          code === 'REPEATED_WORD_3PLUS' ||
          code === 'INVALID_SHORT_REPLY' ||
          code === 'SOUND_LABEL'
        ))
      : [];
    if (isPlaceholderKhmer || isPunctuationOnlyKhmer || (hasChineseLeak && !hasAnyKhmerLetter)) {
      khmerText = '';
    }

    // Ensure Chinese source text is preserved
    seg.originalChineseText = origChinese;
    seg.originalText = origChinese;
    seg.original = origChinese;

    // Ensure Khmer translation is preserved across all aliases
    seg.khmerTranslatedText = khmerText;
    seg.khmerText = khmerText;
    seg.khmer = khmerText;

    if (keepOriginalCue) {
      translatedCount++;
    } else if (!khmerText) {
      missingTranslationCount++;
      missingCueIds.push(seg.sourceCueId || seg.segmentId || idx + 1);
      seg.translationStatus = 'review_needed';
      seg.reviewNeeded = true;
      errors.push(
        isPlaceholderKhmer
          ? `រកឃើញអត្ថបទជំនួស "${rawKhmerBeforeFilter}" ដែលមិនទាន់បកប្រែពិតប្រាកដ (ត្រូវការ Review ឬបកប្រែឡើងវិញ)`
          : hasChineseLeak
            ? `រកឃើញតួអក្សរចិននៅសល់ "${rawKhmerBeforeFilter}" ដោយមិនទាន់បកប្រែជាខ្មែរ (Chinese Hanzi Leak — ត្រូវបកប្រែឡើងវិញ)`
            : hadThaiOrLaoBeforeClean
              ? 'រកឃើញតួអក្សរថៃ/ឡាវ ហើយបន្ទាប់ពីលុបចេញគ្មានអត្ថបទខ្មែរនៅសល់ (Thai/Lao Leak — ត្រូវបកប្រែឡើងវិញ)'
              : isPunctuationOnlyKhmer
                ? 'រកឃើញអត្ថបទមានតែសញ្ញាវណ្ណយុត្តិ (គ្មានពាក្យអានជាសំឡេង — ត្រូវការ Review ឬបកប្រែឡើងវិញ)'
                : 'មិនទាន់មានអត្ថបទបកប្រែជាភាសាខ្មែរឡើយ (ត្រូវការ Review)'
      );
    } else if (hasChineseLeak || hasForeignLeak) {
      missingTranslationCount++;
      missingCueIds.push(seg.sourceCueId || seg.segmentId || idx + 1);
      seg.translationStatus = 'review_needed';
      seg.reviewNeeded = true;
      errors.push(
        hasChineseLeak
          ? `រកឃើញតួអក្សរចិនលាយក្នុងអត្ថបទខ្មែរ "${khmerText}" (Chinese Hanzi Leak — ត្រូវបកប្រែជាខ្មែរ ១០០%)`
          : `រកឃើញតួអក្សរបរទេសលាយក្នុងអត្ថបទខ្មែរ "${khmerText}" (Foreign Script Leak — ត្រូវបកប្រែជាខ្មែរ ១០០%)`
      );
    } else if (isDescriptiveSoundSubstitution) {
      missingTranslationCount++;
      missingCueIds.push(seg.sourceCueId || seg.segmentId || idx + 1);
      seg.translationStatus = 'review_needed';
      seg.reviewNeeded = true;
      errors.push(`ប្រើពាក្យពណ៌នា "${khmerText}" ជំនួសសំឡេងពិត "${origChinese}" (ត្រូវបកប្រែជាសំឡេងខ្មែរធម្មជាតិសម្រាប់ TTS)`);
    } else if (!qualityCheck.valid) {
      if (issue) errors.push(issue.reason);
      missingTranslationCount++;
      missingCueIds.push(seg.sourceCueId || seg.segmentId || idx + 1);
      seg.translationStatus = 'review_needed';
      seg.reviewNeeded = true;
      errors.push(
        `អត្ថបទបកប្រែមិនត្រឹមត្រូវ "${khmerText}" (${qualityCheck.code || 'INVALID_TRANSLATION'} — ត្រូវបកប្រែជាភាសាខ្មែរពេញលេញឡើងវិញ)`
      );
    } else if (blockingVerifierCodes.length > 0) {
      missingTranslationCount++;
      const cueRef = seg.sourceCueId || seg.segmentId || idx + 1;
      missingCueIds.push(cueRef);
      seg.translationWarning = seg.translationWarning || blockingVerifierCodes[0];
      seg.translationStatus = 'review_needed';
      seg.reviewNeeded = true;
      seg.translationIssues = [...new Set([...(seg.translationIssues || []), ...(verifierRes?.reasons || [])])];
      errors.push(
        `[${blockingVerifierCodes.join(',')}] អត្ថបទបកប្រែមិនត្រឹមត្រូវ "${khmerText}" — ${verifierRes.reason}`
      );
    } else if (bookishIssues.needsRepair) {
      const cueRef = seg.sourceCueId || seg.segmentId || idx + 1;
      bookishReviewCueIds.push(cueRef);
      missingCueIds.push(cueRef);
      seg.translationWarning = seg.translationWarning || 'BOOKISH_KHMER';
      seg.translationStatus = 'review_needed';
      seg.reviewNeeded = true;
      translatedCount++;
      const flaggedBookish = bookishIssues.totalHard > 0
        ? bookishIssues.hard
        : (bookishIssues.strictContextHits?.length ? bookishIssues.strictContextHits : bookishIssues.context);
      errors.push(
        `[BOOKISH_KHMER] ឃ្លាបែបភាសាសៀវភៅ "${khmerText}" — ${formatBookishRepairFeedback(flaggedBookish)}`
      );
    } else {
      translatedCount++;
      seg.translationStatus = seg.translationStatus === 'review_needed' ? 'translated' : (seg.translationStatus || 'translated');
      if (hadThaiOrLaoBeforeClean) {
        seg.validationWarnings = [...(seg.validationWarnings || []), 'បានសម្អាតតួអក្សរថៃ/ឡាវចេញពីអត្ថបទបកប្រែ'];
      }
    }

    // Advisory only: length and semantic-drop checks expose compression/meaning loss for review
    // without breaking 1:1 mapping or altering user-authored translations.
    const cueRefForReview = seg.sourceCueId || seg.segmentId || idx + 1;
    const isShortSuspicious = !seg.manualTextOverridden && seg.translationSource !== 'manual' && !seg.userOverridden &&
      isSuspiciouslyShortKhmerTranslation(origChinese, khmerText);
    const hasMeaningDrop = Boolean(verifierRes?.meaningLoss && !blockingVerifierCodes.length);
    if (isShortSuspicious || hasMeaningDrop) {
      if (!semanticReviewCueIds.includes(cueRefForReview)) {
        semanticReviewCueIds.push(cueRefForReview);
      }
      seg.reviewNeeded = true;
      if (isShortSuspicious) {
        const warning = 'POTENTIAL_SEMANTIC_LOSS: អត្ថបទខ្មែរខ្លីខ្លាំងធៀបនឹងអត្ថបទចិនដើម សូមពិនិត្យអត្ថន័យ';
        seg.validationWarnings = [...new Set([...(seg.validationWarnings || []), warning])];
      }
      if (hasMeaningDrop) {
        const meaningReasons = verifierRes.reasons.filter((r) => r.startsWith('MISSING_'));
        if (meaningReasons.length) {
          seg.translationIssues = [...new Set([...(seg.translationIssues || []), ...meaningReasons])];
          seg.validationWarnings = [...new Set([...(seg.validationWarnings || []), `MEANING_REVIEW: ${meaningReasons.join('; ')}`])];
        }
      }
    }

    // Advisory duration-budget check aligned with dialogueVerifier computeDialogueBudget (15 ch/s).
    if (!keepOriginalCue && !isRecapMode && !isManualText && khmerText &&
        qualityCheck.valid && !hasChineseLeak && !hasForeignLeak && !isDescriptiveSoundSubstitution &&
        hasTiming && verifierRes?.issues?.includes('OVER_DURATION_BUDGET')) {
      overBudgetCueIds.push(cueRefForReview);
      seg.reviewNeeded = true;
      seg.translationWarning = seg.translationWarning || 'OVER_DURATION_BUDGET';
      const warning = `OVER_DURATION_BUDGET: អត្ថបទខ្មែរ ${verifierRes.charCount} តួអក្សរ វែងជាងដែនកំណត់ ${verifierRes.maxKhmerChars} តួ សម្រាប់រយៈពេល ${slotBudget.slotSec}s`;
      seg.validationWarnings = [...new Set([...(seg.validationWarnings || []), warning])];
      seg.translationIssues = [...new Set([...(seg.translationIssues || []), ...verifierRes.reasons.filter((r) => r.startsWith('OVER_DURATION_BUDGET'))])];
    }

    // Validate start/end timing invariant
    const hasValidTiming =
      typeof seg.startSec === 'number' &&
      Number.isFinite(seg.startSec) &&
      seg.startSec >= 0 &&
      typeof seg.endSec === 'number' &&
      Number.isFinite(seg.endSec) &&
      seg.endSec > seg.startSec;
    if (!hasValidTiming) {
      invalidTimingCueIds.push(seg.sourceCueId || seg.segmentId || idx + 1);
      seg.reviewNeeded = true;
      seg.uncertainTiming = true;
      errors.push(`Timing មិនត្រឹមត្រូវ (startSec=${seg.startSec}, endSec=${seg.endSec})`);
    }

    // Flag uncertain OCR source or delivery ambiguity
    if (seg.uncertainOcr || seg.ocrDisagreement || seg.deliveryReviewNeeded) {
      seg.reviewNeeded = true;
      errors.push('អក្សរចិនដើម ឬប្រភេទសំឡេងមិនសូវច្បាស់ (Uncertain OCR / Ambiguous Cue)');
    }

    seg.reviewNeeded = Boolean(seg.reviewNeeded);
    if (seg.reviewNeeded) {
      reviewNeededCount++;
    }

    seg.validationErrors = [...(seg.validationErrors || []), ...errors];
    validatedSegments.push(seg);
  }

  // Detect any un-consolidated duplicate continuous introduction events before script persistence
  const duplicateIntroductionCueIds = [];
  for (let i = 1; i < validatedSegments.length; i++) {
    const prevSeg = validatedSegments[i - 1];
    const curSeg = validatedSegments[i];
    const prevCat = classifyTextEvent({
      text: prevSeg.originalChineseText,
      textCategory: prevSeg.textCategory,
      position: prevSeg.position,
      orientation: prevSeg.orientation,
      textRegion: prevSeg.textRegion,
      deliveryType: prevSeg.deliveryType,
    });
    const curCat = classifyTextEvent({
      text: curSeg.originalChineseText,
      textCategory: curSeg.textCategory,
      position: curSeg.position,
      orientation: curSeg.orientation,
      textRegion: curSeg.textRegion,
      deliveryType: curSeg.deliveryType,
    });
    if ((isIntroductionCategory(prevCat) || isIntroductionCategory(curCat)) &&
        areContinuousIntroductionEvents(prevSeg, curSeg, { maxGapSec: 0.75 })) {
      duplicateIntroductionCueIds.push(curSeg.sourceCueId || curSeg.segmentId || i + 1);
      if (!curSeg.reviewNeeded) {
        reviewNeededCount++;
      }
      curSeg.reviewNeeded = true;
      curSeg.duplicateIntroductionDetected = true;
      curSeg.validationErrors = [
        ...(curSeg.validationErrors || []),
        'រកឃើញផ្ទាំងណែនាំស្ទួនលើព្រឹត្តិការណ៍តែមួយ (Duplicate Introduction Event Detected)',
      ];
    }
  }

  const totalSegs = validatedSegments.length;
  const translationCompletenessPct = totalSegs > 0
    ? parseFloat(((translatedCount / totalSegs) * 100).toFixed(2))
    : 0;
  const hasBaselineCues = Array.isArray(sourceCues) && sourceCues.length > 0 && sourceCues.some((c) => Boolean(c?.sourceCueId));
  const strictMapping = hasBaselineCues
    ? validateStrictSourceCueMapping(sourceCues, validatedSegments)
    : null;
  const oneToOneMappingValid = strictMapping
    ? Boolean(strictMapping.valid && missingTranslationCount === 0 && duplicateCueIds.length === 0 && invalidTimingCueIds.length === 0)
    : Boolean(totalSegs > 0 && missingTranslationCount === 0 && duplicateCueIds.length === 0 && invalidTimingCueIds.length === 0);

  return {
    validatedSegments,
    validationReport: {
      totalSegments: totalSegs,
      translatedCount,
      missingTranslationCount,
      missingCueIds: strictMapping ? [...new Set([...missingCueIds, ...strictMapping.missingSourceCueIds, ...strictMapping.invalidTranslationCueIds])] : missingCueIds,
      duplicateCueIds: strictMapping ? strictMapping.duplicateSourceCueIds : duplicateCueIds,
      unexpectedCueIds: strictMapping ? strictMapping.unexpectedSourceCueIds : [],
      mismatchedCueIds: strictMapping ? strictMapping.mismatchedOrderCueIds : [],
      invalidTimingCueIds,
      duplicateIntroductionCount: duplicateIntroductionCueIds.length,
      duplicateIntroductionCueIds,
      exactCueIdSetMatch: strictMapping ? strictMapping.exactCueIdSetMatch : null,
      translationCompletenessPct,
      oneToOneMappingValid,
      reviewNeededCount,
      semanticReviewCueIds,
      semanticReviewCount: semanticReviewCueIds.length,
      bookishReviewCueIds,
      bookishReviewCount: bookishReviewCueIds.length,
      overBudgetCueIds,
      overBudgetCount: overBudgetCueIds.length,
      mode,
    },
  };
}

module.exports = {
  translateAndValidateKhmer,
};
