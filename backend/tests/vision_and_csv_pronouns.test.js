const test = require('node:test');
const assert = require('node:assert/strict');

const {
  VALID_SCENE_RELATION_HINTS,
  normalizeListenerVisualHint,
  normalizeSceneRelationHint,
  parseVisionResponseFrames,
  deduplicateFastOcrCues,
} = require('../services/pipeline/stages/stage3VisionBatchRunner');

const {
  VALID_RELATIONSHIP_TYPES,
  normalizeCsvRelationshipType,
  parseCsvPronounPair,
  parseGenderCsvContent,
  applyGenderCsvSliceToSegments,
} = require('../utils/csvSubtitleParser');

const { buildSeriesSummary } = require('../services/episode/episodeSummary');

// ============================================================================
// 1. Stage 3 Vision: listenerVisualHint & sceneRelationHint parsing
// ============================================================================

test('Stage 3 Vision: normalizes listenerVisualHint and sceneRelationHint cleanly', () => {
  assert.equal(normalizeListenerVisualHint('  elderly man (grandpa)  '), 'elderly man (grandpa)');
  assert.equal(normalizeListenerVisualHint(''), null);
  assert.equal(normalizeListenerVisualHint('unknown'), null);
  assert.equal(normalizeListenerVisualHint('none'), null);
  assert.equal(normalizeListenerVisualHint(null), null);

  for (const canonical of ['couple', 'family_elder', 'workplace', 'hostile', 'casual', 'alone']) {
    assert.equal(VALID_SCENE_RELATION_HINTS.has(canonical), true);
    assert.equal(normalizeSceneRelationHint(canonical), canonical);
  }
  assert.equal(normalizeSceneRelationHint('intimate/couple'), 'couple');
  assert.equal(normalizeSceneRelationHint('family/elder'), 'family_elder');
  assert.equal(normalizeSceneRelationHint('argument/hostile'), 'hostile');
  assert.equal(normalizeSceneRelationHint('office'), 'workplace');
  assert.equal(normalizeSceneRelationHint('inner_thought'), 'alone');
  assert.equal(normalizeSceneRelationHint('unrecognized_tone'), null);
  assert.equal(normalizeSceneRelationHint(undefined), null);
});

test('Stage 3 Vision: parseVisionResponseFrames captures listenerVisualHint & sceneRelationHint and stays backward-compatible when omitted', () => {
  const batchFrames = [
    { timestampSec: 1.5 },
    { timestampSec: 4.0 },
    { timestampSec: 7.5 },
  ];

  const resp = {
    text: JSON.stringify({
      frames: [
        {
          timestampSec: 1.5,
          hasText: true,
          textZh: '我知道了',
          chineseText: '我知道了',
          position: 'bottom_subtitle',
          textCategory: 'dialogue',
          orientation: 'horizontal',
          textRegion: 'center_bottom',
          isSharp: true,
          visualGender: 'female',
          speakerGender: 'female',
          speakerVisualHint: 'young woman in white dress',
          listenerVisualHint: 'elderly man (grandpa)',
          sceneRelationHint: 'family_elder',
          deliveryType: 'dialogue',
          genderConfidence: 0.9,
        },
        {
          // Legacy Gemini response omitting listenerVisualHint & sceneRelationHint
          timestampSec: 4.0,
          hasText: true,
          textZh: '你别走',
          chineseText: '你别走',
          position: 'bottom_subtitle',
          isSharp: true,
          visualGender: 'male',
          speakerGender: 'male',
          speakerVisualHint: 'young man in suit',
          deliveryType: 'dialogue',
          genderConfidence: 0.85,
        },
        {
          // Alias value + inner thought
          timestampSec: 7.5,
          hasText: true,
          textZh: '我该怎么办',
          chineseText: '我该怎么办',
          position: 'bottom_subtitle',
          isSharp: true,
          visualGender: 'female',
          speakerGender: 'female',
          listenerVisualHint: 'alone/inner thought',
          sceneRelationHint: 'inner_thought',
          deliveryType: 'inner_thought',
        },
      ],
    }),
  };

  const observations = parseVisionResponseFrames(resp, batchFrames);
  assert.equal(observations.length, 3);

  assert.equal(observations[0].isVerified, true);
  assert.equal(observations[0].textZh, '我知道了');
  assert.equal(observations[0].listenerVisualHint, 'elderly man (grandpa)');
  assert.equal(observations[0].sceneRelationHint, 'family_elder');

  // Backward compatibility when omitted
  assert.equal(observations[1].isVerified, true);
  assert.equal(observations[1].textZh, '你别走');
  assert.equal(observations[1].listenerVisualHint, null);
  assert.equal(observations[1].sceneRelationHint, null);

  // Alias normalized to canonical enum
  assert.equal(observations[2].listenerVisualHint, 'alone/inner thought');
  assert.equal(observations[2].sceneRelationHint, 'alone');
  assert.equal(observations[2].deliveryType, 'inner_thought');
});

