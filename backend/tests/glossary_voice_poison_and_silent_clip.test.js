'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { isNonRecurringSpeakerRole: beIsNonRecurring } = require('../models/speakerRegistry');

async function loadFrontendModules() {
  const speakerMod = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/speakerUtils.js')).href
  );
  const storageMod = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/projectStorage.js')).href
  );
  const audioSyncMod = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/audioSyncUtils.js')).href
  );
  return { speakerMod, storageMod, audioSyncMod };
}

test('1. Single-clip voice overrides never poison buildSpeakerRegistry or extractGlossaryFromEpisode', async () => {
  const { speakerMod, storageMod } = await loadFrontendModules();

  const segments = [
    {
      id: 1,
      speaker: 'តួស្រី',
      speakerId: 'spk_female_តួស្រី',
      gender: 'male',
      speakerGender: 'MALE',
      voiceId: 'km-KH-PisethNeural',
      voiceOverride: 'km-KH-PisethNeural',
      genderSource: 'manual',
      voiceAssignmentSource: 'manual',
      userOverridden: true,
      khmerText: 'ឃ្លាប្រុសច្រឡំដាក់តួស្រី',
    },
    {
      id: 2,
      speaker: 'តួស្រី',
      speakerId: 'spk_female_តួស្រី',
      gender: 'female',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      actualVoiceId: 'km-KH-SreymomNeural',
      audioFile: 'ep_ep_80_seg_2_km-KH-SreymomNeural_voice_abc.mp3',
      audioUrl: '/uploads/projects/s1/episodes/ep_80/audio/ep_ep_80_seg_2_km-KH-SreymomNeural_voice_abc.mp3',
      ttsStatus: 'ready',
      audioOutdated: false,
      userOverridden: false,
      khmerText: 'ឃ្លាស្រីធម្មតា',
    },
    {
      id: 3,
      speaker: 'ព្រះអង្គម្ចាស់ Shunyang',
      speakerId: 'spk_male_shunyang',
      gender: 'female',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      voiceOverride: 'km-KH-SreymomNeural',
      genderSource: 'manual',
      voiceAssignmentSource: 'manual',
      userOverridden: true,
      khmerText: 'ឃ្លាស្រីច្រឡំដាក់ឈ្មោះព្រះអង្គម្ចាស់',
    },
    {
      id: 4,
      speaker: 'Xuān Yèchén',
      speakerId: 'spk_xuan_yechen',
      gender: 'male',
      speakerGender: 'MALE',
      voiceId: 'km-KH-PisethNeural',
      userOverridden: false,
      khmerText: 'ឃ្លាតួឯកមានឈ្មោះច្បាស់',
    },
  ];

  const reg = speakerMod.buildSpeakerRegistry(segments, {});
  assert.equal(reg['spk_female_តួស្រី'].userOverridden, false, 'Single-clip override must not lock speakerRegistry entry');
  assert.equal(reg['spk_female_តួស្រី'].voiceId, 'km-KH-SreymomNeural', 'Female generic role registry entry must keep female voice');
  assert.equal(reg['spk_male_shunyang'].userOverridden, false, 'Single-clip override on named character must not lock registry entry');

  const glossary = storageMod.extractGlossaryFromEpisode({ segments }, reg);
  const names = glossary.characters.map((c) => c.name);
  assert.ok(!names.includes('តួស្រី'), 'Generic role តួស្រី must never be exported into series glossary');
  assert.ok(names.includes('Xuān Yèchén'), 'Recurring named character Xuān Yèchén should remain in glossary');
  const shunyang = glossary.characters.find((c) => c.name === 'ព្រះអង្គម្ចាស់ Shunyang');
  if (shunyang) {
    assert.equal(shunyang.userOverridden, false, 'Single-clip flip must not mark named character manual in glossary');
  }
});

