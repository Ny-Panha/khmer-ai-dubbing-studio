'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');

const {
  chineseNameToPinyin,
  stripPinyinDiacritics,
  toAsciiPinyinSlug,
} = require('../utils/pinyinSpeakerUtils');
const {
  detectSpeakerGender,
  getSpeakerId,
  buildCharacterId,
  syncSegmentsWithSpeakerRegistry,
  reconcileCharacterVoices,
  buildSpeakerRegistry,
} = require('../models/speakerRegistry');
const { createSegment } = require('../models/segmentModel');
const { buildSafeSpeakerId } = require('../services/pipeline/stages/stage6PromptAndConsistency');
const {
  normalizeCharacterAliasKey,
  buildVerifiedSeriesSpeakerMapPatch,
} = require('../services/pipeline/speakerIdentificationService');
const seriesRoutes = require('../routes/seriesRoutes');
const {
  saveSeriesMetadata,
  getSeriesMetadata,
  deleteSeries,
} = require('../services/episodeService');

test('1. pinyinSpeakerUtils converts polyphonic surnames accurately and unifies ASCII slugs while preserving Khmer', () => {
  assert.equal(chineseNameToPinyin('林川'), 'Lín Chuān');
  assert.equal(chineseNameToPinyin('章菁菁'), 'Zhāng Jīngjīng');
  assert.equal(chineseNameToPinyin('曾志伟'), 'Zēng Zhìwěi');
  assert.equal(chineseNameToPinyin('单雄信'), 'Shàn Xióngxìn');
  assert.equal(chineseNameToPinyin('姜大小姐'), 'Jiāng Dà Xiǎo Jiě');
  assert.equal(chineseNameToPinyin('លីន ឈ័ន'), 'លីន ឈ័ន');
  assert.equal(chineseNameToPinyin('旁白'), '旁白');

  assert.equal(stripPinyinDiacritics('Lín Chuān'), 'Lin Chuan');
  assert.equal(stripPinyinDiacritics('ស៊ូ មីង'), 'ស៊ូ មីង');

  assert.equal(toAsciiPinyinSlug('林川'), 'lin_chuan');
  assert.equal(toAsciiPinyinSlug('Lín Chuān'), 'lin_chuan');
  assert.equal(toAsciiPinyinSlug('Lin Chuan'), 'lin_chuan');
  assert.equal(toAsciiPinyinSlug('老林'), 'lao_lin');
  assert.equal(toAsciiPinyinSlug('Lǎo Lín'), 'lao_lin');
  assert.equal(toAsciiPinyinSlug('ស៊ូ មីង'), 'ស៊ូ_មីង');
});