test('Stage 3 Vision: deduplicateFastOcrCues preserves listenerVisualHint, sceneRelationHint, and pronoun fields across merge', () => {
  const deduped = deduplicateFastOcrCues([
    {
      startSec: 1.0,
      endSec: 2.0,
      originalChineseText: '我知道了',
      visualGender: 'female',
      speakerVisualHint: 'female lead',
      listenerVisualHint: null,
      sceneRelationHint: null,
      deliveryType: 'dialogue',
    },
    {
      startSec: 2.1,
      endSec: 3.0,
      originalChineseText: '我知道了',
      visualGender: 'female',
      speakerVisualHint: '',
      listenerVisualHint: 'elderly man (grandpa)',
      sceneRelationHint: 'family_elder',
      addressee: 'លោកតា',
      relationshipType: 'grandparent_grandchild',
      pronounPair: { self: 'ចៅ', other: 'លោកតា' },
      deliveryType: 'dialogue',
    },
  ]);

  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].listenerVisualHint, 'elderly man (grandpa)');
  assert.equal(deduped[0].sceneRelationHint, 'family_elder');
  assert.equal(deduped[0].addressee, 'លោកតា');
  assert.equal(deduped[0].relationshipType, 'grandparent_grandchild');
  assert.deepEqual(deduped[0].pronounPair, { self: 'ចៅ', other: 'លោកតា' });
});

// ============================================================================
// 2. CSV Parser: backward compatibility + optional addressee/relationship/pronoun
// ============================================================================

test('CSV Parser: normalizes relationshipType and parses pronoun pairs', () => {
  for (const rel of [
    'couple',
    'parent_child',
    'grandparent_grandchild',
    'sibling',
    'boss_staff',
    'friend',
    'enemy',
    'stranger',
    'self_monologue',
  ]) {
    assert.equal(VALID_RELATIONSHIP_TYPES.has(rel), true);
    assert.equal(normalizeCsvRelationshipType(rel), rel);
  }
  assert.equal(normalizeCsvRelationshipType('ប្ដីប្រពន្ធ'), 'couple');
  assert.equal(normalizeCsvRelationshipType('លោកតា'), 'grandparent_grandchild');
  assert.equal(normalizeCsvRelationshipType('សត្រូវ'), 'enemy');
  assert.equal(normalizeCsvRelationshipType('invalid_rel'), null);

  assert.deepEqual(parseCsvPronounPair('អូន/បង'), { self: 'អូន', other: 'បង' });
  assert.deepEqual(parseCsvPronounPair('ចៅ / លោកតា'), { self: 'ចៅ', other: 'លោកតា' });
  assert.deepEqual(parseCsvPronounPair('កូន -> ប៉ា'), { self: 'កូន', other: 'ប៉ា' });
  assert.deepEqual(parseCsvPronounPair('', 'ខ្ញុំ', 'លោកប្រធាន'), { self: 'ខ្ញុំ', other: 'លោកប្រធាន' });
  assert.equal(parseCsvPronounPair('', '', ''), null);
});

test('CSV Parser: 100% backward-compatible with legacy gender CSV without pronoun columns', () => {
  const legacyCsv = [
    'cue,part,start,end,gender,voice,speaker,khmer_text,chinese_text',
    '1,EP01,"00:00:01,000","00:00:03,000",female,km-KH-SreymomNeural,តួស្រី,ខ្ញុំដឹងហើយ,我知道了',
    '2,EP01,"00:00:03,500","00:00:05,500",male,km-KH-PisethNeural,តួប្រុស,ទៅណា?,去哪儿?',
  ].join('\n');

  const parsed = parseGenderCsvContent(legacyCsv);
  assert.equal(parsed.success, true);
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.cues[0].gender, 'female');
  assert.equal(parsed.cues[0].addressee, null);
  assert.equal(parsed.cues[0].relationshipType, null);
  assert.equal(parsed.cues[0].pronounPair, null);
  assert.equal(parsed.summary.pronounHintCount, 0);
});

