const { VOICE_PROFILES, isNonRecurringSpeakerRole } = require('../../models/speakerRegistry');

function hasManualVoice(cue) {
  return Boolean(cue.userOverridden || cue.manualCharacterOverridden || cue.voiceOverride ||
    cue.voiceAssignmentSource === 'manual' || cue.genderSource === 'manual');
}

const sourceText = cue => String(cue.originalChineseText || cue.chineseText || cue.textZh || '').trim();

// A regenerated cue can move when ASR replaces the old screen timestamp.
// Never transfer an edit by array position or by character name alone.
function restoreScriptCorrections(cues, previous) {
  const edits = new Map();
  for (const old of previous) {
    if (!hasManualVoice(old) && !old.manualTextOverridden && old.translationSource !== 'manual') continue;
    for (const key of new Set([sourceText(old), old.ocrOriginalText].filter(Boolean))) {
      if (!edits.has(key)) edits.set(key, []);
      edits.get(key).push(old);
    }
  }
  const used = new Set();
  return cues.map(cue => {
    const keys = new Set([sourceText(cue), cue.ocrOriginalText].filter(Boolean));
    const candidates = [...new Set([...keys].flatMap(key => edits.get(key) || []))].filter(old =>
      !used.has(old) && Math.abs((old.ocrStartSec ?? old.startSec) - (cue.ocrStartSec ?? cue.startSec)) <= 0.75);
    const exact = candidates.filter(old => cue.sourceCueId && old.sourceCueId === cue.sourceCueId);
    const [old, ambiguous] = exact.length ? exact : candidates;
    if (!old || ambiguous) return cue;
    used.add(old);
    const next = { ...cue };
    if (hasManualVoice(old)) {
      for (const key of ['speaker', 'speakerName', 'speakerId', 'characterId', 'voiceOverride',
        'manualCharacterOverridden', 'genderSource', 'voiceActorTimbre', 'characterGender']) {
        if (old[key] != null) next[key] = old[key];
      }
      const id = old.voiceOverride || old.voiceId || old.khmerVoiceId || old.voice;
      const gender = id === VOICE_PROFILES.female.voiceId ? 'female' :
        id === VOICE_PROFILES.male.voiceId ? 'male' : old.voiceGender || old.gender;
      const voice = id || VOICE_PROFILES[gender]?.voiceId;
      Object.assign(next, VOICE_PROFILES[gender], {
        voiceId: voice, khmerVoiceId: voice, voice, voiceGender: gender, gender,
        speakerGender: gender?.toUpperCase(), voiceAssignmentSource: 'manual', userOverridden: true,
      });
    }
    if (old.manualTextOverridden || old.translationSource === 'manual') {
      const text = old.khmerTranslatedText || old.khmerText || old.khmer;
      if (text) Object.assign(next, { khmerTranslatedText: text, khmerText: text, khmer: text,
        textKh: text, manualTextOverridden: true, translationSource: 'manual' });
    }
    return next;
  });
}

// Work within one chunk. Loud speech can raise the pitch of a lower voice
// into the overlap range. Let dialogue context decide instead of forcing it.
function isVoiceLocked(cue) {
  return hasManualVoice(cue) || cue.speakerVerified || cue.keepOriginal || cue.skipTts ||
    cue.ttsStatus === 'skipped_non_speech' ||
    ['series_glossary', 'multimodal_verified', 'csv_gender_import', 'srt_gender_tag'].includes(cue.voiceAssignmentSource);
}