test('2. Backend speakerRegistry & segmentModel unify IDs, detect Pinyin title gender without false positives, and normalize locked segments', () => {
  // Unified speakerId & characterId across Hanzi, tone-marked Pinyin, and ASCII Pinyin
  assert.equal(getSpeakerId('林川'), 'spk_lin_chuan');
  assert.equal(getSpeakerId('Lín Chuān'), 'spk_lin_chuan');
  assert.equal(getSpeakerId('Lin Chuan'), 'spk_lin_chuan');
  assert.equal(getSpeakerId('ស៊ូ មីង'), 'spk_ស៊ូ_មីង');
  assert.equal(buildSafeSpeakerId('林川', 'male'), 'spk_male_lin_chuan');
  assert.equal(buildSafeSpeakerId('Lín Chuān', 'male'), 'spk_male_lin_chuan');
  assert.equal(buildSafeSpeakerId('ស៊ូ មីង', 'male'), 'spk_male_ស៊ូ_មីង');
  assert.equal(buildCharacterId('林川'), 'char_lin_chuan');
  assert.equal(buildCharacterId('Lín Chuān'), 'char_lin_chuan');
  assert.equal(buildCharacterId('ស៊ូ មីង'), 'char_ស៊ូ_មីង');

  // Pinyin title gender detection (no false positives on ordinary personal names)
  assert.equal(detectSpeakerGender('Lín Xiānshēng'), 'MALE');
  assert.equal(detectSpeakerGender('Lù Zǒng'), 'MALE');
  assert.equal(detectSpeakerGender('Zhāng Gē'), 'MALE');
  assert.equal(detectSpeakerGender('Jiāng Dà Xiǎo Jiě'), 'FEMALE');
  assert.equal(detectSpeakerGender('Wáng Fūrén'), 'FEMALE');
  assert.equal(detectSpeakerGender('Chén Jiě'), 'FEMALE');
  assert.equal(detectSpeakerGender('Lín Chuān'), 'UNKNOWN');
  assert.equal(detectSpeakerGender('Zhāng Jīngjīng'), 'UNKNOWN');
  assert.equal(detectSpeakerGender('Lǐ Jié'), 'UNKNOWN');
  assert.equal(detectSpeakerGender('Sū Méi'), 'UNKNOWN');

  // segmentModel.createSegment normalizes Hanzi speaker names & detects title gender before conversion
  const ladySeg = createSegment({ id: 1, speaker: '姜大小姐', khmerText: 'សួស្ដី' });
  assert.equal(ladySeg.speaker, 'Jiāng Dà Xiǎo Jiě');
  assert.equal(ladySeg.speakerId, 'spk_jiang_da_xiao_jie');
  assert.equal(ladySeg.speakerGender, 'FEMALE');
  assert.equal(ladySeg.voiceId, 'km-KH-SreymomNeural');

  const khmerSeg = createSegment({ id: 2, speaker: 'ស៊ូ មីង', speakerGender: 'MALE', khmerText: 'បាទ' });
  assert.equal(khmerSeg.speaker, 'ស៊ូ មីង');
  assert.equal(khmerSeg.speakerId, 'spk_ស៊ូ_មីង');

  // characterVoiceLocked segments preserve locked voice while STILL normalizing raw Hanzi display names
  const lockedInput = reconcileCharacterVoices([
    { id: 1, sourceCueId: 'c1', speakerName: '林川', speaker: '林川', characterId: 'char_lin_chuan', speakerId: 'spk_lin_chuan', speakerVerified: true, speakerStatus: 'verified', voiceAssignmentSource: 'multimodal_verified', voiceGender: 'male', voiceGenderConfidence: 0.95, characterIdentityConfidence: 0.95, voiceId: 'km-KH-PisethNeural' },
    { id: 2, sourceCueId: 'c2', speakerName: '林川', speaker: '林川', characterId: 'char_lin_chuan', speakerId: 'spk_lin_chuan', speakerVerified: true, speakerStatus: 'verified', voiceAssignmentSource: 'multimodal_verified', voiceGender: 'male', voiceGenderConfidence: 0.95, characterIdentityConfidence: 0.95, voiceId: 'km-KH-PisethNeural' },
    { id: 3, sourceCueId: 'c3', speakerName: '林川', speaker: '林川', characterId: 'char_lin_chuan', speakerId: 'spk_lin_chuan', speakerVerified: true, speakerStatus: 'verified', voiceAssignmentSource: 'multimodal_verified', voiceGender: 'female', voiceGenderConfidence: 0.65, characterIdentityConfidence: 0.95, voiceId: 'km-KH-SreymomNeural' },
  ]).segments;
  const synced = syncSegmentsWithSpeakerRegistry(lockedInput, { spk_lin_chuan: 'km-KH-SreymomNeural' }, {});
  assert.equal(synced.segments[2].voiceId, 'km-KH-PisethNeural', 'Locked voice must not be overwritten');
  assert.equal(synced.segments[2].speaker, 'Lín Chuān', 'Raw Hanzi speaker on locked segment must still normalize to Pinyin');
  assert.ok(synced.segments[2].aliases.includes('林川'), 'Original Hanzi alias must be preserved');
});

