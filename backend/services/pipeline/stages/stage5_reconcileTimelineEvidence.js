const {
  areChineseTextsEquivalent,
  normalizeChineseChars,
} = require('./stage3_extractChineseSubtitles');
const {
  isSingleCharOcrFlickerMatch,
  shouldPreferFlickerReplacement,
} = require('./stage3VisionBatchRunner');
const {
  findCompoundAsrPartitions,
  classifySpeechActivity,
  normalizeChineseWithDigits,
  isFuzzyClauseMatch,
} = require('../../vadAlignmentService');
const {
  classifyTextEvent,
  isIntroductionCategory,
  isNonSpokenMetadataCategory,
  consolidateContinuousIntroductionCues,
  computeChineseCharSimilarity,
  NARRATOR_SPEAKER_LABEL,
  NARRATOR_SPEAKER_ID,
} = require('../../../utils/textEventClassifier');

// Preserve short expressive interjections/vocalizations (啊, 哦, 嗯, 哼, 唉, 咳...) 1:1
// so downstream Step 1 translates them into natural Khmer phonetic expressions for TTS.
function isExclamationOrFiller() {
  return false;
}

/**
 * Compute character edit distance (Levenshtein distance) on normalized Chinese strings
 */
function computeChineseCharDiff(s1, s2) {
  if (s1 === s2) return 0;
  if (!s1 || !s1.length) return (s2 || '').length;
  if (!s2 || !s2.length) return s1.length;
  const d = [];
  for (let i = 0; i <= s1.length; i++) d[i] = [i];
  for (let j = 0; j <= s2.length; j++) d[0][j] = j;
  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost
      );
    }
  }
  return d[s1.length][s2.length];
}

/**
 * Resolve dialogue Chinese text across spoken audio (ASR) and on-screen subtitle (OCR).
 * Adheres to DragonDub AI core dubbing principles:
 * - Spoken dialogue is grounded in audio evidence.
 * - Reliable on-screen subtitles corroborate or correct recognized dialogue when they demonstrably correspond.
 * - When sources conflict, retain both and flag disagreement rather than silently overwriting.
 */
function resolveDialogueChinese({ audioSpeech = '', ocrText = '' }) {
  const cleanAudio = String(audioSpeech || '').trim();
  const cleanOcr = String(ocrText || '').trim();

  // Edge Case 1: Audio only
  if (cleanAudio && !cleanOcr) {
    return {
      resolvedText: cleanAudio,
      isConflict: false,
      resolutionSource: 'audio_asr',
      conflictDetails: null,
    };
  }

  // Edge Case 2: OCR only
  if (cleanOcr && !cleanAudio) {
    return {
      resolvedText: cleanOcr,
      isConflict: false,
      resolutionSource: 'visual_ocr',
      conflictDetails: null,
    };
  }

  // Edge Case 3: Neither exists
  if (!cleanAudio && !cleanOcr) {
    return {
      resolvedText: '',
      isConflict: false,
      resolutionSource: 'none',
      conflictDetails: 'No reliable source evidence exists',
    };
  }

  // Both exist: check correspondence
  const aNorm = normalizeChineseChars(cleanAudio);
  const ocrNorm = normalizeChineseChars(cleanOcr);

  // 1. Exact character identity (identical characters after normalization)
  if (cleanAudio === cleanOcr || aNorm === ocrNorm) {
    return {
      resolvedText: cleanAudio,
      isConflict: false,
      resolutionSource: 'audio_and_ocr',
      conflictDetails: null,
    };
  }

  // 2. Demonstrable correspondence (equivalent, substring, or minor edit diff)
  const isEquivalent = areChineseTextsEquivalent(cleanAudio, cleanOcr);
  const charDiff = computeChineseCharDiff(aNorm, ocrNorm);
  const maxLen = Math.max(aNorm.length, ocrNorm.length);
  const minLen = Math.min(aNorm.length, ocrNorm.length);
  const isSubstring = minLen >= 2 && (aNorm.includes(ocrNorm) || ocrNorm.includes(aNorm));
  const isMinorDiff = maxLen >= 2 && (charDiff <= 2 || (maxLen >= 5 && charDiff / maxLen <= 0.35));

  if (isEquivalent || isSubstring || isMinorDiff) {
    // Subtitle demonstrably corresponds to speech:
    // When studio OCR subtitle is available and differs phonetically from ASR (homophones, names, domain terms),
    // use studio OCR Hanzi to correct phonetic/BGM recognition errors in ASR,
    // while preserving spokenAudioText separately.
    const preferredText = (ocrNorm.length >= aNorm.length || charDiff <= 2) ? cleanOcr : cleanAudio;
    return {
      resolvedText: preferredText,
      isConflict: false,
      resolutionSource: 'corroborated_ocr_asr',
      conflictDetails: null,
    };
  }

  // 3. Real divergence / conflict (different dialogue or commentary)
  return {
    resolvedText: cleanAudio, // Grounded in audio speech for dubbing
    isConflict: true,
    resolutionSource: 'conflicting_dual_source',
    conflictDetails: `Disagreement between spoken audio ("${cleanAudio}") and subtitle ("${cleanOcr}")`,
  };
}

const LOUD_BGM_MIN_OVERLAP_SEC = 0.15;
const LOUD_BGM_MAX_EDGE_GAP_SEC = 0.45;

function isCenteredBottomSubtitleCue(seg) {
  if (!seg) return false;
  const pos = String(seg.position || 'bottom_subtitle').trim().toLowerCase();
  if (pos === 'title_card') return false;
  const ori = String(seg.orientation || 'horizontal').trim().toLowerCase();
  if (ori === 'vertical') return false;
  const region = String(seg.textRegion || 'center_bottom').trim().toLowerCase();
  if (['corner', 'top_center', 'left_vertical', 'right_vertical', 'full_center'].includes(region)) {
    return false;
  }
  return true;
}

function isEligibleActiveSpeechAudio(aSeg) {
  if (!aSeg || typeof aSeg.startSec !== 'number' || typeof aSeg.endSec !== 'number') return false;
  if (aSeg.endSec <= aSeg.startSec) return false;
  if (aSeg.isPureBgm || aSeg.isBgmOnly || aSeg.isSinging) return false;
  const spokenText = String(aSeg.spokenChineseText || aSeg.text || '').trim();
  if (spokenText && isExclamationOrFiller(spokenText)) return false;
  const hasSpokenText = normalizeChineseChars(spokenText).length > 0 || spokenText.length > 0;
  const hasVoiceActivity = Boolean(
    aSeg.hasSpeech ||
    Number(aSeg.acousticF0 || aSeg.pitchHz || 0) > 0 ||
    Number(aSeg.acousticConfidence || 0) >= 0.3 ||
    aSeg.audioGender === 'male' ||
    aSeg.audioGender === 'female' ||
    aSeg.acousticGender === 'male' ||
    aSeg.acousticGender === 'female'
  );
  return hasSpokenText || hasVoiceActivity;
}

function findLoudBgmSpeechMatch(vSeg, audioSegments, usedAudioIndices) {
  const vStart = typeof vSeg.startSec === 'number' ? vSeg.startSec : 0;
  const vEnd = typeof vSeg.endSec === 'number' ? Math.max(vStart + 0.1, vSeg.endSec) : vStart + 1.0;

  let bestUnused = null;
  let bestUsedOverlap = null;

  for (let aIdx = 0; aIdx < audioSegments.length; aIdx++) {
    const aSeg = audioSegments[aIdx];
    if (!isEligibleActiveSpeechAudio(aSeg)) continue;
    const overlap = Math.min(vEnd, aSeg.endSec) - Math.max(vStart, aSeg.startSec);
    const edgeGap = Math.max(0, Math.max(vStart - aSeg.endSec, aSeg.startSec - vEnd));
    const isUsed = usedAudioIndices.has(aIdx);

    if (!isUsed) {
      if (overlap >= LOUD_BGM_MIN_OVERLAP_SEC || edgeGap <= LOUD_BGM_MAX_EDGE_GAP_SEC) {
        if (
          !bestUnused ||
          overlap > bestUnused.overlap + 0.01 ||
          (Math.abs(overlap - bestUnused.overlap) <= 0.01 && edgeGap < bestUnused.edgeGap)
        ) {
          bestUnused = { aIdx, aSeg, overlap, edgeGap, reused: false };
        }
      }
    } else if (overlap >= LOUD_BGM_MIN_OVERLAP_SEC) {
      if (!bestUsedOverlap || overlap > bestUsedOverlap.overlap) {
        bestUsedOverlap = { aIdx, aSeg, overlap, edgeGap: 0, reused: true };
      }
    }
  }

  return bestUnused || bestUsedOverlap;
}