test('2. applySpeakerVoiceToSegments protects ready generated audio and self-heals legacy glossary-poisoned silent clips', async () => {
  const { speakerMod, audioSyncMod } = await loadFrontendModules();

  const poisonedRegistry = {
    'spk_female_តួស្រី': {
      id: 'spk_female_តួស្រី',
      speakerId: 'spk_female_តួស្រី',
      name: 'តួស្រី',
      gender: 'FEMALE',
      voiceGender: 'female',
      voiceId: 'km-KH-PisethNeural',
      khmerVoiceId: 'km-KH-PisethNeural',
      userOverridden: true,
      voiceAssignmentSource: 'manual',
    },
  };

  // Clip A: clean untouched EP 81 clip with ready Sreymom audio
  const cleanReadySeg = {
    id: 21,
    speaker: 'តួស្រី',
    speakerId: 'spk_female_តួស្រី',
    gender: 'female',
    voiceGender: 'female',
    speakerGender: 'FEMALE',
    voiceId: 'km-KH-SreymomNeural',
    khmerVoiceId: 'km-KH-SreymomNeural',
    actualVoiceId: 'km-KH-SreymomNeural',
    audioFile: 'ep_ep_81_seg_21_km-KH-SreymomNeural_voice_111.mp3',
    audioUrl: '/uploads/projects/s1/episodes/ep_81/audio/ep_ep_81_seg_21_km-KH-SreymomNeural_voice_111.mp3',
    ttsStatus: 'ready',
    audioOutdated: false,
    userOverridden: false,
    khmerText: 'គ្រាប់គិតគូររបស់លោកបាញ់មកលើមុខខ្ញុំបាត់ទៅហើយ។',
  };

  // Clip B: already-poisoned EP 80/81 clip saved on disk by the old bug (no genderSource, no voiceOverride)
  const poisonedOnDiskSeg = {
    id: 22,
    speaker: 'តួស្រី',
    speakerId: 'spk_female_តួស្រី',
    gender: 'female',
    voiceGender: 'female',
    speakerGender: 'FEMALE',
    voiceId: 'km-KH-PisethNeural',
    khmerVoiceId: 'km-KH-PisethNeural',
    voice: 'km-KH-PisethNeural',
    actualVoiceId: 'km-KH-SreymomNeural',
    audioFile: 'ep_ep_81_seg_22_km-KH-SreymomNeural_voice_222.mp3',
    audioUrl: '/uploads/projects/s1/episodes/ep_81/audio/ep_ep_81_seg_22_km-KH-SreymomNeural_voice_222.mp3',
    ttsStatus: 'ready',
    audioOutdated: false,
    userOverridden: true,
    voiceAssignmentSource: 'manual',
    khmerText: 'ទើបតែដឹងពេលនេះ។',
  };

  // Clip C: genuine user single-clip voice switch (has genderSource='manual' + voiceOverride)
  const realManualClipSeg = {
    id: 23,
    speaker: 'តួស្រី',
    speakerId: 'spk_female_តួស្រី',
    gender: 'male',
    voiceGender: 'male',
    speakerGender: 'MALE',
    voiceId: 'km-KH-PisethNeural',
    khmerVoiceId: 'km-KH-PisethNeural',
    voiceOverride: 'km-KH-PisethNeural',
    genderSource: 'manual',
    userOverridden: true,
    voiceAssignmentSource: 'manual',
    actualVoiceId: 'km-KH-SreymomNeural',
    audioFile: 'ep_ep_81_seg_23_km-KH-SreymomNeural_voice_333.mp3',
    audioUrl: '/uploads/projects/s1/episodes/ep_81/audio/ep_ep_81_seg_23_km-KH-SreymomNeural_voice_333.mp3',
    ttsStatus: 'ready',
    audioOutdated: false,
    khmerText: 'ឃ្លាប្រុសដែលប្តូរដោយដៃ',
  };

  // Before self-healing, poisonedOnDiskSeg returns null audioUrl (no waveform, silent playback)
  assert.equal(audioSyncMod.resolveSegmentAudioUrl(poisonedOnDiskSeg, 's1', 'ep_81'), null);

  const applied = speakerMod.applySpeakerVoiceToSegments(
    [cleanReadySeg, poisonedOnDiskSeg, realManualClipSeg],
    poisonedRegistry,
    { preserveGeneratedAudio: true, healPoisonedVoiceMismatch: true }
  );

  // Clip A must stay Sreymom, not become userOverridden, and resolve a valid audio URL
  assert.equal(applied[0].voiceId, 'km-KH-SreymomNeural');
  assert.equal(applied[0].userOverridden, false);
  assert.equal(applied[0].audioOutdated, false);
  assert.equal(
    audioSyncMod.resolveSegmentAudioUrl(applied[0], 's1', 'ep_81'),
    '/uploads/projects/s1/episodes/ep_81/audio/ep_ep_81_seg_21_km-KH-SreymomNeural_voice_111.mp3'
  );

  // Clip B must self-heal back to Sreymom so waveform + playback immediately recover
  assert.equal(applied[1].voiceId, 'km-KH-SreymomNeural');
  assert.equal(applied[1].userOverridden, false);
  assert.equal(applied[1].voiceAssignmentSource, 'automatic');
  assert.equal(applied[1].audioOutdated, false);
  assert.equal(
    audioSyncMod.resolveSegmentAudioUrl(applied[1], 's1', 'ep_81'),
    '/uploads/projects/s1/episodes/ep_81/audio/ep_ep_81_seg_22_km-KH-SreymomNeural_voice_222.mp3'
  );

  // Clip C is a REAL manual override without regenerated Piseth audio yet -> keep Piseth & flag audioOutdated=true
  assert.equal(applied[2].voiceId, 'km-KH-PisethNeural');
  assert.equal(applied[2].userOverridden, true);
  assert.equal(applied[2].audioOutdated, true);
  assert.equal(applied[2].ttsStatus, 'outdated');
});