test('3. speakerIdentificationService unifies alias keys and migrates legacy Hanzi entries in seriesSpeakerMap', () => {
  assert.equal(normalizeCharacterAliasKey('林川'), 'linchuan');
  assert.equal(normalizeCharacterAliasKey('Lín Chuān'), 'linchuan');
  assert.equal(normalizeCharacterAliasKey('Lin Chuan'), 'linchuan');
  assert.equal(normalizeCharacterAliasKey('ស៊ូ មីង'), 'ស៊ូមីង');

  const patched = buildVerifiedSeriesSpeakerMapPatch(
    [],
    {},
    {
      '林川': {
        id: 'spk_林川',
        speakerId: 'spk_林川',
        characterId: 'char_linchuan',
        name: '林川',
        speakerName: '林川',
        speakerGender: 'MALE',
        voiceId: 'km-KH-PisethNeural',
        hasVerifiedName: true,
        aliases: ['林川'],
      },
    },
    { seriesId: 'ss_test' }
  );

  assert.equal(patched['林川'], undefined, 'Legacy raw-Hanzi bare key should be remapped to Pinyin key');
  assert.ok(patched['Lín Chuān'], 'Normalized Pinyin key must exist');
  assert.equal(patched['Lín Chuān'].name, 'Lín Chuān');
  assert.ok(patched['Lín Chuān'].aliases.includes('林川'));
});

test('4. PATCH /api/series/:seriesId/speaker-identity normalizes Chinese name to Pinyin, cleans stale keys, and persists', async (t) => {
  const testSeriesId = `__test_pinyin_rename_${Date.now()}`;
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/series', seriesRoutes);

  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    deleteSeries(testSeriesId);
  });

  const initialSegs = [
    {
      id: 1,
      sourceCueId: 'ep1_c1',
      startSec: 0,
      endSec: 2,
      originalChineseText: '你好',
      khmerTranslatedText: 'សួស្ដី',
      speaker: 'តួអង្គ',
      speakerName: 'តួអង្គ',
      speakerId: 'spk_unnamed_female_a1b2c3d4',
      characterId: 'char_unnamed_female_a1b2c3d4',
      speakerGender: 'UNKNOWN',
      voiceId: 'km-KH-PisethNeural',
      speakerStatus: 'review_needed',
      speakerReviewNeeded: true,
    },
  ];

  saveSeriesMetadata({
    id: testSeriesId,
    title: testSeriesId,
    episodes: [
      {
        id: 'ep_1',
        episodeNumber: 1,
        title: 'Episode 1',
        speakerRegistry: buildSpeakerRegistry(initialSegs, {}),
        scriptData: { mode: 'dialogue', segments: initialSegs },
      },
    ],
    seriesSpeakerMap: {},
  });

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;

  const res = await fetch(`http://127.0.0.1:${port}/api/series/${encodeURIComponent(testSeriesId)}/speaker-identity`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      episodeId: 'ep_1',
      targetKey: 'spk_unnamed_female_a1b2c3d4',
      targetCharacterId: 'char_unnamed_female_a1b2c3d4',
      newName: '姜大小姐',
      applyAcrossSeries: true,
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.speakerName, 'Jiāng Dà Xiǎo Jiě');
  assert.equal(body.speakerId, 'spk_jiang_da_xiao_jie');
  assert.equal(body.segments[0].speaker, 'Jiāng Dà Xiǎo Jiě');
  assert.equal(body.segments[0].speakerId, 'spk_jiang_da_xiao_jie');
  assert.equal(body.segments[0].speakerGender, 'FEMALE');
  assert.ok(body.segments[0].aliases.includes('姜大小姐'));
  assert.equal(body.speakerRegistry['spk_unnamed_female_a1b2c3d4'], undefined, 'Stale unnamed key must be removed');
  assert.ok(body.speakerRegistry['spk_jiang_da_xiao_jie'], 'Canonical Pinyin registry key must exist');

  const reloaded = getSeriesMetadata(testSeriesId, { forceDisk: true });
  const reloadedSeg = reloaded.episodes[0].scriptData.segments[0];
  assert.equal(reloadedSeg.speakerName, 'Jiāng Dà Xiǎo Jiě');
  assert.equal(reloadedSeg.speakerId, 'spk_jiang_da_xiao_jie');
});

