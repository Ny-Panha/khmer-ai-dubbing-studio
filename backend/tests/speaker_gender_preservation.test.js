const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { isNonRecurringSpeakerRole: beIsNonRecurring } = require('../models/speakerRegistry');
const { applyFastVoiceEvidence } = require('../services/pipeline/fastScriptVoice');

const SPEAKER_UTILS_URL = pathToFileURL(
  path.resolve(__dirname, '../../frontend/src/utils/speakerUtils.js')
).href;

async function loadSpeakerUtils() {
  return import(SPEAKER_UTILS_URL);
}

test('1. Frontend and backend treat តួអង្គស្រី and តួអង្គប្រុស as generic non-recurring roles', async () => {
  const { isNonRecurringSpeakerRole: feIsNonRecurring } = await loadSpeakerUtils();
  const genericRoles = [
    ['តួអង្គស្រី', 'spk_female_តួអង្គស្រី'],
    ['តួអង្គប្រុស', 'spk_male_តួអង្គប្រុស'],
    ['តួអង្គស្រី 2', 'spk_female_តួអង្គស្រី_2'],
    ['តួអង្គប្រុស', 'spk_female_តួអង្គប្រុស'],
    ['តួឯកស្រី', 'spk_female_តួឯកស្រី'],
    ['តួឯកប្រុស', 'spk_female_តួឯកប្រុស'],
  ];
  for (const [name, id] of genericRoles) {
    assert.equal(feIsNonRecurring(name, id), true, `FE must mark ${name} (${id}) non-recurring`);
    assert.equal(beIsNonRecurring(name, id), true, `BE must mark ${name} (${id}) non-recurring`);
  }
  // Named recurring characters remain allowed
  assert.equal(feIsNonRecurring('Ding Yao Yao', 'spk_female_ding_yao_yao'), false);
  assert.equal(beIsNonRecurring('Ding Yao Yao', 'spk_female_ding_yao_yao'), false);
});

test('2. EP6 #26/#27/#32/#33/#35 roundtrip keeps pitch_scan gender and voice despite role names and stale series_glossary', async () => {
  const { buildSpeakerRegistry, applySpeakerVoiceToSegments } = await loadSpeakerUtils();

  const ep6Segments = [
    {
      id: 1,
      speaker: 'តួអង្គស្រី',
      speakerId: 'spk_female_តួអង្គស្រី',
      voiceGender: 'female',
      gender: 'female',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      khmerVoiceId: 'km-KH-SreymomNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'verified',
      audioOutdated: true,
    },
    {
      id: 26,
      speaker: 'តួឯកស្រី',
      speakerId: 'spk_female_តួឯកស្រី',
      voiceGender: 'male',
      gender: 'male',
      speakerGender: 'MALE',
      voiceId: 'km-KH-PisethNeural',
      khmerVoiceId: 'km-KH-PisethNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'review_needed',
      speakerReviewNeeded: true,
      unverifiedSpeaker: true,
      audioOutdated: true,
    },
    {
      id: 27,
      speaker: 'តួឯកស្រី',
      speakerId: 'spk_female_តួឯកស្រី',
      voiceGender: 'male',
      gender: 'male',
      speakerGender: 'MALE',
      voiceId: 'km-KH-PisethNeural',
      khmerVoiceId: 'km-KH-PisethNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'review_needed',
      speakerReviewNeeded: true,
      unverifiedSpeaker: true,
      audioOutdated: true,
    },
    {
      id: 32,
      speaker: 'តួអង្គស្រី',
      speakerId: 'spk_female_តួអង្គស្រី',
      voiceGender: 'male',
      gender: 'male',
      speakerGender: 'MALE',
      voiceId: 'km-KH-PisethNeural',
      khmerVoiceId: 'km-KH-PisethNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'review_needed',
      speakerReviewNeeded: true,
      unverifiedSpeaker: true,
      audioOutdated: true,
    },
    {
      id: 33,
      speaker: 'តួអង្គស្រី',
      speakerId: 'spk_female_តួអង្គស្រី',
      voiceGender: 'male',
      gender: 'male',
      speakerGender: 'MALE',
      voiceId: 'km-KH-PisethNeural',
      khmerVoiceId: 'km-KH-PisethNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'review_needed',
      speakerReviewNeeded: true,
      unverifiedSpeaker: true,
      audioOutdated: true,
    },
    {
      id: 35,
      speaker: 'តួឯកប្រុស',
      speakerId: 'spk_female_តួឯកប្រុស',
      voiceGender: 'female',
      gender: 'female',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      khmerVoiceId: 'km-KH-SreymomNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'review_needed',
      speakerReviewNeeded: true,
      unverifiedSpeaker: true,
      audioOutdated: true,
    },
  ];

  // Stale episode/series registry mimicking live SS2 EP6
  const staleSeriesRegistry = {
    spk_female_តួអង្គស្រី: {
      id: 'spk_female_តួអង្គស្រី',
      speakerId: 'spk_female_តួអង្គស្រី',
      name: 'តួអង្គស្រី',
      gender: 'FEMALE',
      voiceGender: 'female',
      voiceId: 'km-KH-SreymomNeural',
      khmerVoiceId: 'km-KH-SreymomNeural',
      voiceAssignmentSource: 'series_glossary',
    },
  };

  // Pass 1: useSeriesManager load path (applySpeakerVoiceToSegments with stale glossary)
  const loaded = applySpeakerVoiceToSegments(ep6Segments, staleSeriesRegistry, {
    preserveGeneratedAudio: true,
    healPoisonedVoiceMismatch: true,
  });
  const byId = Object.fromEntries(loaded.map((s) => [s.id, s]));

  assert.equal(byId[1].voiceGender, 'female');
  assert.equal(byId[1].voiceId, 'km-KH-SreymomNeural');
  assert.equal(byId[1].voiceAssignmentSource, 'pitch_scan', 'generic តួអង្គស្រី must not be rewritten to series_glossary');

  for (const maleId of [26, 27, 32, 33]) {
    assert.equal(byId[maleId].voiceGender, 'male', `#${maleId} must stay male`);
    assert.equal(byId[maleId].speakerGender, 'MALE', `#${maleId} speakerGender must stay MALE`);
    assert.equal(byId[maleId].voiceId, 'km-KH-PisethNeural', `#${maleId} must keep Piseth`);
    assert.equal(byId[maleId].voiceAssignmentSource, 'pitch_scan', `#${maleId} must stay pitch_scan`);
  }

  assert.equal(byId[35].voiceGender, 'female', '#35 must stay female');
  assert.equal(byId[35].speakerGender, 'FEMALE', '#35 speakerGender must stay FEMALE');
  assert.equal(byId[35].voiceId, 'km-KH-SreymomNeural', '#35 must keep Sreymom');
  assert.equal(byId[35].voiceAssignmentSource, 'pitch_scan', '#35 must stay pitch_scan');

  // Pass 2: useScriptWorkflow save path (buildSpeakerRegistry -> applySpeakerVoiceToSegments)
  const builtReg = buildSpeakerRegistry(ep6Segments, staleSeriesRegistry);
  assert.equal(builtReg.spk_female_តួឯកស្រី.gender, 'MALE', 'buildSpeakerRegistry must honor pitch_scan over role name');
  assert.equal(builtReg.spk_female_តួឯកស្រី.voiceId, 'km-KH-PisethNeural');
  assert.equal(builtReg.spk_female_តួឯកប្រុស.gender, 'FEMALE', 'buildSpeakerRegistry must honor pitch_scan over role name');
  assert.equal(builtReg.spk_female_តួឯកប្រុស.voiceId, 'km-KH-SreymomNeural');

  const roundtripped = applySpeakerVoiceToSegments(ep6Segments, builtReg);
  const rtById = Object.fromEntries(roundtripped.map((s) => [s.id, s]));
  for (const maleId of [26, 27, 32, 33]) {
    assert.equal(rtById[maleId].voiceId, 'km-KH-PisethNeural');
    assert.equal(rtById[maleId].voiceAssignmentSource, 'pitch_scan');
  }
  assert.equal(rtById[35].voiceId, 'km-KH-SreymomNeural');
  assert.equal(rtById[35].voiceAssignmentSource, 'pitch_scan');
});

