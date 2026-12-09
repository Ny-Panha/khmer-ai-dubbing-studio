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
        { id: 31, khmer: 'សាកល្បង', startSec: 8, endSec: 10 },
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

  it('rejects a plain 1x cache variant for a clip requiring Auto-Fit', async () => {
    const { isVerifiedVoiceVariantHit } = await import(
      pathToFileURL(path.join(rootDir, 'frontend/src/utils/voiceCacheUtils.js')).href
    );
    const voiceId = 'km-KH-SreymomNeural';
    const variant = {
      provenanceVerified: true,
      voiceId,
      actualVoiceId: voiceId,
      audioUrl: '/plain-SreymomNeural.mp3',
      text: 'សាកល្បង',
      speed: 'normal',
      appliedSpeed: 1,
      autoStretch: false,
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
    }), false);
    assert.equal(isVerifiedVoiceVariantHit({
      ...variant,
      autoStretch: true,
      audioStartSec: 8,
      audioEndSec: 9.64,
    }, {
      targetVoiceId: voiceId,
      currentText: 'សាកល្បង',
      speed: 'normal',
      autoStretch: true,
      slotEndSec: 10,
    }), true);
    assert.equal(isVerifiedVoiceVariantHit({
      ...variant,
      autoStretch: true,
      audioStartSec: 8,
      audioEndSec: 10.1,
    }, {
      targetVoiceId: voiceId,
      currentText: 'សាកល្បង',
      speed: 'normal',
      autoStretch: true,
      slotEndSec: 10,
    }), false);
  });
});
