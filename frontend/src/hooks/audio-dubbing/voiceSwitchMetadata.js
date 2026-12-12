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
  const regeneratedStartDiffers = regenerated.audioStartSec !== undefined &&
    regenerated.audioStartSec !== null &&
    Number.isFinite(Number(regenerated.audioStartSec)) &&
    Math.abs(Number(regenerated.audioStartSec) - committedAudioStartSec) > 0.005;
  const audioEndSec = (targetSeg.audioTrimmed || targetSeg.userTrimmed) && typeof targetSeg.audioEndSec === 'number'
    ? targetSeg.audioEndSec
    : (hasRegeneratedEnd && !regeneratedStartDiffers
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

export function preserveFittedClipSlotBounds(committedSeg, fitWindow, wasAutoFitted = false) {
  if (
    !committedSeg ||
    !wasAutoFitted ||
    !fitWindow ||
    committedSeg.userCustomSpeed ||
    committedSeg.audioTrimmed ||
    committedSeg.userTrimmed
  ) {
    return committedSeg;
  }
  const curStart = Number(committedSeg.audioStartSec ?? fitWindow.startSec);
  const nextStart = Number(fitWindow.endSec);
  const preferredEnd = Number(fitWindow.targetEndSec);
  if (!Number.isFinite(curStart) || !Number.isFinite(nextStart) || nextStart <= curStart + 0.25) {
    return committedSeg;
  }
  const span = nextStart - curStart;
  const gap = span < 0.5 ? Math.min(0.12, Math.max(0.04, Number((span * 0.24).toFixed(3)))) : 0.12;
  const hardMaxEnd = nextStart - gap;
  const maxEnd = Number.isFinite(preferredEnd) && preferredEnd > curStart + 0.2
    ? Math.min(hardMaxEnd, preferredEnd)
    : hardMaxEnd;
  if (maxEnd <= curStart + 0.2 || !Number.isFinite(Number(committedSeg.audioEndSec)) || Number(committedSeg.audioEndSec) <= maxEnd + 0.005) {
    return committedSeg;
  }
  const fileSpeed = Number(committedSeg.audioFileSpeed) > 0 ? Number(committedSeg.audioFileSpeed) : 1.0;
  const fileDur = Number(committedSeg.audioDurationSec) > 0
    ? Number(committedSeg.audioDurationSec)
    : (Number(committedSeg.finalAudioDuration) > 0 ? Number(committedSeg.finalAudioDuration) : 0);
  // True 1.0x unstretched duration is physically (fileDur * fileSpeed).
  const physicalBaseDur = fileDur > 0 ? Number((fileDur * fileSpeed).toFixed(3)) : 0;
  const baseDur = physicalBaseDur > 0
    ? physicalBaseDur
    : (Number(committedSeg.naturalAudioDuration ?? committedSeg.baseAudioDurationSec) || 0);
  if (!Number.isFinite(baseDur) || baseDur <= 0) return committedSeg;

  const availSlot = maxEnd - curStart;
  const rawNeeded = Math.max(1.0, Math.ceil((baseDur / availSlot) * 100) / 100);
  // Keep 1.50x cap whenever it clears the next spoken clip; only allow up to 2.0x
  // if 1.50x would otherwise collide into nextStart and push clips onto VOICE 2.
  const hardNoOverlapMaxEnd = nextStart - Math.min(0.05, gap);
  const wouldCollideAt150 = (curStart + (baseDur / 1.5)) > (hardNoOverlapMaxEnd + 0.005);
  const effectiveCap = wouldCollideAt150 ? 2.0 : 1.5;
  const neededSpeed = Math.min(effectiveCap, rawNeeded);
  const fittedDur = Number((baseDur / neededSpeed).toFixed(3));
  const fittedEnd = Number((curStart + fittedDur).toFixed(3));
  return {
    ...committedSeg,
    speed: neededSpeed,
    appliedSpeed: neededSpeed,
    baseAudioDurationSec: Number(baseDur.toFixed(3)),
    naturalAudioDuration: baseDur,
    audioDurationSec: fittedDur,
    audioDuration: fittedDur,
    finalAudioDuration: fittedDur,
    audioEndSec: fittedEnd,
    autoStretch: true,
    autoFitted: neededSpeed > 1.001,
    autoStretched: Boolean(committedSeg.autoStretched || neededSpeed > 1.001),
  };
}
