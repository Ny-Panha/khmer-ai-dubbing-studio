const test = require('node:test');
const assert = require('node:assert/strict');
const { findSuspectCuesForFocusedRecheck } = require('../services/pipeline/speakerIdentificationService');

function fixture(faceCount, overrides = {}, cueOverrides = {}) {
  const cue = { sourceCueId: 'cue_61', chineseText: '怎么跟谈恋爱的要求一样', startSec: 124, endSec: 126, ...cueOverrides };
  const preliminary = [{ idx: 0, cue, needsMm: true, visual: { faceCount } }];
  const mm = { speakerGender: 'MALE', speakerName: '林川', confidence: 0.94, voiceGenderConfidence: 0.94, characterIdentityConfidence: 0.94, ...overrides };
  return findSuspectCuesForFocusedRecheck(preliminary, new Map([[cue.sourceCueId, mm]]));
}
test('multi-face shot with uncertain speaker identity triggers focused recheck', () => {
  const res = fixture(2, { characterIdentityConfidence: 0.69 });
  assert.equal(res.suspectItems.length, 1);
  assert.equal(res.reasonsByCueId.get('cue_61'), 'multiple_visible_faces_uncertain_active_speaker');
});
test('multi-face shot with opposing acoustic gender triggers focused recheck', () => {
  const res = fixture(2, {}, { acousticGender: 'female' });
  assert.equal(res.suspectItems.length, 1);
});
test('strong, consistent speaker evidence avoids extra recheck', () => {
  assert.equal(fixture(2, {}, { acousticGender: 'male' }).suspectItems.length, 0);
  assert.equal(fixture(1, {}, { acousticGender: 'male' }).suspectItems.length, 0);
});
test('uncertain model output is never silently treated as high confidence', () => {
  assert.equal(fixture(2, { confidence: 0.45 }).suspectItems.length, 1);
});
