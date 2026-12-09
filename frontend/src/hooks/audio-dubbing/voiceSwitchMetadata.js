export function isSegmentAutoFitted(segment) {
  return Boolean(
    segment &&
    !segment.userCustomSpeed &&
    (
      segment.autoFitted ||
      segment.autoStretched ||
      Number(segment.appliedSpeed || segment.audioFileSpeed || 1) > 1.001
    )
  );
}

export function resolveVoiceSwitchSynthesisSettings(targetSeg, voiceSettings = {}) {
  const wasAutoFitted = isSegmentAutoFitted(targetSeg);
  const isManualSpeed = Boolean(targetSeg.userCustomSpeed);
  return {
    activeSpeed: isManualSpeed
      ? targetSeg.speed
      : (wasAutoFitted ? 'normal' : (voiceSettings.speed || 'normal')),
    wasAutoFitted,
    isManualSpeed,
    maxAutoFitSpeed: voiceSettings.maxSpeed || 1.35,
  };
}

export function resolveCommittedVoiceAudioMetadata({
  targetSeg,
  regenerated,
  activeSpeed,
  wasAutoFitted,
  committedAudioStartSec,
  committedDurationSec,
}) {
  const appliedSpeed = regenerated.appliedSpeed ?? activeSpeed;
  const numericAppliedSpeed = Number(appliedSpeed);
  const autoStretch = wasAutoFitted || regenerated.autoStretch === true;
  const appliedAutoFit = autoStretch && Number.isFinite(numericAppliedSpeed) && numericAppliedSpeed > 1.001;
  const autoFitted = regenerated.autoFitted ?? appliedAutoFit;
  const autoStretched = regenerated.autoStretched ?? appliedAutoFit;
  const speed = regenerated.speed ?? activeSpeed;
  const audioFileSpeed = regenerated.audioFileSpeed ?? appliedSpeed;
  const hasRegeneratedEnd = regenerated.audioEndSec !== undefined &&
    regenerated.audioEndSec !== null &&
    regenerated.audioEndSec !== '' &&
    Number.isFinite(Number(regenerated.audioEndSec));
  const audioEndSec = (targetSeg.audioTrimmed || targetSeg.userTrimmed) && typeof targetSeg.audioEndSec === 'number'
    ? targetSeg.audioEndSec
    : (hasRegeneratedEnd
      ? Number(regenerated.audioEndSec)
      : parseFloat((committedAudioStartSec + committedDurationSec).toFixed(2)));

  return {
    speed,
    userCustomSpeed: Boolean(regenerated.userCustomSpeed ?? targetSeg.userCustomSpeed),
    appliedSpeed,
    audioFileSpeed,
    autoStretch,
    autoFitted,
    autoStretched,
    audioStartSec: committedAudioStartSec,
    audioEndSec,
  };
}
