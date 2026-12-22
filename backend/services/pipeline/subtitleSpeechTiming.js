const { formatSecondsToTimecode } = require('./pipelineTypes');
const { isBottomDialogueOcrCue, stripDecorativeSubtitleNoise } = require('./stages/stage3VisionBatchRunner');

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
  return subtitles.map((cue, i) => {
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
    return {
      ...cue, timingSource: matchStart && matchEnd ? 'asr' : 'asr_partial',
      uncertainTiming: !matchStart || !matchEnd,
      ocrStartSec: cue.startSec, ocrEndSec: cue.endSec,
      startSec: start, endSec: end, sourceStartSec: start, sourceEndSec: end,
      speechStartSec: start, speechEndSec: end, duration, speechDuration: duration,
      availableSlotDuration: duration, slotDuration: duration,
      start: formatSecondsToTimecode(start), startTime: formatSecondsToTimecode(start),
      end: formatSecondsToTimecode(end), endTime: formatSecondsToTimecode(end),
    };
  });
}

module.exports = { alignSubtitleSpeech };