function contextualizePitch(cues) {
  const levels = cues.map(c => c.levelDb).filter(Number.isFinite).sort((a, b) => a - b);
  const typical = levels[Math.floor(levels.length / 2)];
  const pitches = cues.filter(c => c.pitchHz > 0 && c.voicedRatio >= 0.45)
    .map(c => c.pitchHz).sort((a, b) => a - b);
  const medianPitch = pitches[Math.floor(pitches.length / 2)];
  let anchor = null;
  // Check both sides of a shout. The quieter line can precede or follow it.
  // Never propagate a tentative assignment through a chain of weak cues.
  const eligible = c => c && !isVoiceLocked(c) && !c.hasMultipleSpeakers &&
    !['male', 'female'].includes(c.visualGender) && c.asrSpanStart != null;
  const pairs = new Set();
  for (let i = 1; i < cues.length && pitches.length >= 12; i++) {
    const a = cues[i - 1], b = cues[i];
    if (!eligible(a) || !eligible(b) || a.asrSpanStart !== b.asrSpanStart ||
        b.startSec < a.endSec || b.startSec - a.endSec > 0.5) continue;
    const [steady, shout] = a.acousticGender === 'unknown' ? [b, a] : [a, b];
    if (steady.acousticGender !== 'female' || steady.bgmSuspected || steady.acousticAmbiguous ||
        !(steady.pitchHz >= 180 && steady.pitchHz <= medianPitch * 0.82 &&
          steady.pitchP75 <= medianPitch * 0.9 && steady.voicedRatio >= 0.55 &&
          steady.endSec - steady.startSec >= 0.6 && steady.levelDb >= typical) ||
        !(shout.acousticGender === 'unknown' && shout.levelDb >= typical + 2 &&
          shout.voicedRatio >= 0.65 && shout.pitchIqr >= 72 && shout.pitchHz <= 225 &&
          Math.abs(shout.pitchHz - steady.pitchHz) <= 35 &&
          Math.abs(shout.pitchP25 - steady.pitchP25) <= 30)) continue;
    pairs.add(steady);
    pairs.add(shout);
  }
  let lower = null;
  for (const [index, cue] of cues.entries()) {
    if (isVoiceLocked(cue) || cue.hasMultipleSpeakers || ['male', 'female'].includes(cue.visualGender)) {
      anchor = lower = null;
      continue;
    }
    // A short deictic answer can be a joint shout. Mixed pitch alone
    // cannot identify either speaker, so keep a provisional voice.
    const previous = cues[index - 1];
    if (previous && cue.startSec >= previous.endSec && cue.startSec - previous.endSec <= 0.45 &&
        cue.endSec - cue.startSec <= 1 && cue.acousticAmbiguous && cue.voicedRatio < 0.5 &&
        cue.pitchP25 <= 155 && cue.pitchP75 >= 185 &&
        /(?:你俩|你倆|你们两|你們兩|你两|你們倆).*[谁誰]/u.test(sourceText(previous)) &&
        /^[他她你我][啊呀!！。]*$/u.test(sourceText(cue))) {
      cue.pitchContext = 'possible_joint_reply';
      anchor = lower = null;
      continue;
    }
    const loud = levels.length >= 6 && cue.levelDb >= typical + 2;
    if (pairs.has(cue) || (loud && cue.pitchHz >= 180 && cue.pitchHz <= 230 && cue.acousticGender === 'female')) {
      cue.acousticGender = 'unknown';
      cue.acousticAmbiguous = true;
      cue.acousticConfidence = Math.min(0.5, cue.acousticConfidence || 0);
      // Avoid a blanket male rule for loud voices. Require sustained speech
      // with even the upper quartile below the typical pitch in this chunk.
      const lowerRegister = pitches.length >= 12 && cue.voicedRatio >= 0.55 &&
        cue.pitchHz <= medianPitch * 0.82 && cue.pitchP75 <= medianPitch * 0.9 &&
        !cue.bgmSuspected && cue.endSec - cue.startSec >= 0.6;
      cue.pitchContext = pairs.has(cue) || lowerRegister ? 'raised_lower' : 'raised_voice';
      if (cue.voiceGender === 'female') cue.voiceGender = 'unknown';
      if (cue.audioGender === 'female') cue.audioGender = 'unknown';
    }
    if (lower && loud && cue.acousticGender === 'unknown' && cue.pitchIqr >= 72 &&
        cue.voicedRatio >= 0.65 && Math.abs(cue.pitchHz - lower.pitchHz) <= 15 &&
        cue.asrSpanStart != null && cue.asrSpanStart === lower.asrSpanStart &&
        cue.startSec >= lower.endSec && cue.startSec - lower.endSec <= 0.2) {
      cue.pitchContext = 'raised_lower';
    }
    lower = cue.pitchContext === 'raised_lower' && !cue.bgmSuspected ? cue : null;
    // A wide pitch range alone triggers the music heuristic. Use a nearby
    // clear anchor only for a provisional choice, never as verification.
    if (cue.timingSource !== 'asr' || cue.asrSpanStart == null || !(cue.pitchHz >= 240) ||
        !(cue.pitchP25 >= 185 && cue.voicedRatio >= 0.45)) {
      anchor = null;
      continue;
    }
    const next = cues[index + 1];
    const nextSupportsHigh = eligible(next) && next.asrSpanStart === cue.asrSpanStart &&
      next.timingSource === 'asr' && next.startSec >= cue.endSec && next.startSec - cue.endSec <= 0.2 &&
      next.acousticGender === 'female' && next.acousticConfidence >= 0.7 && !next.bgmSuspected &&
      next.voicedRatio >= 0.55 && next.pitchP25 >= 200 && Math.abs(next.pitchHz - cue.pitchHz) <= 25;
    if (cue.acousticGender === 'female' && cue.acousticConfidence >= 0.7 && !cue.bgmSuspected) {
      anchor = cue;
    } else if (nextSupportsHigh && cue.acousticGender === 'unknown' && cue.pitchIqr >= 72) {
      cue.pitchContext = 'high_continuation';
      anchor = null;
    } else if (anchor && cue.acousticGender === 'unknown' && cue.pitchIqr >= 72 &&
        anchor.asrSpanStart === cue.asrSpanStart && cue.endSec - anchor.startSec <= 4 &&
        cue.startSec >= anchor.endSec && cue.startSec - anchor.endSec <= 0.3) {
      cue.pitchContext = 'high_continuation';
      anchor = { ...cue, startSec: anchor.startSec };
    } else {
      anchor = null;
    }
  }
}