test('CSV Parser: parses optional addressee, relationship, pronoun (English & Khmer headers) and applies to segments', () => {
  const richCsv = [
    'cue,start,end,gender,speaker,addressee,relationship,pronoun,chinese_text',
    '1,"00:00:01,000","00:00:03,000",female,លីនម៉ី,លោកតា,grandparent_grandchild,ចៅ / លោកតា,我知道了',
    '2,"00:00:03,500","00:00:05,500",female,លីនម៉ី,ប្ដី,couple,អូន/បង,你怎么回来了',
  ].join('\n');

  const parsed = parseGenderCsvContent(richCsv);
  assert.equal(parsed.success, true);
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.summary.pronounHintCount, 2);

  assert.equal(parsed.cues[0].addressee, 'លោកតា');
  assert.equal(parsed.cues[0].relationshipType, 'grandparent_grandchild');
  assert.deepEqual(parsed.cues[0].pronounPair, { self: 'ចៅ', other: 'លោកតា' });

  assert.equal(parsed.cues[1].addressee, 'ប្ដី');
  assert.equal(parsed.cues[1].relationshipType, 'couple');
  assert.deepEqual(parsed.cues[1].pronounPair, { self: 'អូន', other: 'បង' });

  // Test Khmer headers + separate self_pronoun / address_pronoun columns
  const khmerHeaderCsv = [
    'start,end,gender,និយាយជាមួយ,ទំនាក់ទំនង,self_pronoun,address_pronoun,chinese_text',
    '"00:00:01,000","00:00:03,000",male,លោកប្រធាន,boss_staff,ខ្ញុំ,លោកប្រធាន,好的老板',
  ].join('\n');

  const parsedKm = parseGenderCsvContent(khmerHeaderCsv);
  assert.equal(parsedKm.success, true);
  assert.equal(parsedKm.cues[0].addressee, 'លោកប្រធាន');
  assert.equal(parsedKm.cues[0].relationshipType, 'boss_staff');
  assert.deepEqual(parsedKm.cues[0].pronounPair, { self: 'ខ្ញុំ', other: 'លោកប្រធាន' });

  // Test matched_existing mode stores pronoun metadata onto matched segments
  const existingSegments = [
    { id: 1, startSec: 1.0, endSec: 3.0, originalChineseText: '我知道了', khmerText: 'ខ្ញុំដឹងហើយ' },
    { id: 2, startSec: 3.5, endSec: 5.5, originalChineseText: '你怎么回来了', khmerText: 'ម៉េចមកវិញ?' },
  ];
  const matched = applyGenderCsvSliceToSegments(existingSegments, parsed.cues, 'male');
  assert.equal(matched.mode, 'matched_existing');
  assert.equal(matched.segments[0].addressee, 'លោកតា');
  assert.equal(matched.segments[0].relationshipType, 'grandparent_grandchild');
  assert.deepEqual(matched.segments[0].pronounPair, { self: 'ចៅ', other: 'លោកតា' });
  assert.equal(matched.segments[1].addressee, 'ប្ដី');
  assert.equal(matched.segments[1].relationshipType, 'couple');
  assert.deepEqual(matched.segments[1].pronounPair, { self: 'អូន', other: 'បង' });

  // Re-applying a legacy CSV without pronoun columns must NOT wipe existing pronoun metadata
  const legacyOnly = parseGenderCsvContent([
    'start,end,gender,voice',
    '"00:00:01,000","00:00:03,000",female,km-KH-SreymomNeural',
    '"00:00:03,500","00:00:05,500",female,km-KH-SreymomNeural',
  ].join('\n'));
  const reApplied = applyGenderCsvSliceToSegments(matched.segments, legacyOnly.cues, 'male');
  assert.equal(reApplied.segments[0].addressee, 'លោកតា');
  assert.deepEqual(reApplied.segments[0].pronounPair, { self: 'ចៅ', other: 'លោកតា' });

  // Test imported_full mode creates canonical segments preserving pronoun metadata
  const importedFull = applyGenderCsvSliceToSegments([], parsed.cues, 'male');
  assert.equal(importedFull.mode, 'imported_full');
  assert.equal(importedFull.segments.length, 2);
  assert.equal(importedFull.segments[0].addressee, 'លោកតា');
  assert.equal(importedFull.segments[0].relationshipType, 'grandparent_grandchild');
  assert.deepEqual(importedFull.segments[0].pronounPair, { self: 'ចៅ', other: 'លោកតា' });
});

test('Series Summary: buildSeriesSummary preserves glossary.relationships when includeGlossary is enabled', () => {
  const series = {
    id: 'series_test',
    title: 'Test Drama',
    glossary: {
      characters: [{ id: 'c1', name: 'Lin Mei', gender: 'female' }],
      relationships: [
        {
          id: 'rel_1',
          from: 'Lin Mei',
          to: 'Grandpa',
          relationshipType: 'grandparent_grandchild',
          selfKh: 'ចៅ',
          otherKh: 'លោកតា',
          reverseSelfKh: 'តា',
          reverseOtherKh: 'ចៅ',
          notes: 'Family elder',
        },
      ],
    },
    episodes: [],
  };

  const withGlossary = buildSeriesSummary(series, { includeGlossary: true });
  assert.equal(withGlossary.glossary.characters.length, 1);
  assert.equal(withGlossary.glossary.relationships.length, 1);
  assert.deepEqual(withGlossary.glossary.relationships[0], {
    id: 'rel_1',
    from: 'Lin Mei',
    to: 'Grandpa',
    relationshipType: 'grandparent_grandchild',
    selfKh: 'ចៅ',
    otherKh: 'លោកតា',
    reverseSelfKh: 'តា',
    reverseOtherKh: 'ចៅ',
    notes: 'Family elder',
  });

  const withoutGlossary = buildSeriesSummary(series, { includeGlossary: false });
  assert.deepEqual(withoutGlossary.glossary.relationships, []);
});