test('3. applySpeakerVoiceToSegments preserves pitch_scan when only voiceGender is present (no speakerGender)', async () => {
  const { buildSpeakerRegistry, applySpeakerVoiceToSegments } = await loadSpeakerUtils();
  const seg = {
    id: 99,
    speaker: 'តួឯកស្រី',
    speakerId: 'spk_female_តួឯកស្រី',
    voiceGender: 'male',
    gender: 'male',
    voiceId: 'km-KH-PisethNeural',
    voiceAssignmentSource: 'pitch_scan',
    speakerStatus: 'review_needed',
  };
  const reg = buildSpeakerRegistry([seg]);
  assert.equal(reg.spk_female_តួឯកស្រី.gender, 'MALE');
  const [out] = applySpeakerVoiceToSegments([seg], reg);
  assert.equal(out.voiceGender, 'male');
  assert.equal(out.voiceId, 'km-KH-PisethNeural');
});

test('4. applyFastVoiceEvidence realigns generic role speakerId gender prefix without touching named characters', () => {
  const raisedMaleLead = applyFastVoiceEvidence({
    id: 26,
    speaker: 'តួឯកស្រី',
    speakerId: 'spk_female_តួឯកស្រី',
    acousticGender: 'unknown',
    acousticConfidence: 0.5,
    pitchContext: 'raised_lower',
    pitchHz: 183,
  });
  assert.equal(raisedMaleLead.voiceGender, 'male');
  assert.equal(raisedMaleLead.speakerId, 'spk_male_តួឯកស្រី');
  assert.equal(raisedMaleLead.speakerStatus, 'review_needed');

  const raisedGeneric = applyFastVoiceEvidence({
    id: 32,
    speaker: 'តួអង្គស្រី',
    speakerId: 'spk_female_តួអង្គស្រី',
    acousticGender: 'unknown',
    acousticConfidence: 0.5,
    pitchContext: 'raised_lower',
    pitchHz: 205,
  });
  assert.equal(raisedGeneric.voiceGender, 'male');
  assert.equal(raisedGeneric.speakerId, 'spk_male_តួអង្គស្រី');

  const reliableNamed = applyFastVoiceEvidence({
    id: 30,
    speaker: 'Ding Yao Yao',
    speakerId: 'spk_female_ding_yao_yao',
    acousticGender: 'male',
    acousticConfidence: 0.9,
    pitchHz: 120,
  });
  assert.equal(reliableNamed.voiceGender, 'male');
  assert.equal(reliableNamed.speakerId, 'spk_female_ding_yao_yao', 'must not rename recurring named character speakerId');
});