test('3. selectVoiceMatchingAudioRef recovers verified voiceAudioVariants matching expected voiceId', async () => {
  const { audioSyncMod } = await loadFrontendModules();
  const seg = {
    id: 5,
    voiceId: 'km-KH-PisethNeural',
    audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_5_km-KH-SreymomNeural_voice_old.mp3',
    audioFile: 'ep_ep_1_seg_5_km-KH-SreymomNeural_voice_old.mp3',
    voiceAudioVariants: {
      'km-KH-PisethNeural': {
        voiceId: 'km-KH-PisethNeural',
        actualVoiceId: 'km-KH-PisethNeural',
        audioUrl: '/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_5_km-KH-PisethNeural_voice_good.mp3',
        audioFile: 'ep_ep_1_seg_5_km-KH-PisethNeural_voice_good.mp3',
        provenanceVerified: true,
      },
    },
  };
  assert.equal(
    audioSyncMod.resolveSegmentAudioUrl(seg, 's1', 'ep_1'),
    '/uploads/projects/s1/episodes/ep_1/audio/ep_ep_1_seg_5_km-KH-PisethNeural_voice_good.mp3'
  );
});

test('4. Frontend and backend isNonRecurringSpeakerRole filters match for generic roles vs named characters', async () => {
  const { speakerMod } = await loadFrontendModules();
  const genericCases = [
    ['តួស្រី', 'spk_female_តួស្រី'],
    ['តួប្រុស', 'spk_male_តួប្រុស'],
    ['តួស្រី 1', 'spk_female_តួស្រី_1'],
    ['តួប្រុស ២', 'spk_male_តួប្រុស_២'],
    ['តួឯកស្រី', 'spk_female_តួឯកស្រី'],
    ['តួឯកប្រុស', 'spk_male_តួឯកប្រុស'],
    ['អ្នករៀបរាប់', 'spk_narrator'],
    ['អ្នកបម្រើ', 'spk_male_អ្នកបម្រើ'],
    ['តួប្រុស 3', 'spk_unnamed_male_b69b9ee4'],
  ];
  for (const [name, id] of genericCases) {
    assert.equal(speakerMod.isNonRecurringSpeakerRole(name, id), true, `FE should ignore generic role ${name} (${id})`);
    assert.equal(beIsNonRecurring(name, id), true, `BE should ignore generic role ${name} (${id})`);
  }

  const namedCases = [
    ['Xuān Yèchén', 'spk_xuan_yechen'],
    ['Liú Chūnhuā', 'spk_liu_chunhua'],
    ['តួប្រុសពិសេស', 'spk_manual_female'],
    ['អ្នកដំណើរ', 'spk_unknown'],
  ];
  for (const [name, id] of namedCases) {
    assert.equal(speakerMod.isNonRecurringSpeakerRole(name, id), false, `FE should allow named character ${name}`);
    assert.equal(beIsNonRecurring(name, id), false, `BE should allow named character ${name}`);
  }
});

