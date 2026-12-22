const { VOICE_PROFILES } = require('../../models/speakerRegistry');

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
  let lower = null;
  for (const cue of cues) {
    if (isVoiceLocked(cue) || cue.hasMultipleSpeakers || ['male', 'female'].includes(cue.visualGender)) {
      anchor = lower = null;
      continue;
    }
    const loud = levels.length >= 6 && cue.levelDb >= typical + 2;
    if (loud && cue.pitchHz >= 180 && cue.pitchHz <= 230 && cue.acousticGender === 'female') {
      cue.acousticGender = 'unknown';
      cue.acousticAmbiguous = true;
      cue.acousticConfidence = Math.min(0.5, cue.acousticConfidence || 0);
      // Avoid a blanket male rule for loud voices. Require sustained speech
      // with even the upper quartile below the typical pitch in this chunk.
      const lowerRegister = pitches.length >= 12 && cue.voicedRatio >= 0.55 &&
        cue.pitchHz <= medianPitch * 0.82 && cue.pitchP75 <= medianPitch * 0.9 &&
        !cue.bgmSuspected && cue.endSec - cue.startSec >= 0.6;
      cue.pitchContext = lowerRegister ? 'raised_lower' : 'raised_voice';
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
    if (cue.acousticGender === 'female' && cue.acousticConfidence >= 0.7 && !cue.bgmSuspected) {
      anchor = cue;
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

function applyFastVoiceEvidence(cue) {
  if (isVoiceLocked(cue)) return cue;
  const gender = cue.acousticGender;
  const reliable = ['male', 'female'].includes(gender) && cue.acousticConfidence >= 0.7 &&
    !cue.bgmSuspected && !cue.acousticAmbiguous && !cue.hasMultipleSpeakers;
  const conflict = ['male', 'female'].includes(cue.visualGender) && cue.visualGender !== gender;
  if (!reliable || conflict) {
    const suggestion = cue.pitchContext === 'high_continuation' ? 'female' :
      cue.pitchContext === 'raised_lower' ? 'male' : null;
    const tentative = suggestion && !cue.hasMultipleSpeakers && !['male', 'female'].includes(cue.visualGender)
      ? pitchVoice(suggestion) : {};
    return { ...cue, ...tentative, medianHz: cue.pitchHz ?? null, speakerReviewNeeded: true,
      unverifiedSpeaker: true, reviewNeeded: true, speakerStatus: 'review_needed' };
  }
  return { ...cue, ...pitchVoice(gender), medianHz: cue.pitchHz ?? null, genderConfidence: cue.acousticConfidence };
}

module.exports = { restoreScriptCorrections, applyFastVoiceEvidence, contextualizePitch };
