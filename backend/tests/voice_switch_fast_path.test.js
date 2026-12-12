const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '../..');

describe('Single-Segment Voice Switch Fast Path & Honest Generating Status', () => {
  it('1. useAudioDubbing.handleUpdateSegmentVoice avoids full-episode sync-audio and full-series /sync contention while showing honest generating status', () => {
    const hookSrc = (
      fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js'), 'utf8') +
      '\n' +
      fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useDeliveryToggle.js'), 'utf8')
    ).replace(/\r\n/g, '\n');
    const fnStart = hookSrc.indexOf('const handleUpdateSegmentVoice = async');
    assert.ok(fnStart > 0, 'handleUpdateSegmentVoice must exist');
    const fnEnd = hookSrc.indexOf('// 1-Click', fnStart);
    assert.ok(fnEnd > fnStart, 'handleUpdateSegmentVoice end marker must exist');
    const fnBody = hookSrc.slice(fnStart, fnEnd);

    assert.ok(fnBody.includes('suppressNextBackendSync('), 'Must suppress redundant full-series /sync during single-segment voice switch');
    assert.ok(
      fnBody.includes("textStatus: 'generating'") &&
      fnBody.includes('isVoiceSwitching: true') &&
      fnBody.includes('audioOutdated: true') &&
      fnBody.includes('previousAudioUrl'),
      'Must preserve previous audioUrl for waveform safety while marking textStatus=generating, isVoiceSwitching=true, and audioOutdated=true'
    );
    assert.ok(fnBody.includes("textStatus: 'ready'"), 'Must mark textStatus=ready only when new voice audio resolves');
    assert.ok(fnBody.includes('skipPeerDiskScan: true'), 'Must pass skipPeerDiskScan to avoid pre-TTS 17MB series.json disk read');
    assert.ok(fnBody.includes('speakerUpdate:'), 'Must forward speakerUpdate so backend persists manual assignment atomically');
    assert.ok(!fnBody.includes('syncTimelineAudioApi('), 'Must NOT fire 7-10s full-episode syncTimelineAudioApi on single-segment voice switch');
  });

  it('1b. TimelineTracksCanvas renders honest generating status indicator while keeping waveform visible', () => {
    const canvasSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(canvasSrc.includes("const isGeneratingVoice = seg.textStatus === 'generating'"), 'Timeline clip must read generating state from seg.textStatus');
    assert.ok(canvasSrc.includes("កំពុងបង្កើត...") && canvasSrc.includes('data-voice-generating'), 'Timeline clip must expose honest generating indicator while waveform stays rendered');
  });

  it('2. Backend /api/generate-audio honors skipPeerDiskScan, persists speakerUpdate, and unlinks stale master narration', () => {
    const routeSrc = (
      fs.readFileSync(path.join(rootDir, 'backend/routes/audio/ttsSingleSegmentHelpers.js'), 'utf8') +
      '\n' +
      fs.readFileSync(path.join(rootDir, 'backend/routes/audio/ttsSingleSegmentHandler.js'), 'utf8')
    ).replace(/\r\n/g, '\n');
    assert.ok(routeSrc.includes('if (req.body.skipPeerDiskScan)'), 'Route must support skipPeerDiskScan fast path');
    assert.ok(routeSrc.includes('req.body.speakerUpdate'), 'Route must persist speakerUpdate atomically in series.json');
    assert.ok(routeSrc.includes('staleMasterPath') && routeSrc.includes('fs.promises.unlink(staleMasterPath)'), 'Route must invalidate stale master narration asynchronously');
  });

  it('3. App.jsx invalidateRenderedPreview skips synchronous save/sync when no rendered video exists', () => {
    const appSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/App.jsx'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(appSrc.includes('if (isActiveEp && !hasActiveRendered)'), 'invalidateRenderedPreview must short-circuit when active episode has no renderedVideo');
  });

  it('4. ClipInspectorPanel renders honest Generating badge during voice switch (never false Audio Ready)', () => {
    const panelSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/components/voice/ClipInspectorPanel.jsx'), 'utf8').replace(/\r\n/g, '\n');
    const settingsSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/components/voice/VoiceSettings.jsx'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(panelSrc.includes(') : isGenerating ? ('), 'Badge must use the selected segment generating state');
    assert.ok(panelSrc.includes('កំពុងបង្កើតសំឡេង... (Generating)'), 'Badge must display honest Generating text while waiting');
    assert.ok(!panelSrc.includes('switchingVoiceTarget'), 'A switch on one clip must not lock voice buttons on another clip');
    const voiceButtonsStart = panelSrc.indexOf('data-testid="voice-switch-male-btn"');
    const voiceButtonsEnd = panelSrc.indexOf('/* Clean 2-Column Mute Toggles', voiceButtonsStart);
    const voiceButtons = panelSrc.slice(voiceButtonsStart, voiceButtonsEnd);
    assert.ok(!voiceButtons.includes('disabled={isNonSpeech}'), 'Voice assignment must stay selectable for non-speech cues');
    assert.equal((voiceButtons.match(/!isNonSpeech/g) || []).length, 2, 'Non-speech cues must update assignment without starting TTS');
    assert.ok(!voiceButtons.includes('if (isPisethActive'), 'Selected-state styling must not suppress a corrective voice assignment');
    assert.ok(!voiceButtons.includes('if (isSreymomActive'), 'Selected-state styling must not suppress a corrective voice assignment');
    assert.ok(settingsSrc.indexOf('function playSegmentAudio(') > settingsSrc.indexOf('const handleClipVoiceChange'), 'playSegmentAudio must be hoisted so the voice handler dependency cannot hit the temporal dead zone');
    const handlerStart = settingsSrc.indexOf('const handleClipVoiceChange = useCallback');
    const handlerEnd = settingsSrc.indexOf('const handleClipSpeedChange', handlerStart);
    const handler = settingsSrc.slice(handlerStart, handlerEnd);
    assert.ok(handler.includes('setRegenStatusMap((prev) => ({ ...prev, [segKey]'), 'Voice switch progress must be tracked by segment key');
    assert.ok(handler.includes('onUpdateSegmentVoice(segIdOrIndex, newVoiceId, autoRegen, effectiveIndex)'), 'Clip voice handler must honor whether TTS is appropriate for the segment');
    assert.ok(!handler.includes('setRegeneratingId('), 'Voice switching must not use a global generating lock');
  });

  it('5. Exact verified voice variants bypass synthesis and return before the backend call', async () => {
    const { isVerifiedVoiceVariantHit } = await import('../../frontend/src/utils/voiceCacheUtils.js');
    const hookSrc = (
      fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js'), 'utf8') +
      '\n' +
      fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useDeliveryToggle.js'), 'utf8')
    ).replace(/\r\n/g, '\n');
    const fnStart = hookSrc.indexOf('const handleUpdateSegmentVoice = async');
    const cacheStart = hookSrc.indexOf('const cachedVariant = existingVariants[newVoiceId]', fnStart);
    const cacheReturn = hookSrc.indexOf('return instantSeg;', cacheStart);
    const backendCall = hookSrc.indexOf('const regenerated = await retryEditedClipTts(', cacheStart);
    const variant = {
      voiceId: 'km-KH-PisethNeural',
      actualVoiceId: 'km-KH-PisethNeural',
      audioUrl: '/uploads/seg_112_Piseth.mp3',
      audioFile: 'seg_112_Piseth.mp3',
      speed: 'normal',
      pitch: '+0Hz',
      deliveryType: 'out_loud',
      audioEffect: 'none',
      effectConfigKey: 'clean',
      text: 'អត្ថបទសាកល្បង',
      provenanceVerified: true,
    };

    assert.equal(isVerifiedVoiceVariantHit(variant, {
      targetVoiceId: 'km-KH-PisethNeural',
      currentText: 'អត្ថបទសាកល្បង',
      speed: 'normal',
      pitch: '+0Hz',
      deliveryType: 'out_loud',
      audioEffect: 'none',
      effectConfig: null,
    }), true);
    assert.ok(cacheStart >= 0 && cacheReturn > cacheStart, 'A verified local variant must take the instant update branch');
    assert.ok(backendCall > cacheReturn, 'The backend synthesis path must remain after the local-cache return');
    assert.doesNotMatch(hookSrc.slice(cacheStart, cacheReturn), /generateSingleSegmentAudio/);
  });

  it('6. Stale same-segment voice requests are aborted while the prior audio remains schedulable', () => {
    const hookSrc = (
      fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js'), 'utf8') +
      '\n' +
      fs.readFileSync(path.join(rootDir, 'frontend/src/hooks/audio-dubbing/useDeliveryToggle.js'), 'utf8')
    ).replace(/\r\n/g, '\n');
    const voiceStart = hookSrc.indexOf('const handleUpdateSegmentVoice = async');
    const voiceEnd = hookSrc.indexOf('// 1-Click', voiceStart);
    const voiceBody = hookSrc.slice(voiceStart, voiceEnd);
    const schedulerSrc = fs.readFileSync(path.join(rootDir, 'frontend/src/utils/webAudioScheduler.js'), 'utf8').replace(/\r\n/g, '\n');

    assert.ok(voiceBody.includes('segmentVoiceAbortRef.current[segKey]?.abort()'), 'A newer switch must cancel the prior request for that segment');
    assert.ok(voiceBody.includes('signal: voiceSwitchController?.signal'), 'The abort signal must reach the TTS API');
    assert.ok(voiceBody.includes('previousAudioUrl'), 'The existing clip audio must remain available while synthesis runs');
    assert.ok(voiceBody.includes('isVoiceSwitching: true'), 'Only the switched segment should show generating state');
    assert.ok(
      schedulerSrc.includes('resolveSegmentAudioUrl(seg') || schedulerSrc.includes('const sUrl = seg.audioUrl'),
      'The timeline scheduler must continue scheduling preserved segment audio'
    );
    assert.ok(
      schedulerSrc.includes('isSegmentAudioOutdated(seg)') && !schedulerSrc.includes('episode.audioOutdated'),
      'Only individually outdated/switching segments should be skipped; episode-level master invalidation must not mute healthy segments'
    );
  });
});