test('5. Frontend speakerUtils unifies Pinyin diacritics, detects Pinyin titles, upgrades Hanzi registry entries, and useAudioDubbing persists properly', async () => {
  const speakerUtilsUrl = pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/speakerUtils.js')).href;
  const fe = await import(speakerUtilsUrl);

  assert.equal(fe.getSpeakerId('Lín Chuān'), 'spk_lin_chuan');
  assert.equal(fe.getSpeakerId('Lin Chuan'), 'spk_lin_chuan');
  assert.equal(fe.getSpeakerId('ស៊ូ មីង'), 'spk_ស៊ូ_មីង');
  assert.equal(fe.getSpeakerId('អ្នករៀបរាប់'), 'spk_narrator');

  assert.equal(fe.detectSpeakerGender('Jiāng Dà Xiǎo Jiě'), 'FEMALE');
  assert.equal(fe.detectSpeakerGender('Wáng Fūrén'), 'FEMALE');
  assert.equal(fe.detectSpeakerGender('Lín Xiānshēng'), 'MALE');
  assert.equal(fe.detectSpeakerGender('Lù Zǒng'), 'MALE');
  assert.equal(fe.detectSpeakerGender('Lín Chuān'), 'UNKNOWN');

  // buildSpeakerRegistry upgrades legacy Hanzi name when segment has Pinyin name, keeping manual voice
  const reg = fe.buildSpeakerRegistry(
    [{ id: 1, speaker: 'Lín Chuān', speakerId: 'spk_lin_chuan', speakerGender: 'MALE', khmerText: 'បាទ' }],
    { spk_lin_chuan: { id: 'spk_lin_chuan', speakerId: 'spk_lin_chuan', speakerName: '林川', name: '林川', voiceId: 'km-KH-SreymomNeural', userOverridden: true, voiceAssignmentSource: 'manual' } }
  );
  assert.equal(reg.spk_lin_chuan.speakerName, 'Lín Chuān');
  assert.equal(reg.spk_lin_chuan.voiceId, 'km-KH-SreymomNeural');
  assert.ok(reg.spk_lin_chuan.aliases.includes('林川'));

  // applySpeakerVoiceToSegments matches tone-marked Pinyin segment against ASCII registry key without losing voice
  const applied = fe.applySpeakerVoiceToSegments(
    [{ id: 1, speaker: 'Lín Chuān', khmerText: 'សួស្ដី' }],
    { spk_lin_chuan: { id: 'spk_lin_chuan', speakerId: 'spk_lin_chuan', speakerName: 'Lin Chuan', name: 'Lin Chuan', gender: 'MALE', voiceGender: 'male', voiceId: 'km-KH-SreymomNeural', userOverridden: true, voiceAssignmentSource: 'manual' } }
  );
  assert.equal(applied[0].speakerId, 'spk_lin_chuan');
  assert.equal(applied[0].voiceId, 'km-KH-SreymomNeural');

  // Verify useAudioDubbing.js persistence & race-condition protections
  const dubbingSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/hooks/audio-dubbing/useSpeakerVoiceActions.js'), 'utf8');
  assert.ok(dubbingSrc.includes('suppressNextBackendSync(5000, `${seriesId}:${episodeId}`)'), 'handleUpdateSpeakerIdentity must suppress stale backend sync');
  assert.ok(dubbingSrc.includes('operation: \'update_segments\''), 'handleUpdateSpeakerIdentity must call saveTimelineOperationToLocalStorage with object signature');
  assert.ok(dubbingSrc.includes('if (voiceActuallyChanged && newVoiceId)'), 'handleUpdateSpeakerIdentity must not overwrite speakerRegistry via handleUpdateSpeakerVoice when only renaming');
  assert.ok(dubbingSrc.includes('if (!patchedOnBackend)') && dubbingSrc.includes('await persistTimelineOperationApi('), 'handleUpdateSpeakerIdentity must fall back to persistTimelineOperationApi on PATCH failure');
});