function buildLoudBgmFusedSegment(vSeg, match) {
  const { aSeg, reused } = match;
  const vStart = typeof vSeg.startSec === 'number' ? vSeg.startSec : 0;
  const vEnd = typeof vSeg.endSec === 'number' ? vSeg.endSec : vStart + (vSeg.duration || 1.0);
  const audioStart = typeof aSeg.startSec === 'number' ? aSeg.startSec : vStart;
  const audioEnd = typeof aSeg.endSec === 'number' ? aSeg.endSec : vEnd;

  let sStart;
  let sEnd;
  if (reused) {
    // Bundled ASR interval shared with an adjacent subtitle: anchor strictly to this visual cue
    sStart = vStart;
    sEnd = vEnd;
  } else {
    if (Math.abs(vStart - audioStart) <= 0.3 || audioStart < vStart - 0.35) {
      sStart = vStart;
    } else {
      sStart = Math.min(audioStart, vEnd - 0.35);
    }
    if (Math.abs(vEnd - audioEnd) <= 0.3) {
      sEnd = Math.max(vEnd, audioEnd);
    } else if (audioEnd > vEnd + 0.45) {
      sEnd = Math.max(vEnd, sStart + 0.6);
    } else {
      sEnd = Math.max(audioEnd, sStart + 0.35);
    }
    if (sEnd <= sStart + 0.35) {
      sEnd = vEnd > sStart + 0.35 ? vEnd : sStart + 0.6;
    }
  }

  const startSec = parseFloat(sStart.toFixed(2));
  const dur = parseFloat(Math.max(0.4, sEnd - startSec).toFixed(2));
  const endSec = parseFloat((startSec + dur).toFixed(2));
  const ocrText = String(vSeg.originalChineseText || '').trim();
  const audioSpeech = String(aSeg.spokenChineseText || '').trim();

  return {
    ...(vSeg.sourceCueId ? { sourceCueId: vSeg.sourceCueId } : {}),
    startSec,
    endSec,
    duration: dur,
    sourceStartSec: startSec,
    sourceEndSec: endSec,
    visualStartSec: vStart,
    visualEndSec: vEnd,
    speechStartSec: parseFloat(audioStart.toFixed(2)),
    speechEndSec: parseFloat(audioEnd.toFixed(2)),
    speechDuration: parseFloat(Math.max(0, audioEnd - audioStart).toFixed(2)),
    visualHangoverSec: parseFloat(Math.max(0, vEnd - audioEnd).toFixed(2)),
    originalChineseText: ocrText,
    spokenAudioText: audioSpeech,
    ocrSubtitleText: ocrText,
    position: vSeg.position || 'bottom_subtitle',
    speakerId: vSeg.userOverridden && vSeg.speakerId ? vSeg.speakerId : (aSeg.speakerId || vSeg.speakerId || 'spk_1'),
    ...(vSeg.characterId ? { characterId: vSeg.characterId } : {}),
    ...(vSeg.userOverridden ? { userOverridden: true } : {}),
    ...(vSeg.manualCharacterOverridden ? { manualCharacterOverridden: true } : {}),
    ...(vSeg.voiceOverride ? { voiceOverride: vSeg.voiceOverride } : {}),
    ...(vSeg.voiceAssignmentSource === 'manual' ? { voiceAssignmentSource: 'manual' } : {}),
    ...(vSeg.speakerVisualHint ? { speakerVisualHint: vSeg.speakerVisualHint } : {}),
    ...(vSeg.listenerVisualHint ? { listenerVisualHint: vSeg.listenerVisualHint } : {}),
    ...(vSeg.sceneRelationHint ? { sceneRelationHint: vSeg.sceneRelationHint } : {}),
    ...(vSeg.addressee ? { addressee: vSeg.addressee } : {}),
    ...(vSeg.addresseeId ? { addresseeId: vSeg.addresseeId } : {}),
    ...(vSeg.relationshipType ? { relationshipType: vSeg.relationshipType } : {}),
    ...(vSeg.pronounPair ? { pronounPair: vSeg.pronounPair } : {}),
    voiceGender: aSeg.audioGender || aSeg.acousticGender || vSeg.voiceGender || 'unknown',
    genderConfidence: typeof aSeg.acousticConfidence === 'number' ? aSeg.acousticConfidence : null,
    pitchHz: aSeg.acousticF0 || aSeg.pitchHz || null,
    acousticF0: aSeg.acousticF0 || aSeg.pitchHz || null,
    acousticGender: aSeg.acousticGender || aSeg.audioGender || null,
    acousticConfidence: typeof aSeg.acousticConfidence === 'number' ? aSeg.acousticConfidence : null,
    evidenceSource: 'audio_and_ocr',
    evidenceType: 'fused_visual_audio',
    resolutionSource: 'loud_bgm_ocr_speech_presence',
    confidence: 0.90,
    reviewNeeded: false,
    uncertainTiming: false,
    verifiedBoundary: true,
    skipTts: false,
    subtitleOnly: false,
    isMuted: false,
    isSilentScene: false,
    userTtsOverride: false,
    conflictDetected: false,
    conflictDetails: null,
    disagreementFlag: null,
  };
}

/**
 * Stage 5: Reconcile Timeline Evidence
 * Fuses audio speech evidence (primary source) with visual OCR observations (optional source),
 * enforces a strict Audio-Visual Dual-Evidence Gate (`1 + 1 = OK`, `1 + 0 = NO`, `0 + 1 = NO`)
 * by default whenever BOTH visual OCR and audio ASR tracks are present (with Loud-BGM speech-presence
 * corroboration and automatic graceful fallback when either track is empty).
 * 
 * @param {object} params
 * @param {Array} params.visualSegments
 * @param {Array} params.audioSegments
 * @param {Array} [params.rawObservations=[]]
 * @param {number} params.durationSec
 * @param {boolean} [params.requireDualEvidence=true]
 * @returns {Promise<{ reconciledSegments: Array, reconciliationMeta: object }>}
 */
const { mergeSubtitleRuns, sameFlow } = require('../../../utils/subtitleRuns');