test('5. Instant voice switch (Sreymom -> Piseth -> Sreymom) updates audioFileName and never plays stale Piseth voice', async () => {
  const { audioSyncMod } = await loadFrontendModules();
  const helpersMod = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js')).href
  );

  const sreymomUrl = '/uploads/projects/s1/episodes/ep_89/audio/ep_ep_89_seg_14_km-KH-SreymomNeural_voice_42f6b4a4.mp3';
  const pisethUrl = '/uploads/projects/s1/episodes/ep_89/audio/ep_ep_89_seg_14_km-KH-PisethNeural_voice_3325b24f.mp3?t=1797315231698';

  // Even if a legacy segment on disk still has stale audioFileName pointing to Piseth while
  // voiceId + audioUrl + audioFile are already Sreymom, resolveSegmentAudioUrl must play Sreymom.
  const staleAudioFileNameSeg = {
    id: 14,
    voiceId: 'km-KH-SreymomNeural',
    khmerVoiceId: 'km-KH-SreymomNeural',
    voiceOverride: 'km-KH-SreymomNeural',
    audioUrl: sreymomUrl,
    audioFile: 'ep_ep_89_seg_14_km-KH-SreymomNeural_voice_42f6b4a4.mp3',
    audioFileName: 'ep_ep_89_seg_14_km-KH-PisethNeural_voice_3325b24f.mp3',
    audioFileMissing: false,
    voiceAudioVariants: {
      'km-KH-SreymomNeural': {
        voiceId: 'km-KH-SreymomNeural',
        audioUrl: sreymomUrl,
        audioFile: 'ep_ep_89_seg_14_km-KH-SreymomNeural_voice_42f6b4a4.mp3',
        provenanceVerified: true,
      },
      'km-KH-PisethNeural': {
        voiceId: 'km-KH-PisethNeural',
        audioUrl: pisethUrl,
        audioFile: 'ep_ep_89_seg_14_km-KH-PisethNeural_voice_3325b24f.mp3',
        provenanceVerified: true,
      },
    },
  };
  assert.equal(audioSyncMod.resolveSegmentAudioUrl(staleAudioFileNameSeg, 's1', 'ep_89'), sreymomUrl);

  // buildInstantHitSegment switching Piseth -> cached Sreymom must update audioFileName,
  // clear audioFileMissing, and attach a fresh cache-buster query param.
  const targetPisethSeg = {
    id: 14,
    startSec: 27.3,
    audioStartSec: 27.3,
    voiceId: 'km-KH-PisethNeural',
    audioUrl: pisethUrl,
    audioFile: 'ep_ep_89_seg_14_km-KH-PisethNeural_voice_3325b24f.mp3',
    audioFileName: 'ep_ep_89_seg_14_km-KH-PisethNeural_voice_3325b24f.mp3',
    audioFileMissing: false,
  };
  const { assignedFields } = helpersMod.buildAssignedVoiceFields(
    targetPisethSeg,
    'km-KH-SreymomNeural',
    1.25,
    pisethUrl,
    targetPisethSeg.audioFile,
    null
  );
  const instantSeg = helpersMod.buildInstantHitSegment(
    targetPisethSeg,
    assignedFields,
    staleAudioFileNameSeg.voiceAudioVariants['km-KH-SreymomNeural'],
    staleAudioFileNameSeg.voiceAudioVariants,
    'km-KH-SreymomNeural'
  );
  assert.equal(instantSeg.audioFileName, 'ep_ep_89_seg_14_km-KH-SreymomNeural_voice_42f6b4a4.mp3');
  assert.equal(instantSeg.audioFileMissing, false);
  assert.ok(instantSeg.audioUrl.includes('km-KH-SreymomNeural_voice_42f6b4a4.mp3?t='), 'Instant cache hit must refresh cache-buster');
  assert.ok(
    audioSyncMod.resolveSegmentAudioUrl(instantSeg, 's1', 'ep_89').includes('km-KH-SreymomNeural_voice_42f6b4a4.mp3'),
    'resolveSegmentAudioUrl must play Sreymom immediately after instant voice switch'
  );
});

