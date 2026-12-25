const { pinyin } = require('pinyin-pro');
const { formatSecondsToTimecode } = require('./pipelineTypes');
const { isBottomDialogueOcrCue, stripDecorativeSubtitleNoise } = require('./stages/stage3VisionBatchRunner');

const round = n => Math.round(n * 100) / 100;

// Timing-only fallback when ASR transcribes homophone(s) in place of OCR text
// (e.g. 休沐/修木, 妈/马). Never rewrites the subtitle characters.
function isHomophoneTimingMatch(text, chars) {
  if (text.length < 5 || chars.length !== text.length) return false;
  const diffs = [];
  for (let j = 0; j < text.length; j++) {
    if (chars[j] !== text[j]) diffs.push(j);
  }
  if (!diffs.length || (text.length - diffs.length) / text.length < 0.6) return false;
  const adjacentPair = diffs.length === 2 && diffs[1] === diffs[0] + 1;
  if (diffs.length > 1 && !adjacentPair) return false;
  const srcPy = pinyin(text, { toneType: 'none', type: 'array' });
  const tokPy = pinyin(chars.join(''), { toneType: 'none', type: 'array' });
  return diffs.every(j => Boolean(srcPy[j]) && srcPy[j] === tokPy[j]);
}

function tokenMatch(cue, span, exactOnly = false) {
  const text = cue.chineseText;
  if (!/^[\u4e00-\u9fff]{3,80}$/.test(text) || !Array.isArray(span.tokenTimes) ||
      span.isPureBgm || span.isSinging || cue.manualTextOverridden) return null;
  if (span.tokenTimes.some(t => !Array.isArray(t) || typeof t[0] !== 'string' ||
      !/^[\u4e00-\u9fff\p{P}\s]$/u.test(t[0]))) return null;
  const tokens = span.tokenTimes.filter(t => /^[\u4e00-\u9fff]$/.test(t[0]));
  if (tokens.some(([, t], i) => !Number.isFinite(t) || t < span.startSec || t >= span.endSec ||
      (i && t < tokens[i - 1][1]))) return null;
  const rawStart = Number.isFinite(cue.ocrStartSec) ? cue.ocrStartSec : cue.startSec;
  // Use the extra onset only when the subtitle corroborates the repeat.
  const repeat = span.leadingRepeat;
  if (tokens.length && Array.isArray(repeat) && text.startsWith(repeat[0] + repeat[0]) &&
      repeat[0] === tokens[0][0] && Number.isFinite(repeat[1]) && repeat[1] >= 0 &&
      repeat[1] < span.startSec && span.startSec - repeat[1] <= 0.75 &&
      Math.abs(rawStart - repeat[1]) <= 0.3) tokens.unshift(repeat);
  if (rawStart <= 0.25 && Number.isFinite(span.openingOnset) && span.openingOnset >= 0 &&
      tokens[0]?.[1] <= 0.3 && span.openingOnset < tokens[0][1]) {
    tokens[0] = [tokens[0][0], span.openingOnset];
  }
  const matches = [];
  for (let i = 0; i + text.length <= tokens.length; i++) {
    const start = tokens[i][1];
    if (Math.abs(start - cue.startSec) > 0.75) continue;
    const endIndex = i + text.length;
    const last = tokens[endIndex - 1][1];
    // Cap the last syllable at the next onset, VAD end, or a short tail before a pause.
    const measured = span.voicedEnds?.[last];
    const tail = Number.isFinite(measured) && measured > last + 0.32 && measured <= last + 0.62
      ? measured : last + 0.32;
    const end = Math.min(tokens[endIndex]?.[1] ?? span.endSec, span.endSec, tail);
    if (end - start < 0.15 || Math.abs(end - cue.endSec) > 0.75 ||
        start >= cue.endSec || end <= cue.startSec) continue;
    const chars = tokens.slice(i, endIndex).map(t => t[0]);
    const k = chars.findIndex((ch, j) => ch !== text[j]);
    if (exactOnly && k >= 0) continue;
    // Common spoken particles are interchangeable only for matching time.
    // Keep the actual subtitle spelling for translation.
    const particle = k > 0 && text.length >= 6 && /[啊呀]/.test(text[k]) && /[啊呀]/.test(chars[k]) &&
      chars.slice(k + 1).join('') === text.slice(k + 1);
    const rareGlyphMatch = k >= 0 && !particle && text.length >= 9 && k >= 3 && k < text.length - 3 &&
      chars.slice(k + 1).join('') === text.slice(k + 1);
    const homophoneMatch = k >= 0 && !particle && !rareGlyphMatch && isHomophoneTimingMatch(text, chars);
    if (k >= 0 && !particle && !rareGlyphMatch && !homophoneMatch) continue;
    matches.push({ span, start: round(start), end: round(end) });
  }
  // ASR may collapse an internal reduplicated verb. Never drop OCR text
  // or accept another mismatch on this second pass.
  if (!exactOnly && !matches.length && text.length >= 8) {
    const pairs = [...text.matchAll(/(.)\1/gu)];
    if (pairs.length === 1 && pairs[0].index >= 2 && pairs[0].index <= text.length - 4) {
      const k = pairs[0].index;
      return tokenMatch({ ...cue, chineseText: text.slice(0, k) + text.slice(k + 1) }, span, true);
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function timed(cue, start, end, source) {
  const duration = round(end - start);
  return {
    ...cue, timingSource: source, uncertainTiming: source !== 'asr',
    ocrStartSec: Number.isFinite(cue.ocrStartSec) ? cue.ocrStartSec : cue.startSec,
    ocrEndSec: Number.isFinite(cue.ocrEndSec) ? cue.ocrEndSec : cue.endSec,
    startSec: start, endSec: end, sourceStartSec: start, sourceEndSec: end,
    speechStartSec: start, speechEndSec: end, duration, speechDuration: duration,
    availableSlotDuration: duration, slotDuration: duration,
    start: formatSecondsToTimecode(start), startTime: formatSecondsToTimecode(start),
    end: formatSecondsToTimecode(end), endTime: formatSecondsToTimecode(end),
  };
}

// Stage 4 returns absolute episode seconds even on later chunks. Match only
// unambiguous speech windows. Never synthesize a subtitle from ASR text.
function alignSubtitleSpeech(cues, audio = []) {
  const subtitles = cues.map(cue => {
    const text = stripDecorativeSubtitleNoise(cue.originalChineseText || cue.chineseText || cue.textZh);
    return { ...cue, originalChineseText: text, chineseText: text, textZh: text, ocrSubtitleText: text };
  }).filter(isBottomDialogueOcrCue);
  const speech = audio.filter(a => Number.isFinite(a?.startSec) && a.startSec >= 0 &&
    Number.isFinite(a.endSec) && a.endSec > a.startSec).sort((a, b) => a.startSec - b.startSec);
  let cursor = 0;
  const matches = [];
  const aligned = subtitles.map((cue, i) => {
    const fallback = { ...cue, uncertainTiming: true, timingSource: 'ocr' };
    while (cursor < speech.length && speech[cursor].endSec <= cue.startSec) cursor++;
    const hits = [];
    for (let j = cursor; j < speech.length && speech[j].startSec < cue.endSec; j++) {
      const a = speech[j];
      const overlap = Math.min(a.endSec, cue.endSec) - Math.max(a.startSec, cue.startSec);
      const halfWindow = 0.5 * Math.min(a.endSec - a.startSec, cue.endSec - cue.startSec);
      const shared = a.startSec < (subtitles[i - 1]?.endSec ?? 0) - 0.12 ||
        a.endSec > (subtitles[i + 1]?.startSec ?? Infinity) + 0.12;
      if (overlap >= (shared ? Math.min(0.35, halfWindow) : halfWindow)) hits.push(a);
    }
    if (hits.length !== 1) return fallback;
    matches[i] = tokenMatch(cue, hits[0]);
    const { startSec, endSec } = hits[0];
    // One ASR span often covers several subtitles. Anchor its outer edges
    // independently, keeping the screen cuts inside the span for review.
    const previousEnd = subtitles[i - 1]?.endSec ?? 0;
    const nextStart = subtitles[i + 1]?.startSec ?? Infinity;
    const matchStart = startSec >= previousEnd - 0.12 && Math.abs(startSec - cue.startSec) <= 0.75;
    const matchEnd = endSec <= nextStart + 0.12 && Math.abs(endSec - cue.endSec) <= 0.75;
    if (!matchStart && !matchEnd) return fallback;
    const start = matchStart ? Math.max(startSec, previousEnd) : cue.startSec;
    const end = matchEnd ? Math.min(endSec, nextStart) : cue.endSec;
    const duration = +(end - start).toFixed(2);
    if (duration < 0.1) return fallback;
    const result = timed(cue, start, end, matchStart && matchEnd ? 'asr' : 'asr_partial');
    if (!hits[0].isBgm && !hits[0].hasMultipleSpeakers) result.asrSpanStart = startSec;
    return result;
  });

  // Apply shared cuts together. If neighbours disagree, leave the OCR boundary
  // on that side and keep the review flag.
  const results = aligned.map((fallback, i) => {
    const match = matches[i];
    if (!match) return fallback;
    const cue = subtitles[i];
    const left = matches[i - 1]?.end ?? aligned[i - 1]?.endSec ?? 0;
    const right = matches[i + 1]?.start ?? aligned[i + 1]?.startSec ?? Infinity;
    const start = match.start >= left ? match.start : cue.startSec;
    const end = match.end <= right ? match.end : cue.endSec;
    if (end - start < 0.1) return fallback;
    const result = timed(cue, start, end, start === match.start && end === match.end ? 'asr' : 'asr_partial');
    if (!match.span.isBgm && !match.span.hasMultipleSpeakers) result.asrSpanStart = match.span.startSec;
    return result;
  });
  // A rejected neighbour can return to its original window. Roll back any
  // resulting collision to the original cut, never trim across another cue.
  for (let i = 1; i < results.length; i++) {
    const prev = results[i - 1], curr = results[i];
    if (prev.endSec <= curr.startSec || subtitles[i - 1].endSec > subtitles[i].startSec) continue;
    for (const j of [i - 1, i]) {
      results[j] = { ...subtitles[j], uncertainTiming: true, timingSource: 'ocr' };
    }
    if (i > 1 && results[i - 2].endSec > results[i - 1].startSec) i -= 2;
  }
  return results.map((cue, i) => {
    const slot = subtitles[i];
    if (!slot.mergedClipNumbers || cue.timingSource === 'ocr') return cue;
    const start = Math.max(slot.startSec, cue.startSec);
    const end = Math.min(slot.endSec, cue.endSec);
    return end - start >= 0.1 ? timed(cue, start, end, cue.timingSource)
      : { ...slot, timingSource: 'ocr', uncertainTiming: true };
  });
}

module.exports = { alignSubtitleSpeech };

// Compare the syllables in the visible window, never the transcript of a whole scene.
function similarLine(ocr, heard) {
  const clean = s => String(s || '').replace(/[^\u3400-\u9fff]/gu, '');
  const a = clean(ocr), b = clean(heard);
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 2) return false;
  const phonemes = s => pinyin(s, { toneType: 'none', type: 'array' });
  const x = phonemes(a), y = phonemes(b);
  let row = Array(y.length + 1).fill(0);
  for (const syllable of x) {
    const next = [0];
    for (let i = 0; i < y.length; i++) {
      next.push(syllable === y[i] ? row[i] + 1 : Math.max(row[i + 1], next[i]));
    }
    row = next;
  }
  return row[y.length] >= 0.8 * Math.max(x.length, y.length);
}

function placeOcrSpeech(cues = [], audio = []) {
  const speech = audio.filter(a => a && !a.isPureBgm && !a.isSinging && a.endSec > a.startSec);
  const subtitles = cues.filter(isBottomDialogueOcrCue);

  const overlaps = (a,b) => a.startSec < b.endSec && a.endSec > b.startSec;
  const reasons = {};
  const segments = subtitles.map((cue, i) => {
    const text = cue.originalChineseText || cue.chineseText || cue.textZh;
    const source = { ...cue, originalChineseText:text, chineseText:text, textZh:text,
      originalText:text, original:text, ocrSubtitleText:text, spokenAudioText:'',
      sourceCueId: cue.sourceCueId || 'ocr_' + i };
    const candidates = speech.filter(a => overlaps(a, cue));
    const hits = [];
    for (const span of candidates) {
      const match = tokenMatch({ ...cue, chineseText:text }, span);
      if (match) {
        hits.push(match);
        continue;
      }
      const tokens = (span.tokenTimes || []).filter(t => Array.isArray(t) &&
        /^[\u3400-\u9fff]$/u.test(t[0]) && Number.isFinite(t[1]));
      const inside = tokens.filter(t => t[1] >= cue.startSec && t[1] < cue.endSec);
      const heard = tokens.length ? inside.map(t => t[0]).join('') : span.spokenChineseText;
      if (!similarLine(text, heard)) continue;
      const first = inside[0], last = inside.at(-1);
      const next = last && tokens[tokens.indexOf(last) + 1];
      const start = first && first !== tokens[0] ? first[1] : span.startSec;
      const end = next ? Math.min(next[1], span.voicedEnds?.[last[1]] ?? last[1] + 0.45) : span.endSec;
      if (Math.abs(start - cue.startSec) <= 0.75 && Math.abs(end - cue.endSec) <= 0.75) {
        hits.push({ span, start, end });
      }
    }
    const hit = hits.length === 1 ? hits[0] : null;
    if (hit) {
      const start = Math.max(hit.start, cue.mergedClipNumbers ? cue.startSec : 0);
      const end = Math.min(hit.end, cue.mergedClipNumbers ? cue.endSec : Infinity);
      if (end - start >= 0.1 && start < cue.endSec && end > cue.startSec) {
        const result = timed(source, round(start), round(end), 'asr');
        result.asrSpeakerId = hit.span.speakerId || null;
        result.asrSpanStart = hit.span.startSec;
        result.timingReviewReason = null;
        return result;
      }
    }
    const reason = !candidates.length ? 'no_speech' : hits.length > 1 ? 'ambiguous_speech' :
      'text_or_timing_mismatch';
    return { ...timed(source, cue.startSec, cue.endSec, 'ocr'), timingReviewReason:reason, reviewNeeded:true };
  });
  // If a boundary is ambiguous, restore the screen intervals on both sides.
  for (let i = 1; i < segments.length; i++) {
    if (!overlaps(segments[i-1], segments[i])) continue;
    for (const j of [i-1,i]) {
      const seg = segments[j], cue = subtitles[j];
      if (seg.timingSource === 'asr') {
        segments[j] = { ...timed(seg, cue.startSec, cue.endSec, 'ocr'),
          timingReviewReason:'conflicting_boundary', reviewNeeded:true, asrSpeakerId:null, asrSpanStart:null };
        if (j === i-1 && i > 1) { i -= 2; break; }
      }
    }
  }
  for (const s of segments) if (s.timingReviewReason) reasons[s.timingReviewReason] = (reasons[s.timingReviewReason] || 0) + 1;
  const unmatchedSpeech = speech.filter(a => !subtitles.some(c => overlaps(a,c)))
    .map(({startSec,endSec,speakerId}) => ({startSec,endSec,speakerId,reason:'speech_without_ocr'}));
  const matched = segments.filter(s => s.timingSource === 'asr').length;
  if (unmatchedSpeech.length) reasons.speech_without_ocr = unmatchedSpeech.length;
  return { segments, report:{ total:segments.length, matched, reviewCount:segments.length-matched+unmatchedSpeech.length, reasons, unmatchedSpeech } };
}
module.exports.placeOcrSpeech = placeOcrSpeech;
