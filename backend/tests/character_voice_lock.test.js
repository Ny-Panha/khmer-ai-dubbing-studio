const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileCharacterVoices } = require('../models/speakerRegistry');
const { findSuspectCuesForFocusedRecheck } = require('../services/pipeline/speakerIdentificationService');
const MALE = 'km-KH-PisethNeural', FEMALE = 'km-KH-SreymomNeural';
const cue = (id, g = 'male', confidence = .95, patch = {}) => ({
  id, sourceCueId: 'cue_' + id, startSec: id * 2, endSec: id * 2 + 1,
  speakerName: '林川', characterId: 'char_林川', speakerId: 'spk_林川',
  speakerVerified: true, speakerStatus: 'verified', voiceAssignmentSource: 'multimodal_verified',
  voiceGender: g, voiceGenderConfidence: confidence, characterIdentityConfidence: .95,
  voiceId: g === 'male' ? MALE : FEMALE, audioUrl: '/audio/' + id + '.mp3',
  ...patch,
});
test('strong same-character evidence corrects weak voice flip without touching good audio or timing', () => {
  const input = [cue(1), cue(2), cue(3), cue(4, 'female', .65)];
  const result = reconcileCharacterVoices(input);
  assert.equal(result.changedCount, 1);
  assert.equal(result.segments[3].voiceId, MALE);
  assert.equal(result.segments[3].audioOutdated, true);
  assert.equal(result.segments[3].ttsStatus, 'outdated');
  assert.equal(result.segments[0].audioOutdated, undefined);
  assert.equal(result.segments[0].audioUrl, input[0].audioUrl);
  assert.deepEqual(result.segments.map(s => [s.id,s.sourceCueId,s.startSec,s.endSec]), input.map(s => [s.id,s.sourceCueId,s.startSec,s.endSec]));
  assert.equal(input[3].voiceId, FEMALE);
});
test('strong contradictions are flagged, not guessed; distinct IDs and manual voices stay separate', () => {
  const input = [cue(1), cue(2), cue(3), cue(4, 'female', .95), cue(5, 'female', .65, { userOverridden: true, voiceOverride: FEMALE }), cue(6, 'female', .65, { characterId: 'char_other' })];
  const result = reconcileCharacterVoices(input);
  assert.equal(result.changedCount, 0);
  assert.equal(result.segments[3].characterVoiceConflict, true);
  assert.equal(result.segments[3].speakerReviewNeeded, true);
  assert.equal(result.segments[3].voiceId, FEMALE);
  assert.equal(result.segments[4].voiceId, FEMALE);
  assert.equal(result.segments[5].voiceId, FEMALE);
});
test('actual wrong voice is stale even when requested voice metadata is already correct', () => {
  const result = reconcileCharacterVoices([cue(1), cue(2), cue(3, 'male', .95, { actualVoiceId: FEMALE })]);
  assert.equal(result.changedCount, 1);
  assert.equal(result.segments[2].audioOutdated, true);
});
test('verified prior-episode voice is retained; unrelated series evidence cannot lock voice', () => {
  const prior = cue(1, 'male', .95, { seriesId: 'ss1', hasVerifiedName: true });
  const current = cue(2, 'female', .65, { seriesId: 'ss1' });
  assert.equal(reconcileCharacterVoices([current], { prior }).segments[0].voiceId, MALE);
  assert.equal(reconcileCharacterVoices([{ ...current, seriesId: 'ss2' }], { prior }).segments[0].voiceId, FEMALE);
});
test('generic placeholders never inherit a recurring character lock', () => {
  const result = reconcileCharacterVoices([cue(1), cue(2), cue(3, 'female', .6, { speakerName: 'តួអង្គ' })]);
  assert.equal(result.segments[2].voiceId, FEMALE);
});
test('focused recheck detects non-adjacent named-character voice conflict', () => {
  const preliminary = [1,2,3,4].map(i => ({ idx: i-1, needsMm: true, visual: {faceCount:1}, cue: {sourceCueId:'cue_'+i,chineseText:'你好',startSec:i*30,endSec:i*30+1} }));
  const mm = new Map(preliminary.map((item,i) => [item.cue.sourceCueId,{speakerName:'林川',hasVerifiedName:true,speakerGender:i===3?'FEMALE':'MALE',confidence:.95,voiceGenderConfidence:.95,characterIdentityConfidence:.95}]));
  const result = findSuspectCuesForFocusedRecheck(preliminary,mm);
  assert.deepEqual(result.suspectItems.map(i=>i.cue.sourceCueId), ['cue_4']);
  assert.equal(result.reasonsByCueId.get('cue_4'),'character_voice_conflict');
});


test('registry enrichment does not overwrite an identity-level voice decision', () => {
  const { syncSegmentsWithSpeakerRegistry } = require('../models/speakerRegistry');
  const input = reconcileCharacterVoices([cue(1), cue(2), cue(3, 'female', .65)]).segments;
  const result = syncSegmentsWithSpeakerRegistry(input, { spk_林川: FEMALE }, {});
  assert.equal(result.segments[2].voiceId, MALE);
  assert.equal(result.segments[2].audioOutdated, true);
});
test('unresolved identity conflict blocks TTS provider but explicit manual selection is allowed', () => {
  const { hasUnresolvedCharacterVoiceConflict } = require('../services/ttsService');
  const conflict = cue(4, 'female', .95, { characterVoiceConflict: true });
  assert.equal(hasUnresolvedCharacterVoiceConflict(conflict), true);
  assert.equal(hasUnresolvedCharacterVoiceConflict(conflict, { forceVoice: true }), false);
  assert.equal(hasUnresolvedCharacterVoiceConflict({ ...conflict, voiceOverride: FEMALE }), false);
  assert.equal(hasUnresolvedCharacterVoiceConflict(cue(1)), false);
});