test('5. Parenthetical generic role suffixes and named pitch_scan survive UI reload with stale series_glossary', async () => {
  const { isNonRecurringSpeakerRole: feIsNonRecurring, applySpeakerVoiceToSegments } = await loadSpeakerUtils();
  for (const [name, id] of [
    ['តួអង្គ (male)', 'spk_male_តួអង្គ_male'],
    ['តួអង្គ (female)', 'spk_female_តួអង្គ_female'],
    ['តួអង្គ (ប្រុស)', 'spk_male_តួអង្គ_ប្រុស'],
    ['តួអង្គ (ស្រី)', 'spk_female_តួអង្គ_ស្រី'],
    ['តួអង្គ (male)', 'spk_female_តួអង្គ_male'],
    ['តួប្រុស 1 (male)', 'spk_male_តួប្រុស_1'],
  ]) {
    assert.equal(feIsNonRecurring(name, id), true, `FE must mark ${name} (${id}) non-recurring`);
    assert.equal(beIsNonRecurring(name, id), true, `BE must mark ${name} (${id}) non-recurring`);
  }

  const run2Segments = [
    {
      id: 32,
      speaker: 'Yan Er',
      speakerId: 'spk_female_yan_er',
      voiceGender: 'male',
      gender: 'male',
      speakerGender: 'MALE',
      voiceId: 'km-KH-PisethNeural',
      khmerVoiceId: 'km-KH-PisethNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'review_needed',
      audioOutdated: true,
    },
    {
      id: 34,
      speaker: 'តួអង្គ (male)',
      speakerId: 'spk_male_តួអង្គ_male',
      voiceGender: 'female',
      gender: 'female',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      khmerVoiceId: 'km-KH-SreymomNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'review_needed',
      audioOutdated: true,
    },
    {
      id: 35,
      speaker: 'តួអង្គ (male)',
      speakerId: 'spk_male_តួអង្គ_male',
      voiceGender: 'female',
      gender: 'female',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      khmerVoiceId: 'km-KH-SreymomNeural',
      voiceAssignmentSource: 'pitch_scan',
      speakerStatus: 'verified',
      audioOutdated: true,
    },
  ];
  const staleSeriesRegistry = {
    spk_female_yan_er: {
      id: 'spk_female_yan_er',
      speakerId: 'spk_female_yan_er',
      name: 'Yan Er',
      gender: 'FEMALE',
      voiceGender: 'female',
      voiceId: 'km-KH-SreymomNeural',
      khmerVoiceId: 'km-KH-SreymomNeural',
      voiceAssignmentSource: 'series_glossary',
    },
    spk_male_តួអង្គ_male: {
      id: 'spk_male_តួអង្គ_male',
      speakerId: 'spk_male_តួអង្គ_male',
      name: 'តួអង្គ (male)',
      gender: 'MALE',
      voiceGender: 'male',
      voiceId: 'km-KH-PisethNeural',
      khmerVoiceId: 'km-KH-PisethNeural',
      voiceAssignmentSource: 'series_glossary',
    },
  };
  const reloaded = applySpeakerVoiceToSegments(run2Segments, staleSeriesRegistry, {
    preserveGeneratedAudio: true,
    healPoisonedVoiceMismatch: true,
  });
  const byId = Object.fromEntries(reloaded.map((s) => [s.id, s]));

  // Named character Yan Er with pitch_scan male must NOT flip voiceId to Sreymom via non-manual series_glossary
  assert.equal(byId[32].voiceGender, 'male');
  assert.equal(byId[32].voiceId, 'km-KH-PisethNeural');
  assert.equal(byId[32].voiceAssignmentSource, 'pitch_scan');

  // Generic តួអង្គ (male) with pitch_scan female must NOT flip voiceId to Piseth via series_glossary
  for (const id of [34, 35]) {
    assert.equal(byId[id].voiceGender, 'female');
    assert.equal(byId[id].voiceId, 'km-KH-SreymomNeural');
    assert.equal(byId[id].voiceAssignmentSource, 'pitch_scan');
  }
  // Named character WITHOUT pitch_scan still inherits non-manual series_glossary
  const [plainNamed] = applySpeakerVoiceToSegments([{
    id: 40, speaker: 'Yan Er', speakerId: 'spk_female_yan_er', voiceAssignmentSource: 'automatic',
  }], staleSeriesRegistry);
  assert.equal(plainNamed.voiceId, 'km-KH-SreymomNeural');
  assert.equal(plainNamed.voiceAssignmentSource, 'series_glossary');
});