async function reconcileTimelineEvidence({
  visualSegments = [],
  audioSegments = [],
  rawObservations = [],
  durationSec = 0,
  requireDualEvidence = true,
}) {
  visualSegments = mergeSubtitleRuns(visualSegments);
  const merged = [];
  const usedAudioIndices = new Set();
  const hasVisualTrack = Array.isArray(visualSegments) && visualSegments.length > 0;
  const hasAudioTrack = Array.isArray(audioSegments) && audioSegments.length > 0;
  const dualEvidenceGateActive = Boolean(requireDualEvidence && hasVisualTrack && hasAudioTrack);
  let droppedVisualOnlyCount = 0;
  let droppedAudioOnlyCount = 0;
  let loudBgmFallbackCount = 0;

  // Count non-spoken metadata visual items (watermarks, credit screens, decorative stamps)
  // that consolidateContinuousIntroductionCues filters out when dropNonSpokenMetadata is true.
  const preFilteredMetadataCount = (Array.isArray(visualSegments) ? visualSegments : []).filter((vSeg) => {
    if (!vSeg) return false;
    const cat = classifyTextEvent({
      text: vSeg.originalChineseText || vSeg.chineseText || vSeg.textZh || '',
      textCategory: vSeg.textCategory,
      position: vSeg.position,
      orientation: vSeg.orientation,
      textRegion: vSeg.textRegion,
      deliveryType: vSeg.deliveryType,
    });
    return isNonSpokenMetadataCategory(cat);
  }).length;
  if (dualEvidenceGateActive) {
    droppedVisualOnlyCount += preFilteredMetadataCount;
  }

  // Consolidate continuous introduction/title events (vertical fragments, OCR blur variants)
  // while keeping simultaneous dialogue and distinct spoken dialogue lines intact.
  const consolidatedVisuals = consolidateContinuousIntroductionCues(visualSegments, {
    rawObservations,
    maxGapSec: 0.75,
    dropNonSpokenMetadata: true,
  });

  // Phase 2: Detect compound ASR sentences partitioned across multiple visual subtitle cards
  const { partitionMap, matchedAudioIndices } = findCompoundAsrPartitions(consolidatedVisuals, audioSegments);
  for (const aIdx of matchedAudioIndices) {
    usedAudioIndices.add(aIdx);
  }

  const unmatchedVisuals = [];

  // 1A. Correlate Visual Segments with Audio Speech Segments (compound partition + text/fuzzy match)
  for (let vIdx = 0; vIdx < consolidatedVisuals.length; vIdx++) {
    const vSeg = consolidatedVisuals[vIdx];

    // Skip pure exclamations / interjections (啊, 哦, 嗯, etc.) — keep original audio
    if (isExclamationOrFiller(vSeg.originalChineseText)) {
      continue; // រំលងចោល ទុកសំឡេងដើម
    }

    // Check if this visual segment was partitioned from a compound ASR sentence
    if (partitionMap.has(vIdx)) {
      const part = partitionMap.get(vIdx);
      const aSeg = part.aSeg;
      const ocrText = String(vSeg.originalChineseText || '').trim();
      const audioSpeech = part.spokenAudioText;
      const resolution = resolveDialogueChinese({ audioSpeech, ocrText, position: vSeg.position });

      // Anchor compound-ASR partition to burned-in subtitle boundaries so an early ASR onset
      // (e.g. bundling a preceding line's audio tail) never pulls this cue into the previous subtitle.
      const vStart = typeof vSeg.startSec === 'number' ? vSeg.startSec : null;
      const vEnd = typeof vSeg.endSec === 'number' ? vSeg.endSec : null;
      let pStart = typeof part.speechStartSec === 'number' ? part.speechStartSec : (vStart ?? 0);
      let pEnd = typeof part.speechEndSec === 'number' ? part.speechEndSec : (vEnd ?? pStart + 1.0);
      if (vStart !== null && pStart < vStart - 0.35) {
        pStart = vStart;
      }
      if (vEnd !== null && pEnd > vEnd + 0.45) {
        pEnd = Math.max(vEnd, pStart + 0.6);
      }
      if (pEnd <= pStart + 0.35) {
        pEnd = vEnd !== null && vEnd > pStart + 0.35 ? vEnd : pStart + 0.6;
      }
      pStart = parseFloat(pStart.toFixed(2));
      pEnd = parseFloat(pEnd.toFixed(2));
      const pDur = parseFloat(Math.max(0.4, pEnd - pStart).toFixed(2));

      merged.push({
        ...(vSeg.sourceCueId ? { sourceCueId: vSeg.sourceCueId } : {}),
        startSec: pStart,
        endSec: pEnd,
        duration: pDur,
        sourceStartSec: pStart,
        sourceEndSec: pEnd,
        ...(vStart !== null ? { visualStartSec: vStart } : {}),
        ...(vEnd !== null ? { visualEndSec: vEnd } : {}),
        speechStartSec: part.speechStartSec,
        speechEndSec: part.speechEndSec,
        speechDuration: part.speechDuration,
        visualHangoverSec: part.visualHangoverSec,
        originalChineseText: resolution.resolvedText,
        spokenAudioText: audioSpeech,
        ocrSubtitleText: ocrText,
        position: vSeg.position || 'bottom_subtitle',
        speakerId: vSeg.userOverridden && vSeg.speakerId ? vSeg.speakerId : (aSeg.speakerId || vSeg.speakerId || 'spk_1'),
        ...(vSeg.characterId ? { characterId: vSeg.characterId } : {}),
        ...(vSeg.userOverridden ? { userOverridden: true } : {}),
        ...(vSeg.manualCharacterOverridden ? { manualCharacterOverridden: true } : {}),
        ...(vSeg.voiceOverride ? { voiceOverride: vSeg.voiceOverride } : {}),
        ...(vSeg.voiceAssignmentSource === 'manual' ? { voiceAssignmentSource: 'manual' } : {}),
        ...(vSeg.speakerVisualHint ? { speakerVisualHint: vSeg.speakerVisualHint } : {}),
        ...(vSeg.listenerVisualHint ? { listenerVisualHint: vSeg.listenerVisualHint } : {}),
        ...(vSeg.sceneRelationHint ? { sceneRelationHint: vSeg.sceneRelationHint } : {}),
        ...(vSeg.addressee ? { addressee: vSeg.addressee } : {}),
        ...(vSeg.addresseeId ? { addresseeId: vSeg.addresseeId } : {}),
        ...(vSeg.relationshipType ? { relationshipType: vSeg.relationshipType } : {}),
        ...(vSeg.pronounPair ? { pronounPair: vSeg.pronounPair } : {}),
        voiceGender: aSeg.audioGender || aSeg.acousticGender || 'unknown',
        genderConfidence: typeof aSeg.acousticConfidence === 'number' ? aSeg.acousticConfidence : null,
        pitchHz: aSeg.acousticF0 || null,
        acousticF0: aSeg.acousticF0 || null,
        acousticGender: aSeg.acousticGender || null,
        acousticConfidence: typeof aSeg.acousticConfidence === 'number' ? aSeg.acousticConfidence : null,
        evidenceSource: 'audio_and_ocr',
        evidenceType: 'fused_visual_audio',
        resolutionSource: resolution.resolutionSource,
        confidence: resolution.isConflict ? 0.70 : 0.95,
        reviewNeeded: resolution.isConflict,
        uncertainTiming: false,
        verifiedBoundary: true,
        skipTts: false,
        subtitleOnly: false,
        isMuted: false,
        isSilentScene: false,
        userTtsOverride: false,
        conflictDetected: resolution.isConflict,
        conflictDetails: resolution.conflictDetails,
        disagreementFlag: resolution.isConflict ? 'OCR_ASR_DIVERGENCE' : null,
      });
      continue;
    }

    let matchedAudio = null;
    let bestAudioIdx = -1;

    const vCategory = classifyTextEvent({
      text: vSeg.originalChineseText,
      textCategory: vSeg.textCategory,
      position: vSeg.position,
      orientation: vSeg.orientation,
      textRegion: vSeg.textRegion,
      deliveryType: vSeg.deliveryType,
    });

    if (isNonSpokenMetadataCategory(vCategory)) {
      if (dualEvidenceGateActive) {
        droppedVisualOnlyCount += 1;
      }
      continue;
    }

    // Meaningful introductions / lore / title cards:
    // - If original audio ALREADY narrates the introduction, reconcile into ONE fused narration cue (no duplicate TTS)
    // - Otherwise emit ONE active narration cue (consistent narrator voice) for meaningful intros/lore
    // - Pure decorative / tiny unspoken time cards remain subtitle-only muted overlays
    if (vSeg.position === 'title_card' || isIntroductionCategory(vCategory)) {
      let matchingNarrationIdx = -1;
      let matchingNarrationSeg = null;
      let bestScore = 0;
      for (let aIdx = 0; aIdx < audioSegments.length; aIdx++) {
        if (usedAudioIndices.has(aIdx)) continue;
        const aSeg = audioSegments[aIdx];
        if (!aSeg || aSeg.startSec > vSeg.endSec + 0.85 || aSeg.endSec < vSeg.startSec - 0.85) continue;
        const aTxt = String(aSeg.spokenChineseText || '').trim();
        if (!aTxt) continue;
        const vTxt = String(vSeg.originalChineseText || '').trim();
        const sim = computeChineseCharSimilarity(vTxt, aTxt);
        const isNarrationMatch =
          areChineseTextsEquivalent(vTxt, aTxt) ||
          isFuzzyClauseMatch(vTxt, aTxt) ||
          sim >= 0.55;
        if (isNarrationMatch && sim >= bestScore) {
          bestScore = sim;
          matchingNarrationIdx = aIdx;
          matchingNarrationSeg = aSeg;
        }
      }

      if (matchingNarrationSeg) {
        usedAudioIndices.add(matchingNarrationIdx);
        const resolution = resolveDialogueChinese({
          audioSpeech: matchingNarrationSeg.spokenChineseText,
          ocrText: vSeg.originalChineseText,
          position: 'title_card',
        });
        const mergedStart = parseFloat(Math.min(vSeg.startSec, matchingNarrationSeg.startSec).toFixed(2));
        const mergedEnd = parseFloat(Math.max(vSeg.endSec, matchingNarrationSeg.endSec).toFixed(2));
        merged.push({
          ...(vSeg.sourceCueId ? { sourceCueId: vSeg.sourceCueId } : {}),
          startSec: mergedStart,
          endSec: mergedEnd,
          duration: parseFloat(Math.max(0.35, mergedEnd - mergedStart).toFixed(2)),
          sourceStartSec: mergedStart,
          sourceEndSec: mergedEnd,
          speechStartSec: matchingNarrationSeg.startSec,
          speechEndSec: matchingNarrationSeg.endSec,
          speechDuration: parseFloat((matchingNarrationSeg.endSec - matchingNarrationSeg.startSec).toFixed(2)),
          visualHangoverSec: parseFloat(Math.max(0, vSeg.endSec - matchingNarrationSeg.endSec).toFixed(2)),
          originalChineseText: resolution.resolvedText,
          spokenAudioText: matchingNarrationSeg.spokenChineseText,
          ocrSubtitleText: vSeg.originalChineseText,
          position: 'title_card',
          textCategory: vCategory,
          orientation: vSeg.orientation || 'vertical',
          textRegion: vSeg.textRegion || '',
          deliveryType: 'narration',
          speaker: NARRATOR_SPEAKER_LABEL,
          speakerName: NARRATOR_SPEAKER_LABEL,
          speakerId: NARRATOR_SPEAKER_ID,
          characterId: NARRATOR_SPEAKER_ID,
          ...(vSeg.speakerVisualHint ? { speakerVisualHint: vSeg.speakerVisualHint } : {}),
          ...(vSeg.listenerVisualHint ? { listenerVisualHint: vSeg.listenerVisualHint } : {}),
          ...(vSeg.sceneRelationHint ? { sceneRelationHint: vSeg.sceneRelationHint } : {}),
          voiceGender: matchingNarrationSeg.audioGender || matchingNarrationSeg.acousticGender || 'unknown',
          genderConfidence: typeof matchingNarrationSeg.acousticConfidence === 'number' ? matchingNarrationSeg.acousticConfidence : null,
          pitchHz: matchingNarrationSeg.acousticF0 || null,
          acousticF0: matchingNarrationSeg.acousticF0 || null,
          acousticGender: matchingNarrationSeg.acousticGender || null,
          acousticConfidence: typeof matchingNarrationSeg.acousticConfidence === 'number' ? matchingNarrationSeg.acousticConfidence : null,
          evidenceSource: 'audio_and_ocr',
          evidenceType: 'fused_visual_audio',
          resolutionSource: resolution.resolutionSource,
          confidence: 0.94,
          reviewNeeded: false,
          uncertainTiming: false,
          verifiedBoundary: true,
          skipTts: false,
          subtitleOnly: false,
          isMuted: false,
          isSilentScene: false,
          userTtsOverride: false,
        });
        continue;
      }

      if (dualEvidenceGateActive) {
        // 1 + 0 = NO: Unmatched title card / silent credit / intro without narration audio is dropped
        droppedVisualOnlyCount += 1;
        continue;
      }

      const narrateIntro = isIntroductionCategory(vCategory);
      merged.push({
        ...(vSeg.sourceCueId ? { sourceCueId: vSeg.sourceCueId } : {}),
        startSec: vSeg.startSec,
        endSec: vSeg.endSec,
        duration: vSeg.duration,
        sourceStartSec: vSeg.startSec,
        sourceEndSec: vSeg.endSec,
        speechStartSec: null,
        speechEndSec: null,
        speechDuration: 0,
        visualHangoverSec: 0,
        originalChineseText: vSeg.originalChineseText,
        spokenAudioText: '',
        ocrSubtitleText: vSeg.originalChineseText,
        position: 'title_card',
        textCategory: vCategory,
        orientation: vSeg.orientation || 'vertical',
        textRegion: vSeg.textRegion || '',
        deliveryType: narrateIntro ? 'narration' : (vSeg.deliveryType || 'dialogue'),
        speaker: NARRATOR_SPEAKER_LABEL,
        speakerName: NARRATOR_SPEAKER_LABEL,
        speakerId: NARRATOR_SPEAKER_ID,
        characterId: NARRATOR_SPEAKER_ID,
        ...(vSeg.speakerVisualHint ? { speakerVisualHint: vSeg.speakerVisualHint } : {}),
        ...(vSeg.listenerVisualHint ? { listenerVisualHint: vSeg.listenerVisualHint } : {}),
        ...(vSeg.sceneRelationHint ? { sceneRelationHint: vSeg.sceneRelationHint } : {}),
        voiceGender: 'unknown',
        genderConfidence: null,
        evidenceSource: 'visual_ocr',
        evidenceType: 'visual_only',
        confidence: narrateIntro ? 0.9 : 0.75,
        reviewNeeded: narrateIntro ? false : true,
        uncertainTiming: !vSeg.verifiedDisappearance,
        verifiedBoundary: Boolean(vSeg.verifiedDisappearance),
        skipTts: !narrateIntro,
        subtitleOnly: !narrateIntro,
        isMuted: !narrateIntro,
        isSilentScene: !narrateIntro,
        userTtsOverride: false,
      });
      continue;
    }

    for (let aIdx = 0; aIdx < audioSegments.length; aIdx++) {
      if (usedAudioIndices.has(aIdx)) continue;
      const aSeg = audioSegments[aIdx];
      // Skip pure exclamations / interjections (啊, 哦, 嗯, etc.) — keep original audio
      if (isExclamationOrFiller(aSeg.spokenChineseText)) {
        continue; // រំលងចោល ទុកសំឡេងដើម
      }
      // Time overlap window (+/- 2.0s tolerance between speech and subtitle appearance)
      const timeOverlap = (vSeg.startSec <= aSeg.endSec + 2.0) && (aSeg.startSec <= vSeg.endSec + 2.0);
      const textMatch = areChineseTextsEquivalent(vSeg.originalChineseText, aSeg.spokenChineseText);
      const fuzzyMatch = isFuzzyClauseMatch(aSeg.spokenChineseText, vSeg.originalChineseText);

      const vNorm = normalizeChineseWithDigits(vSeg.originalChineseText || '');
      const aNorm = normalizeChineseWithDigits(aSeg.spokenChineseText || '');
      const substringMatch = (vNorm.length >= 2 && aNorm.length >= 2) && (vNorm.includes(aNorm) || aNorm.includes(vNorm));
      const charDiff = computeChineseCharDiff(vNorm, aNorm);
      const maxLen = Math.max(vNorm.length, aNorm.length);
      const isMinorDiff = maxLen >= 2 && (charDiff <= 2 || (maxLen >= 5 && charDiff / maxLen <= 0.35));

      if (timeOverlap && (textMatch || fuzzyMatch || substringMatch || isMinorDiff || vNorm.length === 0)) {
        matchedAudio = aSeg;
        bestAudioIdx = aIdx;
        break;
      }
    }

    if (matchedAudio && bestAudioIdx !== -1) {
      usedAudioIndices.add(bestAudioIdx);
      // Subtitle + Spoken Audio anchor rule:
      // - Within tight lip-sync tolerance (<= 0.35s early / <= 0.45s late), refine to actual spoken speech onset.
      // - If ASR starts >0.35s BEFORE the burned-in subtitle appears (or overshoots >0.45s after it disappears),
      //   clamp to the visual subtitle boundary so this cue never invades the previous/next subtitle on screen.
      const vStart = typeof vSeg.startSec === 'number' ? vSeg.startSec : null;
      const vEnd = typeof vSeg.endSec === 'number' ? vSeg.endSec : null;
      const audioStart = typeof matchedAudio.startSec === 'number' ? matchedAudio.startSec : (vStart ?? 0);
      const audioEnd = typeof matchedAudio.endSec === 'number' ? matchedAudio.endSec : (vEnd ?? audioStart + 1);
      let sStart;
      if (vStart !== null && Math.abs(vStart - audioStart) <= 0.3) {
        sStart = vStart;
      } else if (vStart !== null && audioStart < vStart - 0.35) {
        sStart = vStart;
      } else {
        sStart = audioStart;
      }
      let sEnd;
      if (vEnd !== null && Math.abs(vEnd - audioEnd) <= 0.3) {
        sEnd = Math.max(vEnd, audioEnd);
      } else if (vEnd !== null && audioEnd > vEnd + 0.45) {
        sEnd = Math.max(vEnd, sStart + 0.6);
      } else {
        sEnd = audioEnd;
      }
      if (sEnd <= sStart + 0.35) {
        sEnd = vEnd !== null && vEnd > sStart + 0.35 ? vEnd : sStart + 0.6;
      }
      const dur = Math.max(0.6, parseFloat((sEnd - sStart).toFixed(2)));
      const hangover = Math.max(0, parseFloat(((vEnd ?? audioEnd) - audioEnd).toFixed(2)));

      // Ground spoken dialogue in audio evidence; use OCR subtitle to corroborate/correct recognized Hanzi
      const audioSpeech = String(matchedAudio.spokenChineseText || '').trim();
      const ocrText = String(vSeg.originalChineseText || '').trim();
      const resolution = resolveDialogueChinese({ audioSpeech, ocrText, position: vSeg.position });

      merged.push({
        ...(vSeg.sourceCueId ? { sourceCueId: vSeg.sourceCueId } : {}),
        startSec: parseFloat(sStart.toFixed(2)),
        endSec: parseFloat((sStart + dur).toFixed(2)),
        duration: dur,
        sourceStartSec: parseFloat(sStart.toFixed(2)),
        sourceEndSec: parseFloat((sStart + dur).toFixed(2)),
        ...(vStart !== null ? { visualStartSec: vStart } : {}),
        ...(vEnd !== null ? { visualEndSec: vEnd } : {}),
        speechStartSec: parseFloat(audioStart.toFixed(2)),
        speechEndSec: parseFloat(audioEnd.toFixed(2)),
        speechDuration: parseFloat((audioEnd - audioStart).toFixed(2)),
        visualHangoverSec: hangover,
        originalChineseText: resolution.resolvedText,
        spokenAudioText: audioSpeech,
        ocrSubtitleText: ocrText,
        position: vSeg.position || 'bottom_subtitle',
        speakerId: vSeg.userOverridden && vSeg.speakerId ? vSeg.speakerId : (matchedAudio.speakerId || vSeg.speakerId || 'spk_1'),
        ...(vSeg.characterId ? { characterId: vSeg.characterId } : {}),
        ...(vSeg.userOverridden ? { userOverridden: true } : {}),
        ...(vSeg.manualCharacterOverridden ? { manualCharacterOverridden: true } : {}),
        ...(vSeg.voiceOverride ? { voiceOverride: vSeg.voiceOverride } : {}),
        ...(vSeg.voiceAssignmentSource === 'manual' ? { voiceAssignmentSource: 'manual' } : {}),
        ...(vSeg.speakerVisualHint ? { speakerVisualHint: vSeg.speakerVisualHint } : {}),
        ...(vSeg.listenerVisualHint ? { listenerVisualHint: vSeg.listenerVisualHint } : {}),
        ...(vSeg.sceneRelationHint ? { sceneRelationHint: vSeg.sceneRelationHint } : {}),
        ...(vSeg.addressee ? { addressee: vSeg.addressee } : {}),
        ...(vSeg.addresseeId ? { addresseeId: vSeg.addresseeId } : {}),
        ...(vSeg.relationshipType ? { relationshipType: vSeg.relationshipType } : {}),
        ...(vSeg.pronounPair ? { pronounPair: vSeg.pronounPair } : {}),
        voiceGender: matchedAudio.audioGender || matchedAudio.acousticGender || 'unknown',
        genderConfidence: typeof matchedAudio.acousticConfidence === 'number' ? matchedAudio.acousticConfidence : null,
        pitchHz: matchedAudio.acousticF0 || null,
        acousticF0: matchedAudio.acousticF0 || null,
        acousticGender: matchedAudio.acousticGender || null,
        acousticConfidence: typeof matchedAudio.acousticConfidence === 'number' ? matchedAudio.acousticConfidence : null,
        evidenceSource: 'audio_and_ocr',
        evidenceType: 'fused_visual_audio',
        resolutionSource: resolution.resolutionSource,
        confidence: resolution.isConflict ? 0.70 : 0.95,
        reviewNeeded: resolution.isConflict,
        uncertainTiming: false,
        verifiedBoundary: true,
        skipTts: false,
        subtitleOnly: false,
        isMuted: false,
        isSilentScene: false,
        userTtsOverride: false,
        conflictDetected: resolution.isConflict,
        conflictDetails: resolution.conflictDetails,
        disagreementFlag: resolution.isConflict ? 'OCR_ASR_DIVERGENCE' : null,
      });
    } else {
      unmatchedVisuals.push({ vSeg, vCategory });
    }
  }

  // 1B. Loud-BGM Speech-Presence Fallback (Still 1 + 1) & 1 + 0 Visual-Only Gate
  for (const { vSeg, vCategory } of unmatchedVisuals) {
    if (dualEvidenceGateActive) {
      if (isCenteredBottomSubtitleCue(vSeg) && !isIntroductionCategory(vCategory)) {
        const loudBgmMatch = findLoudBgmSpeechMatch(vSeg, audioSegments, usedAudioIndices);
        if (loudBgmMatch) {
          if (!loudBgmMatch.reused) {
            usedAudioIndices.add(loudBgmMatch.aIdx);
          }
          merged.push(buildLoudBgmFusedSegment(vSeg, loudBgmMatch));
          loudBgmFallbackCount += 1;
          continue;
        }
      }
      // 1 + 0 = NO: Drop unmatched visual_only segments (watermarks, credit screens, silent text)
      droppedVisualOnlyCount += 1;
      continue;
    }

    // Safe Fallback (audioSegments empty or requireDualEvidence=false): preserve visual_only cue
    // Only genuine title_cards are muted from TTS; dialogue subtitles are voiced
    const isTitle = vSeg.position === 'title_card';
    merged.push({
      ...(vSeg.sourceCueId ? { sourceCueId: vSeg.sourceCueId } : {}),
      startSec: vSeg.startSec,
      endSec: vSeg.endSec,
      duration: vSeg.duration,
      sourceStartSec: vSeg.startSec,
      sourceEndSec: vSeg.endSec,
      speechStartSec: null,
      speechEndSec: null,
      speechDuration: 0,
      visualHangoverSec: 0,
      originalChineseText: vSeg.originalChineseText,
      spokenAudioText: '',
      ocrSubtitleText: vSeg.originalChineseText,
      position: vSeg.position || 'bottom_subtitle',
      speakerId: vSeg.speakerId || 'spk_narrator',
      ...(vSeg.characterId ? { characterId: vSeg.characterId } : {}),
      ...(vSeg.userOverridden ? { userOverridden: true } : {}),
      ...(vSeg.manualCharacterOverridden ? { manualCharacterOverridden: true } : {}),
      ...(vSeg.voiceOverride ? { voiceOverride: vSeg.voiceOverride } : {}),
      ...(vSeg.voiceAssignmentSource === 'manual' ? { voiceAssignmentSource: 'manual' } : {}),
      ...(vSeg.speakerVisualHint ? { speakerVisualHint: vSeg.speakerVisualHint } : {}),
      ...(vSeg.listenerVisualHint ? { listenerVisualHint: vSeg.listenerVisualHint } : {}),
      ...(vSeg.sceneRelationHint ? { sceneRelationHint: vSeg.sceneRelationHint } : {}),
      ...(vSeg.addressee ? { addressee: vSeg.addressee } : {}),
      ...(vSeg.addresseeId ? { addresseeId: vSeg.addresseeId } : {}),
      ...(vSeg.relationshipType ? { relationshipType: vSeg.relationshipType } : {}),
      ...(vSeg.pronounPair ? { pronounPair: vSeg.pronounPair } : {}),
      voiceGender: vSeg.voiceGender || 'unknown',
      genderConfidence: null,
      evidenceSource: 'visual_ocr',
      evidenceType: 'visual_only',
      confidence: 0.75,
      reviewNeeded: isTitle,
      uncertainTiming: !vSeg.verifiedDisappearance,
      verifiedBoundary: Boolean(vSeg.verifiedDisappearance),
      isSilentScene: isTitle,
      subtitleOnly: isTitle,
      skipTts: isTitle,
      isMuted: isTitle,
      userTtsOverride: false,
    });
  }

  // 2. Add Audio-only Dialogue Segments or Fuse with Existing Overlapping Visual Segments
  for (let aIdx = 0; aIdx < audioSegments.length; aIdx++) {
    if (usedAudioIndices.has(aIdx)) continue;
    const aSeg = audioSegments[aIdx];
    if (aSeg.spokenChineseText && normalizeChineseChars(aSeg.spokenChineseText).length > 0) {
      // Skip pure exclamations / interjections (啊, 哦, 嗯, etc.) — keep original audio
      if (isExclamationOrFiller(aSeg.spokenChineseText)) {
        continue; // រំលងចោល ទុកសំឡេងដើម
      }
      // Check if an existing segment overlaps closely in time (within 1.0s) and demonstrably corresponds
      const overlappingIdx = merged.findIndex((m) => {
        const timeClose = Math.abs(m.startSec - aSeg.startSec) < 1.0 ||
          (aSeg.startSec >= m.startSec - 0.4 && aSeg.startSec <= m.endSec + 0.4);
        if (!timeClose) return false;
        // Never merge speech into title cards or graphics
        if (m.position === 'title_card') return false;

        if (areChineseTextsEquivalent(m.originalChineseText, aSeg.spokenChineseText) || isFuzzyClauseMatch(aSeg.spokenChineseText, m.originalChineseText)) return true;
        const mNorm = normalizeChineseWithDigits(m.originalChineseText || '');
        const aNorm = normalizeChineseWithDigits(aSeg.spokenChineseText || '');
        if (mNorm.length >= 2 && aNorm.length >= 2 && (mNorm.includes(aNorm) || aNorm.includes(mNorm))) return true;

        const charDiff = computeChineseCharDiff(mNorm, aNorm);
        const maxLen = Math.max(mNorm.length, aNorm.length);
        if (maxLen >= 2 && (charDiff <= 2 || (maxLen >= 5 && charDiff / maxLen <= 0.35))) return true;

        // If existing visual segment was empty/unassigned, associate with audio
        if (mNorm.length === 0 && (m.evidenceSource === 'visual_ocr' || m.evidenceType === 'visual_only')) return true;
        return false;
      });

      if (overlappingIdx !== -1) {
        // Upgrade existing visual segment by reconciling audio speech and OCR evidence
        const target = merged[overlappingIdx];
        const audioSpeech = String(aSeg.spokenChineseText || '').trim();
        const ocrText = String(target.ocrSubtitleText || target.originalChineseText || '').trim();
        const resolution = resolveDialogueChinese({ audioSpeech, ocrText, position: target.position });

        target.spokenAudioText = audioSpeech;
        target.ocrSubtitleText = ocrText;
        target.originalChineseText = resolution.resolvedText;
        target.evidenceSource = 'audio_and_ocr';
        target.evidenceType = 'fused_visual_audio';
        target.resolutionSource = resolution.resolutionSource;
        target.speakerId = aSeg.speakerId || target.speakerId;
        target.voiceGender = aSeg.audioGender || aSeg.acousticGender || target.voiceGender;
        target.genderConfidence = aSeg.acousticConfidence || aSeg.audioConfidence || target.genderConfidence;
        target.pitchHz = aSeg.acousticF0 || target.pitchHz || null;
        target.acousticF0 = aSeg.acousticF0 || target.acousticF0 || null;
        target.acousticGender = aSeg.acousticGender || target.acousticGender || null;
        target.acousticConfidence = typeof aSeg.acousticConfidence === 'number' ? aSeg.acousticConfidence : (target.acousticConfidence ?? null);
        
        // STEP 2A: Visual cue boundary preservation. A segment must never expand across subsequent OCR cue boundaries.
        target.startSec = parseFloat(Math.min(target.startSec, aSeg.startSec).toFixed(2));
        const nextVisual = merged.slice(overlappingIdx + 1).find(m => m.startSec > target.startSec && (m.evidenceSource === 'visual_ocr' || m.evidenceType === 'visual_only'));
        const maxAllowedEnd = nextVisual ? Math.min(aSeg.endSec, nextVisual.startSec) : aSeg.endSec;
        target.endSec = parseFloat(Math.max(target.endSec, Math.min(target.endSec + 0.5, maxAllowedEnd)).toFixed(2));
        target.duration = parseFloat(Math.max(0.6, target.endSec - target.startSec).toFixed(2));
        target.sourceStartSec = target.startSec;
        target.sourceEndSec = target.endSec;
        target.reviewNeeded = resolution.isConflict;
        target.uncertainTiming = false;
        target.conflictDetected = resolution.isConflict;
        target.conflictDetails = resolution.conflictDetails;
        target.disagreementFlag = resolution.isConflict ? 'OCR_ASR_DIVERGENCE' : null;
        target.skipTts = false;
        target.subtitleOnly = false;
        target.isMuted = false;
        target.isSilentScene = false;
      } else {
        if (dualEvidenceGateActive) {
          // 0 + 1 = NO: Drop unmatched audio_only segments (song lyrics, crowd chatter, unsubtitled noise)
          droppedAudioOnlyCount += 1;
          continue;
        }

        // Evaluate unmatched audio segment with speech activity classifier:
        // Distinguishes spoken dialogue, singing, BGM, SFX, and silence.
        const classification = classifySpeechActivity({
          hasAsrText: Boolean(aSeg.spokenChineseText && aSeg.spokenChineseText.trim()),
          hasAcousticVoice: (aSeg.acousticConfidence >= 0.50 && aSeg.acousticF0 > 0) || (aSeg.audioGender === 'male' || aSeg.audioGender === 'female'),
          isTitleCard: false,
          asrConfidence: aSeg.audioConfidence,
          isBgmOnly: Boolean(aSeg.isBgmOnly || aSeg.isPureBgm),
          isPureBgm: Boolean(aSeg.isPureBgm),
          isSinging: Boolean(aSeg.isSinging),
          audioEvents: aSeg.audioEvents || [],
          ocrHasText: false,
          speechDuration: aSeg.duration,
        });

        if (classification.rejectFromDialogueTimeline) {
          console.log(`[Stage 5 Reconciliation] 🛡️ Rejected non-dialogue audio candidate #${aIdx + 1} (${aSeg.startSec}s - ${aSeg.endSec}s): Case ${classification.caseType} ("${aSeg.spokenChineseText.substring(0, 30)}")`);
          continue;
        }

        merged.push({
          sourceCueId: aSeg.sourceCueId || `cue_asr_${Math.round((aSeg.startSec || 0) * 100)}_${aIdx + 1}`,
          startSec: aSeg.startSec,
          endSec: aSeg.endSec,
          duration: aSeg.duration,
          sourceStartSec: aSeg.sourceStartSec || aSeg.startSec,
          sourceEndSec: aSeg.sourceEndSec || aSeg.endSec,
          originalChineseText: aSeg.spokenChineseText,
          spokenAudioText: aSeg.spokenChineseText,
          ocrSubtitleText: '',
          position: 'dialogue_speech',
          speakerId: aSeg.speakerId || 'spk_1',
          voiceGender: aSeg.audioGender || aSeg.acousticGender || 'unknown',
          genderConfidence: aSeg.acousticConfidence || aSeg.audioConfidence || 0.9,
          pitchHz: aSeg.acousticF0 || null,
          acousticF0: aSeg.acousticF0 || null,
          acousticGender: aSeg.acousticGender || null,
          acousticConfidence: typeof aSeg.acousticConfidence === 'number' ? aSeg.acousticConfidence : null,
          evidenceSource: 'audio_asr',
          evidenceType: 'audio_only',
          confidence: aSeg.audioConfidence || 0.9,
          reviewNeeded: classification.reviewNeeded,
          skipTts: classification.skipTts,
          subtitleOnly: classification.subtitleOnly,
          isMuted: classification.isMuted,
          isSilentScene: classification.isSilentScene,
          uncertainTiming: false,
          verifiedBoundary: true,
        });
      }
    }
  }

  // Retain scene and source boundaries even when reconciliation rebuilds the cue.
  const bySource = new Map(consolidatedVisuals.filter(v => v.sourceCueId).map(v => [v.sourceCueId, v]));
  for (const seg of merged) {
    const source = bySource.get(seg.sourceCueId);
    if (!source) continue;
    for (const key of ['sceneId', 'shotId', 'sceneCut', 'speakerChangeDetected', 'verifiedEmptyBefore', 'mergedClipNumbers']) {
      if (source[key] != null) seg[key] = source[key];
    }
    if (!source.mergedClipNumbers) continue;
    const start = Math.max(source.startSec, seg.startSec);
    const end = Math.min(source.endSec, seg.endSec);
    seg.startSec = end > start ? start : source.startSec;
    seg.endSec = end > start ? end : source.endSec;
    seg.duration = +(seg.endSec - seg.startSec).toFixed(6);
    seg.sourceStartSec = source.startSec;
    seg.sourceEndSec = source.endSec;
    if (seg.speechStartSec != null) {
      seg.speechStartSec = seg.startSec;
      seg.speechEndSec = seg.endSec;
      seg.speechDuration = seg.duration;
    }
  }
  // 3. Sort chronologically
  merged.sort((a, b) => a.startSec - b.startSec);

  // 3.5. Pre-Deduplication: Remove exact duplicate startSec tracks (prevents 5-layer overlap)
  // បើមាន Segment ច្រើនចាប់ផ្ដើមនៅវិនាទីជាន់គ្នា (±0.3s) ឱ្យរក្សាតែមួយ (មាន confidence ខ្ពស់ជាង)
  const preDeduplicated = [];
  for (const seg of merged) {
    const existing = preDeduplicated.find((s) => {
      if (!sameFlow(s, seg) || Math.abs(s.startSec - seg.startSec) > 0.3) return false;
      const s1 = String(s.originalChineseText || '').trim();
      const s2 = String(seg.originalChineseText || '').trim();
      if (!s1 || !s2) return true;
      return areChineseTextsEquivalent(s1, s2);
    });
    if (existing) {
      // Keep the one with higher confidence or longer duration
      if ((seg.confidence || 0) > (existing.confidence || 0) ||
          ((seg.confidence || 0) === (existing.confidence || 0) && (seg.duration || 0) > (existing.duration || 0))) {
        // Replace with better segment
        const idx = preDeduplicated.indexOf(existing);
        preDeduplicated[idx] = seg;
      }
      // Otherwise skip duplicate
    } else {
      preDeduplicated.push(seg);
    }
  }
  merged.length = 0;
  merged.push(...preDeduplicated);

  // 4. Multi-factor Deduplication & Dual-Source Reconciliation
  // NEVER deduplicate based on start-time difference alone! Require corroborating evidence:
  // (a) Speaker identity match (different speakers must NEVER be merged),
  // (b) Source provenance (fusing audio ASR with visual OCR of same dialogue event),
  // (c) Text similarity or substring containment,
  // (d) True temporal overlap.
  const deduplicated = [];
  for (const seg of merged) {
    if (deduplicated.length === 0) {
      deduplicated.push({
        ...seg,
        evidenceSources: Array.isArray(seg.evidenceSources) ? seg.evidenceSources : [seg.evidenceSource || 'audio_asr'],
      });
      continue;
    }
    const prev = deduplicated[deduplicated.length - 1];

    // Check 1: Speaker identity
    // For cross-sensor matching (e.g. visual OCR + audio ASR), visual OCR cannot determine acoustic speaker
    // and was assigned a placeholder ('spk_narrator' or 'unknown'). Allow cross-sensor merge regardless of placeholder.
    const isPlaceholderSpeaker = (id) => !id || id === 'spk_narrator' || id === 'spk_unknown' || id === 'unknown';
    const isSameSpeaker = isPlaceholderSpeaker(prev.speakerId) || isPlaceholderSpeaker(seg.speakerId) || prev.speakerId === seg.speakerId;

    // Check 2: True Mathematical Time Intersection
    const intersectStart = Math.max(prev.startSec, seg.startSec);
    const intersectEnd = Math.min(prev.endSec, seg.endSec);
    const overlapDuration = Math.max(0, parseFloat((intersectEnd - intersectStart).toFixed(2)));
    const minDur = Math.min(prev.duration, seg.duration);
    const overlapRatio = minDur > 0 ? parseFloat((overlapDuration / minDur).toFixed(2)) : 0;
    const hasTrueIntersection = overlapDuration >= 0.25 || overlapRatio >= 0.40;
    const timeGap = parseFloat(Math.max(0, seg.startSec - prev.endSec).toFixed(2));

    // Check 3: Text equivalence & Substring overlap (supporting conservative fuzzy matching)
    const isEquivalent = areChineseTextsEquivalent(seg.originalChineseText, prev.originalChineseText) ||
      isFuzzyClauseMatch(seg.originalChineseText, prev.originalChineseText);
    const sNorm = normalizeChineseWithDigits(seg.originalChineseText || '');
    const pNorm = normalizeChineseWithDigits(prev.originalChineseText || '');
    const isSub = (sNorm.length > 0 && pNorm.length > 0) && (sNorm.includes(pNorm) || pNorm.includes(sNorm));

    // Check 4: Source Provenance (Cross-sensor duplicate: e.g. OCR subtitle card + ASR speech)
    const prevSrc = prev.evidenceSource || (prev.evidenceSources && prev.evidenceSources[0]) || '';
    const curSrc = seg.evidenceSource || (seg.evidenceSources && seg.evidenceSources[0]) || '';
    const isCrossSensor = (
      (prevSrc.includes('ocr') && curSrc.includes('asr')) ||
      (prevSrc.includes('asr') && curSrc.includes('ocr')) ||
      (prevSrc.includes('ocr') && curSrc.includes('audio')) ||
      (prevSrc.includes('asr') && curSrc.includes('visual')) ||
      (prevSrc === 'visual_ocr' && curSrc === 'audio_and_ocr') ||
      (prevSrc === 'audio_and_ocr' && curSrc === 'visual_ocr')
    );

    const prevIntro = isIntroductionCategory(prev.textCategory) || prev.position === 'title_card';
    const curIntro = isIntroductionCategory(seg.textCategory) || seg.position === 'title_card';
    const compatibleKind = (prevIntro === curIntro) || isCrossSensor;

    // Merge ONLY when corroborated by TRUE mathematical intersection, same speaker, compatible text category, and text equivalence:
    const shouldMerge = compatibleKind && (isCrossSensor || sameFlow(prev, seg)) && (
      (isSameSpeaker && hasTrueIntersection && (
        (isCrossSensor && (isEquivalent || isSub || sNorm.length === 0 || pNorm.length === 0)) ||
        isEquivalent ||
        (isSub && (sNorm.length >= 2 || pNorm.length >= 2))
      )) ||
      (isEquivalent && (hasTrueIntersection || timeGap <= 0.45))
    );

    if (shouldMerge) {
      // Merge into single continuous segment (preserve immutable visual sourceCueId when present)
      if (!prev.sourceCueId && seg.sourceCueId) {
        prev.sourceCueId = seg.sourceCueId;
      } else if (prev.sourceCueId && String(prev.sourceCueId).startsWith('cue_asr_') && seg.sourceCueId && !String(seg.sourceCueId).startsWith('cue_asr_')) {
        prev.sourceCueId = seg.sourceCueId;
      }
      const mergedStart = Math.min(prev.startSec, seg.startSec);
      const mergedEnd = Math.max(prev.endSec, seg.endSec);
      prev.startSec = parseFloat(mergedStart.toFixed(2));
      prev.endSec = parseFloat(mergedEnd.toFixed(2));
      prev.duration = parseFloat((prev.endSec - prev.startSec).toFixed(2));
      prev.sourceStartSec = prev.startSec;
      prev.sourceEndSec = prev.endSec;

      // Track both evidence sources
      const combinedSources = new Set([
        ...(prev.evidenceSources || [prev.evidenceSource || 'audio_asr']),
        ...(seg.evidenceSources || [seg.evidenceSource || 'visual_ocr']),
      ]);
      prev.evidenceSources = Array.from(combinedSources);
      prev.evidenceSource = 'audio_and_ocr';
      prev.evidenceType = 'fused_visual_audio';

      // Adopt acoustic speaker info from ASR if available:
      if (curSrc === 'audio_asr' || (seg.speakerId && !isPlaceholderSpeaker(seg.speakerId))) {
        prev.speakerId = seg.speakerId;
        if (seg.voiceGender && seg.voiceGender !== 'unknown') prev.voiceGender = seg.voiceGender;
        if (seg.pitchHz) prev.pitchHz = seg.pitchHz;
        if (seg.acousticF0) prev.acousticF0 = seg.acousticF0;
        if (seg.acousticGender && seg.acousticGender !== 'unknown') prev.acousticGender = seg.acousticGender;
        if (typeof seg.acousticConfidence === 'number') prev.acousticConfidence = seg.acousticConfidence;
      }
      // If visual segment was previously muted/skipTts, activate it because speech is corroborated:
      if (seg.evidenceSource === 'audio_asr' || seg.spokenChineseText || seg.spokenAudioText) {
        prev.skipTts = false;
        prev.subtitleOnly = false;
        prev.isMuted = false;
        prev.isSilentScene = false;
      }

      // Reconcile spoken audio and OCR subtitle evidence without destructive overwrite
      const audioSpeech = String(seg.spokenAudioText || prev.spokenAudioText || '').trim();
      const ocrText = String(seg.ocrSubtitleText || prev.ocrSubtitleText || '').trim();
      const resolution = resolveDialogueChinese({ audioSpeech, ocrText, position: prev.position });

      prev.spokenAudioText = audioSpeech;
      prev.ocrSubtitleText = ocrText;
      prev.originalChineseText = resolution.resolvedText;
      prev.resolutionSource = resolution.resolutionSource;
      if (!prev.speakerVisualHint && seg.speakerVisualHint) prev.speakerVisualHint = seg.speakerVisualHint;
      if (!prev.listenerVisualHint && seg.listenerVisualHint) prev.listenerVisualHint = seg.listenerVisualHint;
      if (!prev.sceneRelationHint && seg.sceneRelationHint) prev.sceneRelationHint = seg.sceneRelationHint;
      if (!prev.addressee && seg.addressee) prev.addressee = seg.addressee;
      if (!prev.addresseeId && seg.addresseeId) prev.addresseeId = seg.addresseeId;
      if (!prev.relationshipType && seg.relationshipType) prev.relationshipType = seg.relationshipType;
      if (!prev.pronounPair && seg.pronounPair) prev.pronounPair = seg.pronounPair;
      if (resolution.isConflict) {
        prev.reviewNeeded = true;
        prev.conflictDetected = true;
        prev.conflictDetails = resolution.conflictDetails;
        prev.disagreementFlag = 'OCR_ASR_DIVERGENCE';
      }
      continue;
    }

    deduplicated.push({
      ...seg,
      evidenceSources: Array.isArray(seg.evidenceSources) ? seg.evidenceSources : [seg.evidenceSource || 'audio_asr'],
    });
  }

  // 4.5. Subtitle-Anchored Non-Overlap Enforcement for Sequential Visual Cues:
  // Burned-in subtitles on screen never display two different dialogue lines at the same time.
  // When both adjacent cues carry visual subtitle evidence (visual_ocr / audio_and_ocr) and
  // overlap due to ASR drift or linger tail, resolve a clean non-overlapping cut boundary so
  // Step 1 outputs exact sequential speaking slots (preserving distinct OCR vs ASR conflict pairs).
  const hasVisualEvidence = (seg) =>
    Boolean(seg && (seg.evidenceSource === 'visual_ocr' || seg.evidenceSource === 'audio_and_ocr' || seg.evidenceType === 'fused_visual_audio' || seg.evidenceType === 'visual_only'));
  for (let i = 1; i < deduplicated.length; i++) {
    const prev = deduplicated[i - 1];
    const cur = deduplicated[i];
    if (!hasVisualEvidence(prev) || !hasVisualEvidence(cur)) continue;
    if (prev.endSec <= cur.startSec + 0.02) continue;

    const minCueDur = 0.4;
    const curVisualStart = typeof cur.visualStartSec === 'number' ? cur.visualStartSec : null;
    let boundary;
    if (curVisualStart !== null && curVisualStart >= prev.startSec + minCueDur) {
      boundary = Math.max(cur.startSec, Math.min(curVisualStart, cur.endSec - minCueDur));
    } else if (cur.startSec >= prev.startSec + minCueDur) {
      boundary = cur.startSec;
    } else {
      boundary = parseFloat((prev.startSec + minCueDur).toFixed(2));
    }

    boundary = parseFloat(boundary.toFixed(2));
    prev.endSec = boundary;
    prev.sourceEndSec = boundary;
    prev.duration = parseFloat(Math.max(minCueDur, prev.endSec - prev.startSec).toFixed(2));

    if (cur.startSec < boundary) {
      cur.startSec = boundary;
      cur.sourceStartSec = boundary;
      if (cur.endSec < cur.startSec + minCueDur) {
        cur.endSec = parseFloat((cur.startSec + minCueDur).toFixed(2));
        cur.sourceEndSec = cur.endSec;
      }
      cur.duration = parseFloat(Math.max(minCueDur, cur.endSec - cur.startSec).toFixed(2));
    }
  }

  // 5. Inspect for Legitimate Silence vs Suspicious Gaps
  const gaps = [];
  if (deduplicated.length > 0) {
    let prevEnd = 0;
    for (const seg of deduplicated) {
      if (seg.startSec - prevEnd >= 3.0) {
        gaps.push({
          startSec: prevEnd,
          endSec: seg.startSec,
          duration: parseFloat((seg.startSec - prevEnd).toFixed(2)),
          type: 'legitimate_silence',
        });
      }
      prevEnd = Math.max(prevEnd, seg.endSec);
    }
    if (durationSec > 0 && durationSec - prevEnd >= 3.0) {
      gaps.push({
        startSec: prevEnd,
        endSec: durationSec,
        duration: parseFloat((durationSec - prevEnd).toFixed(2)),
        type: 'legitimate_silence',
      });
    }
  }

  return {
    reconciledSegments: deduplicated,
    reconciliationMeta: {
      totalVisualSegments: visualSegments.length,
      totalAudioSegments: audioSegments.length,
      fusedSegmentsCount: deduplicated.filter((s) => s.evidenceType === 'fused_visual_audio' || s.evidenceSource === 'audio_and_ocr').length,
      visualOnlyCount: deduplicated.filter((s) => s.evidenceType === 'visual_only' || s.evidenceSource === 'visual_ocr').length,
      audioOnlyCount: deduplicated.filter((s) => s.evidenceType === 'audio_only' || s.evidenceSource === 'audio_asr').length,
      droppedVisualOnlyCount,
      droppedAudioOnlyCount,
      loudBgmFallbackCount,
      dualEvidenceGateActive,
      legitimateSilencesIdentified: gaps.length,
    },
  };
}

