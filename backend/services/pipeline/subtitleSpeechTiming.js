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
      if (overlap >= 0.5 * Math.min(a.endSec - a.startSec, cue.endSec - cue.startSec)) hits.push(a);
    }
    if (hits.length !== 1) return fallback;
    const { startSec, endSec } = hits[0];
    if (startSec < (subtitles[i - 1]?.endSec ?? 0) - 0.12 ||
        endSec > (subtitles[i + 1]?.startSec ?? Infinity) + 0.12 ||
        Math.abs(startSec - cue.startSec) > 0.75 || Math.abs(endSec - cue.endSec) > 0.75) return fallback;
    const start = Math.max(startSec, subtitles[i - 1]?.endSec ?? 0);
    const end = Math.min(endSec, subtitles[i + 1]?.startSec ?? Infinity);
    const duration = +(end - start).toFixed(2);
    if (duration < 0.1) return fallback;
    return {
      ...cue, timingSource: 'asr', uncertainTiming: false,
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