function pitchVoice(gender) {
  const profile = VOICE_PROFILES[gender];
  return { ...profile, voice: profile.voiceId, khmerVoiceId: profile.voiceId,
    gender, voiceGender: gender, speakerGender: gender.toUpperCase(), voiceActorTimbre: gender.toUpperCase(),
    voiceAssignmentSource: 'pitch_scan', genderSource: 'auto' };
}

function alignRoleSpeakerId(cue, gender) {
  const id = cue?.speakerId;
  if (typeof id !== 'string' || !/^spk_(?:male|female)_/i.test(id)) return {};
  if (!isNonRecurringSpeakerRole(cue.speaker || cue.speakerName || '', id)) return {};
  const nextId = id.replace(/^spk_(?:male|female)_/i, `spk_${gender}_`);
  return nextId !== id ? { speakerId: nextId } : {};
}

function applyFastVoiceEvidence(cue) {
  if (isVoiceLocked(cue)) return cue;
  const gender = cue.acousticGender;
  const reliable = cue.pitchContext !== 'possible_joint_reply' && ['male', 'female'].includes(gender) && cue.acousticConfidence >= 0.7 &&
    !cue.bgmSuspected && !cue.acousticAmbiguous && !cue.hasMultipleSpeakers;
  const conflict = ['male', 'female'].includes(cue.visualGender) && cue.visualGender !== gender;
  if (!reliable || conflict) {
    const suggestion = cue.pitchContext === 'high_continuation' ? 'female' :
      cue.pitchContext === 'raised_lower' ? 'male' : null;
    const tentative = suggestion && !cue.hasMultipleSpeakers && !['male', 'female'].includes(cue.visualGender)
      ? { ...pitchVoice(suggestion), ...alignRoleSpeakerId(cue, suggestion) } : {};
    return { ...cue, ...tentative, medianHz: cue.pitchHz ?? null, speakerReviewNeeded: true,
      unverifiedSpeaker: true, reviewNeeded: true, speakerStatus: 'review_needed' };
  }
  return { ...cue, ...pitchVoice(gender), ...alignRoleSpeakerId(cue, gender), medianHz: cue.pitchHz ?? null, genderConfidence: cue.acousticConfidence };
}

module.exports = { restoreScriptCorrections, applyFastVoiceEvidence, contextualizePitch };