test('6. Switching voice on standalone acknowledgment 是 (បាទ។ <-> ចាស។) auto-aligns Khmer text instead of failing TTS', async () => {
  const helpersMod = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js')).href
  );
  const genderUtilsMod = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/speakerGenderUtils.js')).href
  );
  const { validateKhmerAcknowledgment } = require('../utils/translationQuality');

  // Male clip "是" -> "បាទ។" switched to Female Sreymom -> auto-aligns to "ចាស។"
  const maleAckSeg = {
    id: 8,
    chineseText: '是',
    khmerText: 'បាទ។',
    khmer: 'បាទ។',
    khmerTranslatedText: 'បាទ។',
    voiceId: 'km-KH-PisethNeural',
    gender: 'male',
  };
  const { assignedFields: femaleFields } = helpersMod.buildAssignedVoiceFields(
    maleAckSeg,
    'km-KH-SreymomNeural',
    1.0,
    null,
    null,
    null
  );
  assert.equal(femaleFields.khmer, 'ចាស។');
  assert.equal(femaleFields.khmerText, 'ចាស។');
  assert.equal(femaleFields.khmerTranslatedText, 'ចាស។');
  assert.equal(validateKhmerAcknowledgment(femaleFields.khmer, '是', femaleFields).valid, true);

  // Female clip "好的!" -> "ចាស!" toggled to Male -> auto-aligns to "បាទ!" preserving punctuation
  const femaleAckSeg = {
    id: 9,
    chineseText: '好的',
    khmerText: 'ចាស!',
    khmer: 'ចាស!',
    voiceId: 'km-KH-SreymomNeural',
    gender: 'female',
  };
  const malePatch = genderUtilsMod.buildManualGenderTogglePatch(femaleAckSeg, 'male');
  assert.equal(malePatch.khmer, 'បាទ!');
  assert.equal(validateKhmerAcknowledgment(malePatch.khmer, '好的', malePatch).valid, true);

  // Normal dialogue containing បាទ/ចាស inside a sentence is never mutated
  const normalSeg = {
    id: 10,
    chineseText: '这两个词',
    khmerText: 'ពាក្យបាទ និងចាស។',
    khmer: 'ពាក្យបាទ និងចាស។',
    voiceId: 'km-KH-PisethNeural',
    gender: 'male',
  };
  const { assignedFields: normalFields } = helpersMod.buildAssignedVoiceFields(
    normalSeg,
    'km-KH-SreymomNeural',
    1.0,
    null,
    null,
    null
  );
  assert.equal(normalFields.khmer, undefined);
});

