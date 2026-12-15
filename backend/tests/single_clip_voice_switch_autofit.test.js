const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '../..');

describe('Auto-Fit metadata during single-clip voice switching', () => {
  it('uses Auto-Fit for fitted clips and preserves explicit manual speed', async () => {
    const {
      isSegmentAutoFitted,
      resolveVoiceSwitchSynthesisSettings,
    } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/voiceSwitchMetadata.js')).href
    );

    assert.equal(isSegmentAutoFitted({ userCustomSpeed: false, appliedSpeed: 1.18 }), true);
    assert.equal(isSegmentAutoFitted({ userCustomSpeed: true, speed: 1.18, appliedSpeed: 1.18 }), false);
    assert.deepEqual(
      resolveVoiceSwitchSynthesisSettings(
        { userCustomSpeed: false, appliedSpeed: 1.18 },
        { speed: 1.05, maxSpeed: 1.35 }
      ),
      {
        activeSpeed: 'normal',
        wasAutoFitted: true,
        isManualSpeed: false,
        maxAutoFitSpeed: 1.35,
      }
    );
    assert.deepEqual(
      resolveVoiceSwitchSynthesisSettings(
        { userCustomSpeed: true, speed: 1.12, appliedSpeed: 1.12 },
        { speed: 'normal' }
      ),
      {
        activeSpeed: 1.12,
        wasAutoFitted: false,
        isManualSpeed: true,
        maxAutoFitSpeed: 1.35,
      }
    );
  });

  it('forwards Auto-Fit options and the clip slot bounds to the TTS request', async () => {
    const { generateSingleSegmentAudio } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/services/api/audioApi.js')).href
    );
    const originalFetch = global.fetch;
    const requestBodies = [];
    global.fetch = async (_url, options) => {
      requestBodies.push(JSON.parse(options.body));
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ segment: { audioUrl: '/fitted.mp3' } }),
      };
    };

    try {
      await generateSingleSegmentAudio(
        { id: 31, khmer: 'សាកល្បង', startSec: 8, endSec: 10, availableSlotDuration: 2.73 },
        {
          speed: 'normal',
          userCustomSpeed: false,
          autoStretch: true,
          maxSpeed: 1.35,
          voiceId: 'km-KH-SreymomNeural',
          maxAttempts: 1,
        }
      );
      await generateSingleSegmentAudio(
        { id: 32, khmer: 'សាកល្បង', startSec: 10, endSec: 12 },
        {
          speed: 1.12,
          userCustomSpeed: true,
          autoStretch: false,
          voiceId: 'km-KH-SreymomNeural',
          maxAttempts: 1,
        }
      );
    } finally {
      global.fetch = originalFetch;
    }

    assert.equal(requestBodies[0].autoStretch, true);
    assert.equal(requestBodies[0].maxSpeed, 1.35);
    assert.equal(requestBodies[0].segment.startSec, 8);
    assert.equal(requestBodies[0].segment.endSec, 10);
    assert.equal(requestBodies[0].segment.availableSlotDuration, 2.73);
    assert.equal(requestBodies[1].speed, 1.12);
    assert.equal(requestBodies[1].userCustomSpeed, true);
    assert.equal(requestBodies[1].autoStretch, false);
    assert.equal(requestBodies[1].segment.startSec, 10);
    assert.equal(requestBodies[1].segment.endSec, 12);
  });

  it('commits regenerated fit speed and timing instead of stale Auto-Fit values', async () => {
    const { resolveCommittedVoiceAudioMetadata } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/voiceSwitchMetadata.js')).href
    );
    const committed = resolveCommittedVoiceAudioMetadata({
      targetSeg: {
        audioEndSec: 10,
        speed: 'normal',
        appliedSpeed: 1.18,
        audioFileSpeed: 1,
        autoFitted: true,
        userCustomSpeed: false,
        audioTrimmed: false,
      },
      regenerated: {
        speed: 'normal',
        userCustomSpeed: false,
        appliedSpeed: 1.22,
        audioFileSpeed: 1.22,
        audioEndSec: 9.64,
      },
      activeSpeed: 'normal',
      wasAutoFitted: true,
      committedAudioStartSec: 8,
      committedDurationSec: 1.64,
    });

    assert.equal(committed.speed, 'normal');
    assert.equal(committed.appliedSpeed, 1.22);
    assert.equal(committed.audioFileSpeed, 1.22);
    assert.equal(committed.autoFitted, true);
    assert.equal(committed.autoStretched, true);
    assert.equal(committed.audioEndSec, 9.64);
    assert.equal(committed.autoStretch, true);
    assert.equal(committed.audioStartSec, 8);
    assert.ok(committed.audioEndSec <= 10, 'Regenerated audio must remain within the clip slot');

    const naturallyFitting = resolveCommittedVoiceAudioMetadata({
      targetSeg: { autoFitted: true, userCustomSpeed: false },
      regenerated: {
        appliedSpeed: 1,
        audioFileSpeed: 1,
        autoStretch: true,
        autoFitted: false,
        autoStretched: false,
      },
      activeSpeed: 'normal',
      wasAutoFitted: true,
      committedAudioStartSec: 8,
      committedDurationSec: 1.8,
    });
    assert.equal(naturallyFitting.autoFitted, false, 'A new 1x result must clear stale Auto-Fit metadata');
    assert.equal(naturallyFitting.autoStretched, false);
  });

  it('accepts a slightly overflowing cached Auto-Fit variant and rejects a severely overflowing plain 1x variant', async () => {
    const { isAlreadyVerifiedSameVoice: _isAlreadyVerifiedSameVoice, isVerifiedVoiceVariantHit } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/utils/voiceCacheUtils.js')).href
    );
    const voiceId = 'km-KH-SreymomNeural';
    const variant = {
      provenanceVerified: true,
      voiceId,
      actualVoiceId: voiceId,
      audioUrl: '/cached-SreymomNeural.mp3',
      text: 'សាកល្បង',
      speed: 'normal',
      appliedSpeed: 1.11,
      autoStretch: true,
      audioStartSec: 8,
      audioEndSec: 10.2,
      audioDurationSec: 2.2,
      pitch: '+0Hz',
      deliveryType: 'out_loud',
      audioEffect: 'none',
      effectConfigKey: 'clean',
    };

    assert.equal(isVerifiedVoiceVariantHit(variant, {
      targetVoiceId: voiceId,
      currentText: 'សាកល្បង',
      speed: 'normal',
      autoStretch: true,
      slotStartSec: 8,
      slotEndSec: 10,
    }), true, 'An already-fitted cache entry can exceed the slot by 0.2s');

    assert.equal(isVerifiedVoiceVariantHit({
      ...variant,
      appliedSpeed: 1,
      audioFileSpeed: 1,
      autoStretch: false,
      autoFitted: false,
      autoStretched: false,
      audioEndSec: 10.4,
      audioDurationSec: 2.4,
    }, {
      targetVoiceId: voiceId,
      currentText: 'សាកល្បង',
      speed: 'normal',
      autoStretch: true,
      slotStartSec: 8,
      slotEndSec: 10,
    }), true, 'An older 1x cache entry within the 0.4s duration tolerance is reusable');

    assert.equal(isVerifiedVoiceVariantHit({
      ...variant,
      appliedSpeed: 1,
      audioFileSpeed: 1,
      autoStretch: false,
      autoFitted: false,
      autoStretched: false,
      audioEndSec: 10.5,
      audioDurationSec: 2.5,
    }, {
      targetVoiceId: voiceId,
      currentText: 'សាកល្បង',
      speed: 'normal',
      autoStretch: true,
      slotStartSec: 8,
      slotEndSec: 10,
    }), true, 'An exact 0.5s overrun is not considered severe overflow');

    assert.equal(isVerifiedVoiceVariantHit({
      ...variant,
      appliedSpeed: 1,
      audioFileSpeed: 1,
      autoStretch: false,
      autoFitted: false,
      autoStretched: false,
      audioStartSec: 8,
      audioEndSec: 11.5,
      audioDurationSec: 3.5,
    }, {
      targetVoiceId: voiceId,
      currentText: 'សាកល្បង',
      speed: 'normal',
      autoStretch: true,
      slotStartSec: 8,
      slotEndSec: 10,
    }), false, 'An unstretched 1x clip with a 1.5s overrun must be regenerated');
  });

  it('uses the rendered Auto-Fit window for voice synthesis and preserves its shifted start', async () => {
    const { resolveAutoFitVoiceSwitchWindow } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/voiceSwitchHelpers.js')).href
    );
    const { resolvePreservedAudioStart } = require(
      path.join(rootDir, 'backend/services/ttsService.js')
    );
    const segments = [
      { id: 16, startSec: 49.9, audioStartSec: 49.9, audioEndSec: 50.3, audioUrl: '/16.mp3' },
      {
        id: 17,
        startSec: 50.84,
        endSec: 52.6,
        audioStartSec: 50.386,
        audioEndSec: 52.998,
        appliedSpeed: 1.13,
        audioUrl: '/17.mp3',
      },
      { id: 18, startSec: 53.118, audioStartSec: 53.118, audioUrl: '/18.mp3' },
    ];

    assert.deepEqual(resolveAutoFitVoiceSwitchWindow(segments, 1), {
      startSec: 50.386,
      endSec: 53.118,
      availableSlotDuration: 2.732,
    });
    assert.equal(resolveAutoFitVoiceSwitchWindow([{ ...segments[1], userCustomSpeed: true }], 0), null);
    assert.equal(resolvePreservedAudioStart(segments[1], true, 50.84), 50.386);
    assert.equal(resolvePreservedAudioStart({ ...segments[1], userCustomSpeed: true }, true, 50.84), 50.84);
    assert.equal(
      resolvePreservedAudioStart({ ...segments[1], userCustomSpeed: true }, true, 50.84, true),
      50.386,
      'Voice switch must never jump a placed clip horizontally back to rawStartSec even when userCustomSpeed is true'
    );
  });

  it('restores Auto-Fit metadata and bounds on an instant cached voice switch', async () => {
    const { buildInstantHitSegment } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js')).href
    );
    const fittedSegment = {
      id: 17,
      startSec: 50.84,
      endSec: 52.6,
      audioStartSec: 50.386,
      audioEndSec: 52.998,
      appliedSpeed: 1.13,
      userCustomSpeed: false,
    };
    const cachedVariant = {
      audioUrl: '/cached.mp3',
      audioDurationSec: 2.612,
      audioStartSec: 50.386,
      audioEndSec: 52.998,
      finalAudioDuration: 2.612,
      speed: 1.13,
      appliedSpeed: 1.13,
      audioFileSpeed: 1,
      autoStretch: true,
      autoFitted: true,
      autoStretched: true,
    };
    const committed = buildInstantHitSegment(
      fittedSegment,
      { voiceId: 'km-KH-PisethNeural' },
      cachedVariant,
      { 'km-KH-PisethNeural': cachedVariant },
      'km-KH-PisethNeural'
    );

    assert.equal(committed.autoStretch, true);
    assert.equal(committed.appliedSpeed, 1.13);
    assert.equal(committed.audioStartSec, 50.386);
    assert.equal(committed.audioEndSec, 52.998);
  });

  it('persists voice-switch Auto-Fit metadata fields through reload patches', () => {
    const fs = require('node:fs');
    const hookSource = fs.readFileSync(
      path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js'),
      'utf8'
    );
    for (const field of [
      'appliedSpeed',
      'audioFileSpeed',
      'baseAudioDurationSec',
      'autoStretch',
      'autoFitted',
      'autoStretched',
      'trackRow',
      'audioOverrun',
    ]) {
      assert.ok(hookSource.includes(field), `Voice-switch reload patch must preserve ${field}`);
    }
  });

  it('treats a verified same-voice segment as ready after reload when textStatus is missing', async () => {
    const { isAlreadyVerifiedSameVoice } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/utils/voiceCacheUtils.js')).href
    );
    const voiceId = 'km-KH-PisethNeural';
    const reloadedSegment = {
      voiceId,
      actualVoiceId: voiceId,
      audioUrl: '/cached-PisethNeural.mp3',
      ttsStatus: 'ready',
      audioOutdated: false,
    };

    assert.equal(isAlreadyVerifiedSameVoice(reloadedSegment, voiceId, voiceId), true);
    assert.equal(isAlreadyVerifiedSameVoice({
      ...reloadedSegment,
      ttsStatus: undefined,
    }, voiceId, voiceId), true, 'Verified audio with missing textStatus remains ready');
    assert.equal(isAlreadyVerifiedSameVoice({
      ...reloadedSegment,
      audioOutdated: true,
    }, voiceId, voiceId), false);
    assert.equal(isAlreadyVerifiedSameVoice(reloadedSegment, voiceId, 'km-KH-SreymomNeural'), false);
  });

  it('preserves fitted clip bounds (no collision expansion) on #33 when backend caps atempo at 1.20x', async () => {
    const { preserveFittedClipSlotBounds } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/voiceSwitchMetadata.js')).href
    );
    const seg33Overflow = {
      id: 33,
      startSec: 73.33,
      endSec: 74.66,
      audioStartSec: 73.33,
      audioEndSec: 75.36,
      audioDurationSec: 2.029,
      naturalAudioDuration: 2.435,
      baseAudioDurationSec: 2.435,
      appliedSpeed: 1.2,
      audioFileSpeed: 1.2,
      userCustomSpeed: false,
      autoFitted: true,
      autoStretch: true,
    };
    const fitWindow = { startSec: 73.33, endSec: 75.37, availableSlotDuration: 2.04 };
    const preserved = preserveFittedClipSlotBounds(seg33Overflow, fitWindow, true);
    assert.ok(preserved.audioEndSec <= 75.25, `Expected #33 audioEndSec <= 75.25 (before #34 @ 75.37), got ${preserved.audioEndSec}`);
    assert.equal(preserved.appliedSpeed, 1.27);
    assert.equal(preserved.autoFitted, true);

    // EP 1 Clip #59 (1.50x Auto-Fit, #60 starts @ 149.175) must NOT clamp to 1.20x or overflow #60
    const seg59Overflow = {
      id: 59,
      startSec: 146.877,
      endSec: 148.485,
      audioStartSec: 147.622,
      audioEndSec: 149.48,
      audioDurationSec: 1.855,
      naturalAudioDuration: 2.226,
      baseAudioDurationSec: 2.226,
      appliedSpeed: 1.2,
      audioFileSpeed: 1.2,
      userCustomSpeed: false,
      autoFitted: true,
      autoStretch: true,
    };
    const fitWindow59 = { startSec: 147.622, endSec: 149.175, availableSlotDuration: 1.553 };
    const preserved59 = preserveFittedClipSlotBounds(seg59Overflow, fitWindow59, true);
    assert.ok(preserved59.audioEndSec <= 149.11, `Expected #59 audioEndSec <= 149.11 (before #60 @ 149.175), got ${preserved59.audioEndSec}`);
    assert.equal(preserved59.appliedSpeed, 1.5);
    assert.equal(preserved59.autoFitted, true);
  });

  it('keeps Auto-Fit active by default on voice switch even when previous voice was 1.00x and has a trailing Gap', async () => {
    const { resolveAutoFitVoiceSwitchWindow } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/voiceSwitchHelpers.js')).href
    );
    const { preserveFittedClipSlotBounds } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/voiceSwitchMetadata.js')).href
    );

    // Clip #74: 02:42.0 -> 02:43.8 (1.8s slot), followed by 1.2s Gap, then #75 at 02:45.0.
    // Previously Male (Piseth) fit at 1.00x (so autoFitted was false, appliedSpeed 1.0).
    const segments = [
      {
        id: 74,
        startSec: 162.0,
        endSec: 163.8,
        audioStartSec: 162.0,
        audioEndSec: 163.75,
        appliedSpeed: 1,
        autoFitted: false,
        userCustomSpeed: false,
      },
      {
        id: 75,
        startSec: 165.0,
        endSec: 167.0,
        audioStartSec: 165.0,
        audioEndSec: 167.0,
      },
    ];

    const fitWindow = resolveAutoFitVoiceSwitchWindow(segments, 0, { allowDefaultAutoFit: true });
    assert.deepEqual(fitWindow, {
      startSec: 162.0,
      endSec: 165.0,
      targetEndSec: 163.8,
      availableSlotDuration: 1.8,
    });

    // Switching to slower Female (Sreymom) yields 2.6s at 1.0x -> must auto-fit to 163.8 instead of spilling +0.8s into Gap!
    const rawSreymom = {
      id: 74,
      startSec: 162.0,
      endSec: 163.8,
      audioStartSec: 162.0,
      audioEndSec: 164.6,
      audioDurationSec: 2.6,
      naturalAudioDuration: 2.6,
      baseAudioDurationSec: 2.6,
      appliedSpeed: 1,
      audioFileSpeed: 1,
      userCustomSpeed: false,
    };
    const fitted = preserveFittedClipSlotBounds(rawSreymom, fitWindow, true);
    assert.ok(fitted.audioEndSec <= 163.81, `Expected #74 to stay within slot <= 163.8s, got ${fitted.audioEndSec}`);
    assert.equal(fitted.appliedSpeed, 1.45);
    assert.equal(fitted.autoFitted, true);
    assert.equal(fitted.autoStretch, true);

    // Explicit manual speed must still opt out of default Auto-Fit
    const manualWindow = resolveAutoFitVoiceSwitchWindow(
      [{ ...segments[0], userCustomSpeed: true }, segments[1]],
      0,
      { allowDefaultAutoFit: true }
    );
    assert.equal(manualWindow, null);
  });

  it('skips empty textKh/textZh when reading repaired segments so voice switch hits VoiceBank instead of Non-regen', async () => {
    const {
      getSegmentKhmerText: feGetKhmer,
      getSegmentChineseText: feGetChinese,
    } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/utils/canonicalSchemas.js')).href
    );
    const {
      getSegmentKhmerText: beGetKhmer,
      getSegmentChineseText: beGetChinese,
    } = require(path.join(rootDir, 'backend/models/segmentModel.js'));

    const repairedSeg = {
      id: 15,
      textZh: '',
      chineseText: '校花对林川也太好了',
      textKh: '',
      khmerText: 'បវរកញ្ញាថ្នាក់យើងល្អចំពោះ Lin Chuan ខ្លាំងណាស់។',
      khmerTranslatedText: 'បវរកញ្ញាថ្នាក់យើងល្អចំពោះ Lin Chuan ខ្លាំងណាស់។',
    };

    assert.equal(feGetKhmer(repairedSeg), repairedSeg.khmerText);
    assert.equal(beGetKhmer(repairedSeg), repairedSeg.khmerText);
    assert.equal(feGetChinese(repairedSeg), repairedSeg.chineseText);
    assert.equal(beGetChinese(repairedSeg), repairedSeg.chineseText);

    const fs = require('node:fs');
    const repairSrc = fs.readFileSync(
      path.join(rootDir, 'backend/services/repairBrokenService.js'),
      'utf8'
    );
    assert.match(repairSrc, /textKh:\s*cleanKhmer/);
  });
});
