const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  createCanonicalSegment,
  RELATIONSHIP_TYPES,
  normalizeRelationshipType,
  normalizePronounPair,
} = require('../services/pipeline/pipelineTypes');
const {
  normalizeRelationships,
  lookupRelationshipPronounPair,
  mergeSeriesRelationships,
} = require('../models/speakerRegistry');
const {
  KHMER_TRANSLATION_POLICY_VERSION,
  KHMER_PRONOUN_RELATIONSHIP_MATRIX,
  KHMER_PRONOUN_MATRIX_RULES,
  inferEpisodeRelationshipContext,
} = require('../utils/translationQuality');
const {
  getTranslationCacheKey,
  applyTranslatedSegmentResult,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const {
  generateModeSpecificScript,
} = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const {
  retranslateBatchDialogues,
  FAST_EXECUTION_SYSTEM_PROMPT,
} = require('../services/geminiService');

describe('Context & Scene-Aware Khmer Pronoun Upgrade (Core)', () => {
  it('1. pipelineTypes.createCanonicalSegment supports canonical pronoun & visual hint fields and backward-compatible defaults', () => {
    assert.ok(RELATIONSHIP_TYPES.includes('couple'));
    assert.ok(RELATIONSHIP_TYPES.includes('grandparent_grandchild'));
    assert.ok(RELATIONSHIP_TYPES.includes('self_monologue'));

    const seg = createCanonicalSegment({
      id: 1,
      startSec: 0,
      endSec: 2,
      originalChineseText: '我知道了',
      speaker: 'Su Mei',
      voiceGender: 'female',
      addresseeId: 'spk_grandpa',
      addressee: 'លោកតា',
      relationshipType: 'grandparent_grandchild',
      pronounPair: { self: 'ចៅ', other: 'លោកតា' },
      listenerVisualHint: 'elderly man (grandpa)',
      sceneRelationHint: 'family_elder',
    }, 0);

    assert.equal(seg.addresseeId, 'spk_grandpa');
    assert.equal(seg.addressee, 'លោកតា');
    assert.equal(seg.relationshipType, 'grandparent_grandchild');
    assert.deepEqual(seg.pronounPair, { self: 'ចៅ', other: 'លោកតា' });
    assert.equal(seg.listenerVisualHint, 'elderly man (grandpa)');
    assert.equal(seg.sceneRelationHint, 'family_elder');

    // Backward compatible when omitted
    const plain = createCanonicalSegment({ id: 2, startSec: 2, endSec: 4, originalChineseText: '你好' }, 1);
    assert.equal(plain.addresseeId, null);
    assert.equal(plain.addressee, null);
    assert.equal(plain.relationshipType, null);
    assert.equal(plain.pronounPair, null);
    assert.equal(plain.listenerVisualHint, null);
    assert.equal(plain.sceneRelationHint, null);

    // Normalizers handle aliases and slash syntax
    assert.equal(normalizeRelationshipType('romantic'), 'couple');
    assert.deepEqual(normalizePronounPair('អូន / បង'), { self: 'អូន', other: 'បង' });
  });

  it('2. speakerRegistry relationship helpers normalize, lookup forward/reverse, and merge directed pairs', () => {
    const raw = [
      {
        from: 'Sū Méi',
        to: 'Lín Fēng',
        relationshipType: 'couple',
        selfKh: 'អូន',
        otherKh: 'បង',
        reverseSelfKh: 'បង',
        reverseOtherKh: 'អូន',
      },
      {
        from: 'Su Mei',
        to: 'លោកតា',
        relationshipType: 'grandparent_grandchild',
        selfKh: 'ចៅ',
        otherKh: 'លោកតា',
      },
    ];

    const normalized = normalizeRelationships(raw);
    assert.equal(normalized.length, 2);

    // Forward match (diacritic-insensitive)
    const fwd = lookupRelationshipPronounPair(normalized, 'Su Mei', 'Lin Feng');
    assert.ok(fwd);
    assert.equal(fwd.direction, 'forward');
    assert.equal(fwd.relationshipType, 'couple');
    assert.deepEqual(fwd.pronounPair, { self: 'អូន', other: 'បង' });

    // Reverse match
    const rev = lookupRelationshipPronounPair(normalized, 'Lin Feng', 'Su Mei');
    assert.ok(rev);
    assert.equal(rev.direction, 'reverse');
    assert.equal(rev.relationshipType, 'couple');
    assert.deepEqual(rev.pronounPair, { self: 'បង', other: 'អូន' });

    // Merge updates existing & appends new without duplicates
    const merged = mergeSeriesRelationships(normalized, [
      {
        from: 'Su Mei',
        to: 'Lin Feng',
        relationshipType: 'couple',
        selfKh: 'អូន',
        otherKh: 'បង',
        notes: 'married in ep 3',
      },
      {
        from: 'Su Mei',
        to: 'Boss Zhang',
        relationshipType: 'boss_staff',
        selfKh: 'ខ្ញុំ',
        otherKh: 'លោកប្រធាន',
      },
    ]);
    assert.equal(merged.length, 3);
    const updatedCouple = merged.find((r) => r.to === 'Lin Feng' || r.to === 'Lín Fēng');
    assert.equal(updatedCouple.notes, 'married in ep 3');
    assert.equal(updatedCouple.reverseSelfKh, 'បង');
  });

  it('3. inferEpisodeRelationshipContext focuses auto-inference on Mom/Dad and Bong/Oun, ignores third-person mentions & auto-grandparent, and preserves CSV locks', () => {
    assert.ok(KHMER_PRONOUN_RELATIONSHIP_MATRIX.couple);
    assert.ok(KHMER_PRONOUN_RELATIONSHIP_MATRIX.parent_child);
    assert.ok(KHMER_PRONOUN_MATRIX_RULES.includes('អូន / បង'));
    assert.ok(KHMER_PRONOUN_MATRIX_RULES.includes('កូន / ប៉ា'));
    assert.ok(KHMER_PRONOUN_MATRIX_RULES.includes('NEVER auto-assign "ចៅ / លោកតា / លោកយាយ"'));
    assert.equal(KHMER_TRANSLATION_POLICY_VERSION, 'v16_no_auto_grandparent_pronouns');

    const cues = [
      // Scene 1: Couple
      { id: 1, startSec: 0, endSec: 2, speaker: 'Su Mei', voiceGender: 'female', originalChineseText: '老公，你今天怎么这么晚回来？' },
      { id: 2, startSec: 2.2, endSec: 4, speaker: 'Lin Feng', voiceGender: 'male', originalChineseText: '我知道了，公司有点事' },
      { id: 3, startSec: 4.2, endSec: 6, speaker: 'Su Mei', voiceGender: 'female', originalChineseText: '我给你热饭去' },
      // Scene 2 (10s gap): Visual hint -> Mom (parent_child)
      {
        id: 4,
        startSec: 16,
        endSec: 18,
        speaker: 'Su Mei',
        voiceGender: 'female',
        originalChineseText: '我知道了',
        listenerVisualHint: 'mother (mom)',
        sceneRelationHint: 'family_elder',
      },
      // Inner thought should NOT overwrite scene or leak
      {
        id: 5,
        startSec: 18.5,
        endSec: 20,
        speaker: 'Su Mei',
        voiceGender: 'female',
        deliveryType: 'inner_thought',
        originalChineseText: '我一定要查清楚',
      },
      // CSV-locked cue must be preserved verbatim
      {
        id: 6,
        startSec: 21,
        endSec: 23,
        speaker: 'Su Mei',
        voiceGender: 'female',
        originalChineseText: '我知道了',
        addressee: 'លោកប្រធាន',
        relationshipType: 'boss_staff',
        pronounPair: { self: 'ខ្ញុំ', other: 'លោកប្រធាន' },
      },
      // Scene 3 (10s gap): Third-person mention of Grandma or Mom must NOT auto-assign ចៅ/លោកយាយ or ប៉ា/ម៉ាក់
      {
        id: 7,
        startSec: 33,
        endSec: 35,
        speaker: 'Wei Wei',
        voiceGender: 'female',
        originalChineseText: '今晚去奶奶那边吃饭',
        listenerVisualHint: 'elderly woman (grandma)',
      },
      {
        id: 8,
        startSec: 35.5,
        endSec: 37.5,
        speaker: 'Lin Feng',
        voiceGender: 'male',
        originalChineseText: '到时候我会如实跟妈妈说的',
      },
      // Stale grandparent_grandchild from deleted relationship must be stripped when not locked in seriesGlossary
      {
        id: 9,
        startSec: 38,
        endSec: 40,
        speaker: 'Wei Wei',
        voiceGender: 'female',
        originalChineseText: '薇薇你要干嘛',
        addressee: 'លោកយាយ',
        relationshipType: 'grandparent_grandchild',
        pronounPair: { self: 'ចៅ', other: 'លោកយាយ' },
      },
    ];

    const ctx = inferEpisodeRelationshipContext(cues, {
      seriesGlossary: {
        relationships: [
          { from: 'Su Mei', to: 'Lin Feng', relationshipType: 'couple', selfKh: 'អូន', otherKh: 'បង', reverseSelfKh: 'បង', reverseOtherKh: 'អូន' },
        ],
      },
    });

    const out = ctx.enrichedSegments;
    // Auto-tagging disabled: cues 1–5, 7–8 do NOT get auto-stamped with relationshipType/addressee/pronounPair
    assert.equal(out[0].relationshipType, undefined);
    assert.equal(out[0].pronounPair, undefined);
    assert.equal(out[1].relationshipType, undefined);
    assert.equal(out[2].relationshipType, undefined);
    assert.equal(out[3].relationshipType, undefined);
    assert.equal(out[4].relationshipType, undefined);
    // Cue 6: explicit CSV lock preserved
    assert.equal(out[5].addressee, 'លោកប្រធាន');
    assert.equal(out[5].relationshipType, 'boss_staff');
    assert.deepEqual(out[5].pronounPair, { self: 'ខ្ញុំ', other: 'លោកប្រធាន' });
    // Cue 7 & 8: third-person mentions & grandma visual hint do NOT auto-assign anything
    assert.equal(out[6].relationshipType, undefined);
    assert.equal(out[6].pronounPair, undefined);
    assert.equal(out[7].relationshipType, undefined);
    // Cue 9: stale grandparent_grandchild stripped when not locked in seriesGlossary
    assert.equal(out[8].relationshipType, undefined);
    assert.equal(out[8].addressee, undefined);
    assert.equal(out[8].pronounPair, undefined);

    assert.ok(ctx.promptSummary.includes('[SERIES RELATIONSHIP & PRONOUN LOCKS'));
  });

  it('4. getTranslationCacheKey prevents collisions for identical Chinese across different addressees/relationships', () => {
    const baseOpts = {
      seriesId: 'series_demo',
      glossaryHash: 'abc12345',
      mode: 'dialogue',
      speaker: 'Su Mei',
      voiceGender: 'female',
      prevContext: '',
      translationStyle: 'compact',
      durationSec: 1.5,
    };

    const keyHusband = getTranslationCacheKey('我知道了', {
      ...baseOpts,
      addresseeId: 'spk_lin_feng',
      addressee: 'ប្ដី',
      relationshipType: 'couple',
      pronounPair: { self: 'អូន', other: 'បង' },
    });
    const keyGrandpa = getTranslationCacheKey('我知道了', {
      ...baseOpts,
      addresseeId: 'spk_grandpa',
      addressee: 'លោកតា',
      relationshipType: 'grandparent_grandchild',
      pronounPair: { self: 'ចៅ', other: 'លោកតា' },
    });
    const keyBoss = getTranslationCacheKey('我知道了', {
      ...baseOpts,
      addresseeId: 'spk_boss',
      addressee: 'លោកប្រធាន',
      relationshipType: 'boss_staff',
      pronounPair: { self: 'ខ្ញុំ', other: 'លោកប្រធាន' },
    });

    assert.notEqual(keyHusband, keyGrandpa);
    assert.notEqual(keyHusband, keyBoss);
    assert.notEqual(keyGrandpa, keyBoss);
  });

  it('5. Stage 6 injects Episode Relationship Matrix + 6-tier rules and preserves emitted pronoun metadata', async () => {
    let capturedPrompt = '';
    const mockAiClient = {
      models: {
        generateContent: async ({ contents }) => {
          capturedPrompt = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
          return {
            text: JSON.stringify({
              summary: 'សាកល្បងសព្វនាម',
              detectedGenre: 'modern',
              castRegistry: [],
              segments: [
                {
                  index: 1,
                  speaker: 'Su Mei',
                  gender: 'female',
                  addressee: 'ប្ដី',
                  relationshipType: 'couple',
                  pronounPair: { self: 'អូន', other: 'បង' },
                  khmerText: 'បង ថ្ងៃនេះបងមកយឺតម្ល៉េះ?',
                },
                {
                  index: 2,
                  speaker: 'Su Mei',
                  gender: 'female',
                  addressee: 'លោកតា',
                  relationshipType: 'grandparent_grandchild',
                  pronounPair: { self: 'ចៅ', other: 'លោកតា' },
                  khmerText: 'ចៅដឹងហើយលោកតា។',
                },
              ],
            }),
          };
        },
      },
    };

    const res = await generateModeSpecificScript({
      mode: 'dialogue',
      reconciledSegments: [
        { id: 1, startSec: 0, endSec: 2, speaker: 'Su Mei', voiceGender: 'female', originalChineseText: '老公，你今天怎么这么晚？' },
        {
          id: 2,
          startSec: 12,
          endSec: 14,
          speaker: 'Su Mei',
          voiceGender: 'female',
          originalChineseText: '我知道了',
          listenerVisualHint: 'elderly man (grandpa)',
          sceneRelationHint: 'family_elder',
        },
      ],
      durationSec: 15,
      aiClient: mockAiClient,
      genre: 'modern',
      seriesGlossary: {
        relationships: [
          { from: 'Su Mei', to: 'លោកតា', relationshipType: 'grandparent_grandchild', selfKh: 'ចៅ', otherKh: 'លោកតា' },
        ],
      },
    });

    assert.equal(res.scriptSegments.length, 2);
    assert.ok(capturedPrompt.includes('Pronoun direction NEVER swaps'));
    assert.ok(capturedPrompt.includes('[SERIES RELATIONSHIP PRONOUN LOCKS]:'));
    assert.ok(capturedPrompt.includes('elderly man (grandpa)'));
    // AI-emitted addressee/relationshipType/pronounPair are NOT written onto unlocked segments
    assert.equal(res.scriptSegments[0].relationshipType, null);
    assert.equal(res.scriptSegments[0].pronounPair, null);
    assert.equal(res.scriptSegments[1].addressee, null);
    assert.equal(res.scriptSegments[1].relationshipType, null);
    assert.equal(res.scriptSegments[1].pronounPair, null);

    // Backward compatibility: applyTranslatedSegmentResult works when AI omits relationship fields
    const targetSeg = { id: 9, originalChineseText: '你好', speaker: 'តួប្រុស', voiceGender: 'male' };
    const applied = applyTranslatedSegmentResult(targetSeg, { index: 9, khmerText: 'សួស្តី!' }, 8, 8);
    assert.equal(applied, true);
    assert.equal(targetSeg.khmerTranslatedText, 'សួស្តី!');
  });

  it('6. geminiService.retranslateBatchDialogues uses 5-line sliding window + glossary relationships, and FAST_EXECUTION_SYSTEM_PROMPT includes pronoun rules', async () => {
    assert.ok(FAST_EXECUTION_SYSTEM_PROMPT.includes('SPEAKER → ADDRESSEE KHMER PRONOUNS'));
    assert.ok(FAST_EXECUTION_SYSTEM_PROMPT.includes('បង/អូន'));
    assert.ok(FAST_EXECUTION_SYSTEM_PROMPT.includes('កូន/ប៉ា-ម៉ាក់'));

    let capturedPrompt = '';
    const mockAiClient = {
      models: {
        generateContent: async ({ contents }) => {
          capturedPrompt = Array.isArray(contents) ? contents.join('\n') : String(contents || '');
          return {
            text: JSON.stringify([
              { id: 1, khmerText: 'ប៉ា កូនមកដល់ហើយ។' },
              { id: 2, khmerText: 'ល្អណាស់កូន។' },
              { id: 3, khmerText: 'ប៉ាពិសាបាយហើយឬនៅ?' },
              { id: 4, khmerText: 'ប៉ាហូបរួចហើយ។' },
              { id: 5, khmerText: 'កូនយកថ្នាំមកជូន។' },
              { id: 6, khmerText: 'កូនដឹងហើយប៉ា។' },
            ]),
          };
        },
      },
    };

    const segs = [
      { id: 1, startSec: 0, endSec: 2, speaker: 'Su Mei', voiceGender: 'female', originalChineseText: '爸爸，我来了' },
      { id: 2, startSec: 2, endSec: 4, speaker: 'ប៉ា', voiceGender: 'male', originalChineseText: '好孩子' },
      { id: 3, startSec: 4, endSec: 6, speaker: 'Su Mei', voiceGender: 'female', originalChineseText: '您吃饭了吗' },
      { id: 4, startSec: 6, endSec: 8, speaker: 'ប៉ា', voiceGender: 'male', originalChineseText: '吃过了' },
      { id: 5, startSec: 8, endSec: 10, speaker: 'Su Mei', voiceGender: 'female', originalChineseText: '我带药来了' },
      { id: 6, startSec: 10, endSec: 12, speaker: 'Su Mei', voiceGender: 'female', originalChineseText: '我知道了' },
    ];

    const updated = await retranslateBatchDialogues(segs, null, {
      aiClient: mockAiClient,
      seriesGlossary: {
        relationships: [
          { from: 'Su Mei', to: 'ប៉ា', relationshipType: 'parent_child', selfKh: 'កូន', otherKh: 'ប៉ា', reverseSelfKh: 'ប៉ា', reverseOtherKh: 'កូន' },
        ],
      },
      castRegistry: [{ speakerId: 'spk_su_mei', speakerLabelKh: 'Su Mei', voiceGender: 'female' }],
    });

    assert.equal(updated.length, 6);
    assert.ok(capturedPrompt.includes('Previous 5 + next 5 cues'), 'Must include ±5 sliding window in shared dialoguePrompt');
    assert.ok(capturedPrompt.includes('爸爸，我来了'), 'Cue #6 batch context must include Cue #1');
    assert.ok(capturedPrompt.includes('[SERIES RELATIONSHIP PRONOUN LOCKS]:'));
    assert.equal(updated[5].relationshipType, undefined);
    assert.equal(updated[5].pronounPair, undefined);
    assert.equal(updated[5].khmerText, 'កូនដឹងហើយប៉ា។');
    assert.equal(updated[5].textKh, 'កូនដឹងហើយប៉ា។');
  });
});
