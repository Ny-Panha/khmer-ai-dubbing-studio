'use strict';

// Only consume ordered Step 1 observations or explicit imports, never hydrate saved clips here.
function normalizedSubtitle(text) {
  return String(text || '').normalize('NFKC').replace(/[\s\p{P}\u200b-\u200d\ufeff]/gu, '');
}

function protectedCue(c) {
  return c.userEdited || c.manuallyEdited || c.textEdited || c.userOverridden ||
    c.manualCharacterOverridden || c.manualTextOverridden || c.translationSource === 'manual' ||
    c.voiceOverride || c.genderSource === 'manual' || c.userAdded || c.userShifted || c.userTrimmed ||
    c.locked || c.isLocked || c.voiceAssignmentSource === 'manual';
}

function sameFlow(a, b) {
  if (protectedCue(a) || protectedCue(b) || b.sceneChange || b.sceneCut || b.speakerChangeDetected ||
      b.sceneChanged || b.verifiedEmptyBefore || !!a.skipTts !== !!b.skipTts) return false;
  const known = v => v != null && v !== '' && !['unknown', 'spk_unknown', 'spk_narrator'].includes(v);
  return ['part','episodeId','sceneId','shotId','speakerId','speaker','speakerName','speakerVisualHint',
    'visualGender','gender','voiceGender','voiceId','position','deliveryType'].every(k =>
    !known(a[k]) || !known(b[k]) || a[k] === b[k]);
}

function mergeSummary(cues) {
  const mergedClips = cues.map(c => c.mergedClipNumbers).filter(ids => ids?.length > 1);
  const mergedCount = mergedClips.reduce((n, ids) => n + ids.length - 1, 0);
  const message = mergedCount ? 'Merged ' + mergedCount + ' duplicate clips: ' +
    mergedClips.map(ids => ids.map(id => '#' + id).join(' + ')).join(', ') : '';
  const windows = cues.filter(c => c.mergedClipNumbers?.length > 1)
    .map(c => ({ startSec: c.startSec, endSec: c.endSec }));
  return { mergedCount, mergedClips, message, windows };
}

function mergeSubtitleRuns(cues, { importOnly = false, combine, flicker } = {}) {
  const out = [];
  const ids = (c, i) => c.mergedClipNumbers || [c.cueNumber ?? c.id ?? c.segmentId ?? i + 1];
  const text = c => c.originalChineseText || c.chineseText || c.textZh || c.originalText || c.text || c.khmerText;
  const key = c => {
    const value = normalizedSubtitle(text(c));
    // In this idiom OCR confuses the right-hand blade radical in 剐 with 刷 or 别.
    return importOnly ? value : value.replace(/要杀要[刷别]悉听尊便/g, '要杀要剐悉听尊便');
  };
  let firstIndex = 0;
  for (const [i, cue] of cues.entries()) {
    const prev = out.at(-1);
    const left = prev && key(prev), right = key(cue);
    const gap = prev && cue.startSec - prev.endSec;
    const growing = !importOnly && left && /\p{Script=Han}/u.test(left) &&
      !/^[哦啊哎嗯哼呀哈]$/u.test(left) && right.startsWith(left);
    const variant = !importOnly && left && left !== right && !growing && flicker?.(left, right);
    if (!prev || !left || (left !== right && !growing && !variant) ||
        !(gap <= 0.500000001 && cue.startSec >= prev.startSec && cue.endSec > cue.startSec &&
          prev.endSec > prev.startSec) || !sameFlow(prev, cue)) {
      firstIndex = i;
      out.push(cue);
      continue;
    }
    const final = right.length > left.length || (normalizedSubtitle(text(prev)) !== left &&
      normalizedSubtitle(text(cue)) === right) ? cue : prev;
    const endSec = Math.max(prev.endSec, cue.endSec);
    const merged = {
      ...(combine ? combine(prev, cue) : prev),
      startSec: prev.startSec, endSec, duration: +(endSec - prev.startSec).toFixed(6),
      mergedClipNumbers: [...ids(prev, firstIndex), ...ids(cue, i)],
    };
    if (!importOnly && !variant) {
      for (const k of ['originalChineseText','chineseText','textZh','ocrSubtitleText','originalText','original','text']) {
        if (k in merged || k in final) merged[k] = text(final);
      }
      for (const k of ['khmer','khmerText','khmerTranslatedText','textKh']) {
        if (final[k]) merged[k] = final[k];
      }
    }
    if (prev.sourceStartSec != null) merged.sourceStartSec = prev.sourceStartSec;
    for (const k of ['sourceEndSec','ocrEndSec','endSeconds','speechEndSec']) {
      if (k in merged || k in cue) merged[k] = cue[k] ?? endSec;
    }
    for (const k of ['speakerId','speaker','sceneId','shotId','voiceId','gender','visualGender']) {
      if (cue[k] && (!merged[k] || merged[k] === 'unknown')) merged[k] = cue[k];
    }
    for (const k of ['speechDuration','sourceSpeechDuration','availableSlotDuration','slotDuration']) {
      if (k in merged) merged[k] = merged.duration;
    }
    for (const k of ['end','endTime']) {
      if (k in merged && cue.endSec >= prev.endSec) merged[k] = cue[k] ?? merged[k];
    }
    out[out.length - 1] = merged;
  }
  return out;
}
// Check against the latest disk revision, including edits made during the OCR job.
function editedMergeConflicts(segments, windows) {
  if (!windows?.length || !Array.isArray(segments)) return [];
  return segments.filter(c => protectedCue(c) && windows.some(w => {
    const start = c.startSec ?? c.startSeconds ?? c.sourceStartSec;
    const end = c.endSec ?? c.endSeconds ?? c.sourceEndSec;
    const center = (Number(start) + Number(end)) / 2;
    return center >= w.startSec && center < w.endSec;
  })).map(c => c.id ?? c.segmentId ?? c.sourceCueId);
}

module.exports = { editedMergeConflicts, mergeSubtitleRuns, mergeSummary, sameFlow, normalizedSubtitle };