test('7. saveSeriesList localStorage compaction preserves Video, Script, Voice, and Demucs readiness for inactive episodes', async () => {
  const { storageMod } = await loadFrontendModules();
  const routeHelpers = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js')).href
  );

  const lsMap = new Map();
  const prevLocalStorage = global.localStorage;
  global.localStorage = {
    get length() { return lsMap.size; },
    getItem(k) { return lsMap.has(k) ? lsMap.get(k) : null; },
    setItem(k, v) { lsMap.set(k, String(v)); },
    removeItem(k) { lsMap.delete(k); },
    key(i) { return [...lsMap.keys()][i] ?? null; },
  };
  try {
    storageMod.setActiveSeriesId('series_export_test');
    storageMod.setActiveEpisodeId('ep_114');

    const hydratedInactiveEp85 = {
      id: 'ep_85',
      episodeNumber: 85,
      title: 'EP85',
      status: 'voicing',
      duration: 61,
      hasVideo: true,
      video: { width: 1920, height: 1080 },
      audioGenerated: true,
      hasAudio: true,
      audioOutdated: false,
      autoFitted: true,
      isDemucsDone: true,
      hasDemucs: true,
      separationPreset: 'turbo',
      separationPresetsReady: ['turbo'],
      bgmAudioUrl: '/uploads/projects/series_export_test/episodes/ep_85/demucs/no_vocals.wav',
      scriptData: {
        mode: 'dialogue',
        totalSegments: 2,
        updatedAt: 1700000000000,
        segments: [
          { id: 1, khmerText: 'សួស្តី', voiceId: 'km-KH-PisethNeural', audioUrl: '/uploads/a.mp3', ttsStatus: 'ready' },
          { id: 2, khmerText: 'ចាស', voiceId: 'km-KH-SreymomNeural', audioUrl: '/uploads/b.mp3', ttsStatus: 'ready' },
        ],
      },
    };
    const summaryEp103 = {
      id: 'ep_103',
      episodeNumber: 103,
      title: 'EP103',
      status: 'voicing',
      duration: 58,
      hasVideo: true,
      video: { width: 1920, height: 1080 },
      audioGenerated: true,
      hasAudio: true,
      isDemucsDone: true,
      hasDemucs: true,
      separationPreset: 'turbo',
      separationPresetsReady: ['turbo'],
      isSummary: true,
      summaryStats: { n: 28, tb: 0, vb: 0, b: 0, av: 1, ar: 1, vr: 28, sc: 28, vm: 0, af: 1 },
      scriptData: { totalSegments: 28, updatedAt: 1700000000000 },
    };
    const activeEp114 = {
      ...hydratedInactiveEp85,
      id: 'ep_114',
      episodeNumber: 114,
      title: 'EP114',
    };

    storageMod.saveSeriesList([{
      id: 'series_export_test',
      title: 'Export Test Series',
      episodes: [hydratedInactiveEp85, summaryEp103, activeEp114],
    }]);

    // Read raw persisted localStorage JSON directly (simulating reload/reopen of Export Studio)
    const rawSaved = JSON.parse(lsMap.get(storageMod.STORAGE_SERIES_LIST_KEY));
    const savedEp85 = rawSaved[0].episodes.find((e) => e.id === 'ep_85');
    const savedEp103 = rawSaved[0].episodes.find((e) => e.id === 'ep_103');
    const savedEp114 = rawSaved[0].episodes.find((e) => e.id === 'ep_114');

    for (const [label, ep] of [['ep_85', savedEp85], ['ep_103', savedEp103], ['ep_114', savedEp114]]) {
      assert.equal(ep.hasVideo, true, `${label} must keep hasVideo=true after localStorage save`);
      assert.equal(routeHelpers.checkEpisodeHasScript(ep), true, `${label} must report Script ✓ after localStorage save`);
      assert.equal(routeHelpers.checkEpisodeHasAudioReady(ep), true, `${label} must report Voice ✓ after localStorage save`);
      assert.equal(routeHelpers.checkEpisodeHasDemucsReady(ep), true, `${label} must report Demucs ✓ after localStorage save`);
    }
    assert.equal(Array.isArray(savedEp85.scriptData?.segments), false, 'Offloaded inactive episode must NOT store empty segments: []');
    assert.equal(savedEp85.isSummary, true, 'Offloaded inactive episode must be marked isSummary=true with summaryStats');
  } finally {
    if (prevLocalStorage === undefined) delete global.localStorage;
    else global.localStorage = prevLocalStorage;
  }
});

test('8. batchExportService imports Node crypto and reports real worker errors as failed instead of cancelled', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(path.resolve(__dirname, '../services/batchExportService.js'), 'utf8');
  assert.match(src, /const crypto = require\(["'](?:node:)?crypto["']\);/, 'batchExportService must explicitly require Node crypto (globalThis.crypto lacks createHash in Node 24)');
  assert.match(src, /workerFailureAbort = true/, 'batchExportService must mark workerFailureAbort before aborting sibling workers');
  assert.match(src, /if \(!workerFailureAbort && \(err\?\.name === "AbortError" \|\| signal\.aborted\)\)/, 'batchExportService must not swallow worker errors as user cancellation');
});
