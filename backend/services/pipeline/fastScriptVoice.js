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
    const key = sourceText(old);
    if (!key) continue;
    if (!edits.has(key)) edits.set(key, []);
    edits.get(key).push(old);
  }
  const used = new Set();
  return cues.map(cue => {
    const candidates = (edits.get(sourceText(cue)) || []).filter(old =>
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

function applyFastVoiceEvidence(cue) {
  if (hasManualVoice(cue) || cue.keepOriginal || cue.skipTts || cue.ttsStatus === 'skipped_non_speech' ||
      ['series_glossary', 'multimodal_verified', 'csv_gender_import', 'srt_gender_tag'].includes(cue.voiceAssignmentSource)) return cue;
  const gender = cue.acousticGender;
  const reliable = ['male', 'female'].includes(gender) && cue.acousticConfidence >= 0.7 &&
    !cue.bgmSuspected && !cue.acousticAmbiguous && !cue.hasMultipleSpeakers;
  const conflict = ['male', 'female'].includes(cue.visualGender) && cue.visualGender !== gender;
  if (!reliable || conflict) {
    return { ...cue, medianHz: cue.pitchHz ?? null, speakerReviewNeeded: true,
      unverifiedSpeaker: true, reviewNeeded: true, speakerStatus: 'review_needed' };
  }
  const profile = VOICE_PROFILES[gender];
  return {
    ...cue, ...profile, voice: profile.voiceId, khmerVoiceId: profile.voiceId,
    gender, voiceGender: gender, speakerGender: gender.toUpperCase(), voiceActorTimbre: gender.toUpperCase(),
    medianHz: cue.pitchHz ?? null, genderConfidence: cue.acousticConfidence,
    voiceAssignmentSource: 'pitch_scan', genderSource: 'auto',
  };
}

module.exports = { restoreScriptCorrections, applyFastVoiceEvidence };