/**
 * Subtitle-grounded OCR + Spoken Chinese Audio (SenseVoice ASR) corroboration for Fast OCR mode.
 * - Strictly preserves subtitle cue boundaries (NEVER invents extra ASR-only cues where no subtitle exists).
 * - Attaches overlapping spoken Chinese audio (`spokenAudioText`) and ASR acoustic gender (`male`/`female`).
 * - Self-heals visual OCR typos when corroborated by spoken audio (e.g. "20方" -> "20万", "生目" -> "生日").
 * - Collapses adjacent/overlapping 1-char OCR flicker duplicates while preferring the ASR-corroborated text.
 */
function corroborateOcrCuesWithAsr(ocrCues = [], audioSegments = []) {
  if (!Array.isArray(ocrCues) || ocrCues.length === 0) {
    return { cues: [], corroboratedCount: 0, healedCount: 0, mergedFlickerCount: 0 };
  }
  const validAudio = Array.isArray(audioSegments)
    ? audioSegments.filter((a) => a && typeof a.startSec === 'number' && typeof a.endSec === 'number')
    : [];

  let corroboratedCount = 0;
  let healedCount = 0;

  const enriched = ocrCues.map((cue) => {
    const cStart = Number(cue.startSec ?? cue.sourceStartSec ?? 0);
    const cEnd = Math.max(cStart + 0.1, Number(cue.endSec ?? cue.sourceEndSec ?? cStart + 1.0));
    const cMid = (cStart + cEnd) / 2;

    const overlapping = validAudio
      .map((a) => {
        const ov = Math.min(cEnd, a.endSec) - Math.max(cStart, a.startSec);
        const containsMid = cMid >= a.startSec - 0.15 && cMid <= a.endSec + 0.15;
        return { seg: a, overlap: ov, containsMid };
      })
      .filter((x) => x.overlap >= 0.12 || x.containsMid)
      .sort((x, y) => y.overlap - x.overlap);

    let origZh = String(cue.originalChineseText || cue.chineseText || cue.textZh || '').trim();
    const spokenParts = overlapping
      .map((x) => String(x.seg.spokenChineseText || x.seg.rawSenseVoiceText || x.seg.spokenAudioText || x.seg.originalChineseText || x.seg.chineseText || x.seg.text || '').trim())
      .filter((t) => /[\u4e00-\u9fa5]/.test(t));
    const spokenAudioText = spokenParts.join('');

    const bestAudio = overlapping[0]?.seg || null;
    const asrGender = String(bestAudio?.acousticGender || bestAudio?.audioGender || bestAudio?.gender || '').toLowerCase();
    const asrF0 = Number(bestAudio?.pitchHz || bestAudio?.acousticF0 || 0);

    let isCorroborated = false;
    if (spokenAudioText && origZh) {
      let healed = origZh;
      if (/\d方/.test(healed) && (/[万萬]/.test(spokenAudioText) || /\d方/.test(healed))) {
        healed = healed.replace(/(\d)方/g, '$1万');
      }
      if (healed.includes('生目') && spokenAudioText.includes('生日')) {
        healed = healed.replace(/生目/g, '生日');
      }
      if (healed !== origZh) {
        origZh = healed;
        healedCount += 1;
      }

      const ocrNorm = normalizeChineseChars(origZh);
      const asrNorm = normalizeChineseChars(spokenAudioText);
      const simDiff = computeChineseCharDiff(ocrNorm, asrNorm);
      const maxL = Math.max(ocrNorm.length, asrNorm.length, 1);
      if (
        ocrNorm === asrNorm ||
        asrNorm.includes(ocrNorm) ||
        ocrNorm.includes(asrNorm) ||
        areChineseTextsEquivalent(origZh, spokenAudioText) ||
        (maxL >= 4 && simDiff / maxL <= 0.45)
      ) {
        isCorroborated = true;
        corroboratedCount += 1;
      }
    }

    return {
      ...cue,
      originalChineseText: origZh,
      chineseText: origZh,
      textZh: origZh,
      spokenAudioText: spokenAudioText || cue.spokenAudioText || '',
      ocrAsrCorroborated: isCorroborated,
      ...(isCorroborated ? { evidenceSource: 'audio_and_ocr', evidenceType: 'fused_visual_audio' } : {}),
      ...((!cue.acousticGender || cue.acousticGender === 'unknown') && (asrGender === 'male' || asrGender === 'female')
        ? { acousticGender: asrGender }
        : {}),
      ...(!(Number(cue.pitchHz || cue.acousticF0 || 0) > 0) && asrF0 > 0
        ? { pitchHz: asrF0, acousticF0: asrF0 }
        : {}),
    };
  });

  // Final pass: collapse any remaining overlapping/adjacent 1-char OCR flicker duplicates
  const merged = [];
  let mergedFlickerCount = 0;
  for (const cue of enriched) {
    if (merged.length === 0) {
      merged.push(cue);
      continue;
    }
    const prev = merged[merged.length - 1];
    const gap = parseFloat(((Number(cue.startSec) || 0) - (Number(prev.endSec) || 0)).toFixed(2));
    const prevZh = String(prev.originalChineseText || prev.chineseText || '').trim();
    const curZh = String(cue.originalChineseText || cue.chineseText || '').trim();
    const isExact = normalizeChineseChars(prevZh) === normalizeChineseChars(curZh) && normalizeChineseChars(prevZh).length > 0;
    const isFlicker = !isExact && isSingleCharOcrFlickerMatch(prevZh, curZh);

    if (sameFlow(prev, cue) && gap <= 0.25 && (isExact || isFlicker)) {
      const prevDur = Math.max(0, (Number(prev.endSec) || 0) - (Number(prev.startSec) || 0));
      const cueDur = Math.max(0, (Number(cue.endSec) || 0) - (Number(cue.startSec) || 0));
      prev.endSec = Math.max(Number(prev.endSec) || 0, Number(cue.endSec) || 0);
      prev.duration = parseFloat(Math.max(0.35, prev.endSec - (Number(prev.startSec) || 0)).toFixed(2));
      if (typeof prev.sourceEndSec === 'number') {
        prev.sourceEndSec = Math.max(prev.sourceEndSec, prev.endSec);
      }
      const prevSim = prev.spokenAudioText ? computeChineseCharDiff(normalizeChineseChars(prevZh), normalizeChineseChars(prev.spokenAudioText)) : 999;
      const curSim = cue.spokenAudioText ? computeChineseCharDiff(normalizeChineseChars(curZh), normalizeChineseChars(cue.spokenAudioText)) : 999;
      const preferCue = curSim < prevSim || (isFlicker && shouldPreferFlickerReplacement(prevZh, curZh, prevDur, cueDur));
      if (preferCue) {
        prev.originalChineseText = curZh;
        prev.chineseText = curZh;
        prev.textZh = curZh;
      }
      if (!prev.spokenAudioText && cue.spokenAudioText) {
        prev.spokenAudioText = cue.spokenAudioText;
      }
      prev.ocrAsrCorroborated = Boolean(prev.ocrAsrCorroborated || cue.ocrAsrCorroborated);
      mergedFlickerCount += 1;
    } else {
      merged.push(cue);
    }
  }

  // Drop non-spoken watermark / promo / decorative metadata cues that survived into OCR+ASR output
  const cleanCues = merged.filter((cue) => {
    const zh = String(cue.originalChineseText || cue.chineseText || cue.textZh || '').trim();
    if (!zh) return false;
    const cat = classifyTextEvent({
      text: zh,
      textCategory: cue.textCategory,
      position: cue.position || 'bottom_subtitle',
      orientation: cue.orientation || 'horizontal',
      textRegion: cue.textRegion || 'center_bottom',
      deliveryType: cue.deliveryType || 'dialogue',
    });
    return !isNonSpokenMetadataCategory(cat);
  });

  return { cues: cleanCues, corroboratedCount, healedCount, mergedFlickerCount };
}

module.exports = {
  reconcileTimelineEvidence,
  corroborateOcrCuesWithAsr,
  resolveDialogueChinese,
  computeChineseCharDiff,
};
