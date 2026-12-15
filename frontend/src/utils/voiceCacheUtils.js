const KNOWN_VOICE_IDS = ['km-KH-PisethNeural', 'km-KH-SreymomNeural', 'google-km-standard'];

export function normalizeVoiceSpeedKey(speed) {
  if (speed === undefined || speed === null || speed === '') return '1';
  if (typeof speed === 'string') {
    const trimmed = speed.trim().toLowerCase();
    if (!trimmed || trimmed === 'normal' || trimmed === 'default' || trimmed === '+0%' || trimmed === '-0%' || trimmed === '0%') {
      return '1';
    }
    if (trimmed === 'slow') return '0.75';
    if (trimmed === 'fast') return '1.25';
    const pctMatch = trimmed.match(/^([+-]?\d+(?:\.\d+)?)%$/);
    if (pctMatch) {
      const val = 1 + Number(pctMatch[1]) / 100;
      return Number.isFinite(val) && val > 0 ? String(Number(val.toFixed(4))) : trimmed;
    }
    const numMatch = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+))\s*x?$/i);
    if (numMatch) {
      const val = Number(numMatch[1]);
      return Number.isFinite(val) && val > 0 ? String(Number(val.toFixed(4))) : trimmed;
    }
    return trimmed;
  }
  if (typeof speed === 'number' && Number.isFinite(speed) && speed > 0) {
    return String(Number(speed.toFixed(4)));
  }
  return String(speed);
}

export const LEGACY_INNER_THOUGHT_EFFECT_CONFIGS = Object.freeze([
  Object.freeze({
    inGain: 0.85,
    outGain: 0.75,
    delays: '40|90',
    decays: '0.3|0.15',
  }),
  Object.freeze({
    inGain: 0.78,
    outGain: 0.85,
    delays: '70|150|240',
    decays: '0.42|0.28|0.15',
  }),
  Object.freeze({
    inGain: 0.9,
    outGain: 0.55,
    delays: '28|60',
    decays: '0.18|0.08',
  }),
]);

export const LEGACY_INNER_THOUGHT_EFFECT_CONFIG = LEGACY_INNER_THOUGHT_EFFECT_CONFIGS[0];

export const DEFAULT_INNER_THOUGHT_EFFECT_CONFIG = Object.freeze({
  inGain: 0.88,
  outGain: 0.65,
  delays: '35|75',
  decays: '0.24|0.12',
});

function isLegacyInnerThoughtDefaults(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  return LEGACY_INNER_THOUGHT_EFFECT_CONFIGS.some(
    (legacy) =>
      Number(cfg.inGain) === legacy.inGain &&
      Number(cfg.outGain) === legacy.outGain &&
      String(cfg.delays || '') === legacy.delays &&
      String(cfg.decays || '') === legacy.decays
  );
}

export function resolveInnerThoughtEffectConfig(effectConfig = null) {
  if (!effectConfig || typeof effectConfig !== 'object' || isLegacyInnerThoughtDefaults(effectConfig)) {
    return { ...DEFAULT_INNER_THOUGHT_EFFECT_CONFIG };
  }
  return {
    inGain: effectConfig.inGain ?? DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.inGain,
    outGain: effectConfig.outGain ?? DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.outGain,
    delays: effectConfig.delays || DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.delays,
    decays: effectConfig.decays || DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.decays,
  };
}

export function normalizeEffectConfigKey(deliveryType = 'out_loud', audioEffect = 'none', effectConfig = null) {
  const isThought = deliveryType === 'inner_thought';
  if (!isThought) return 'clean';
  const eff = audioEffect || 'inner_thought_reverb';
  const cfg = resolveInnerThoughtEffectConfig(effectConfig);
  return `${eff}_v2_${cfg.inGain}_${cfg.outGain}_${cfg.delays}_${cfg.decays}`;
}

export function isFilenameCompatibleWithVoice(fileRef, targetVoiceId) {
  if (!fileRef || !targetVoiceId) return true;
  const base = String(fileRef).split('?')[0].split('/').pop().split('\\').pop();
  if (!base) return true;
  for (const knownVoice of KNOWN_VOICE_IDS) {
    if (knownVoice !== targetVoiceId && base.includes(knownVoice)) {
      return false;
    }
  }
  return true;
}

export function isVerifiedVoiceVariantHit(
  variant,
  {
    targetVoiceId,
    currentText = '',
    speed = 'normal',
    pitch = '+0Hz',
    deliveryType = 'out_loud',
    audioEffect = null,
    effectConfig = null,
    autoStretch,
    appliedSpeed,
    slotStartSec,
    slotEndSec,
    allowDryVoiceForRealtimeInnerThought = false,
  } = {}
) {
  if (!variant || typeof variant !== 'object' || !variant.audioUrl || !targetVoiceId) {
    return false;
  }
  if (variant.provenanceVerified !== true) {
    return false;
  }
  if (variant.voiceId !== targetVoiceId) {
    return false;
  }
  if (variant.actualVoiceId && variant.actualVoiceId !== targetVoiceId) {
    return false;
  }
  const ref = variant.audioFile || variant.audioPath || variant.audioUrl;
  if (!isFilenameCompatibleWithVoice(ref, targetVoiceId)) {
    return false;
  }
  const expectedText = String(currentText || '').trim();
  const variantText = String(variant.text || '').trim();
  if (!expectedText || !variantText || variantText !== expectedText) {
    return false;
  }
  const rawVariantSpeed = variant.appliedSpeed || variant.audioFileSpeed || 1;
  const parsedVariantSpeed = Number(rawVariantSpeed);
  const variantSpeed = Number.isFinite(parsedVariantSpeed) ? parsedVariantSpeed : 1;
  const hasFittedMetadata =
    variant.autoStretch === true ||
    variant.autoFitted === true ||
    variant.autoStretched === true ||
    variantSpeed > 1.001;
  const fittedAtDefaultSpeed = autoStretch === true &&
    hasFittedMetadata &&
    normalizeVoiceSpeedKey(speed) === '1';
  if (normalizeVoiceSpeedKey(variant.speed) !== normalizeVoiceSpeedKey(speed) && !fittedAtDefaultSpeed) {
    return false;
  }
  if (autoStretch === true) {
    const startSec = slotStartSec !== undefined && slotStartSec !== null && slotStartSec !== ''
      ? Number(slotStartSec)
      : Number(variant.audioStartSec);
    const endSec = Number(slotEndSec);
    const slotDuration = Number.isFinite(startSec) && Number.isFinite(endSec)
      ? endSec - startSec
      : NaN;
    const audioStartSec = Number(variant.audioStartSec);
    const audioEndSec = Number(variant.audioEndSec);
    const recordedDuration = variant.audioDurationSec ?? variant.finalAudioDuration;
    const parsedRecordedDuration = Number(recordedDuration);
    const boundedDuration = Number.isFinite(audioStartSec) && Number.isFinite(audioEndSec)
      ? audioEndSec - audioStartSec
      : NaN;
    const audioDuration = Number.isFinite(parsedRecordedDuration) && parsedRecordedDuration > 0
      ? parsedRecordedDuration
      : boundedDuration;
    const durationFitsWithTolerance =
      Number.isFinite(slotDuration) &&
      slotDuration > 0 &&
      Number.isFinite(audioDuration) &&
      audioDuration <= slotDuration + 0.4;
    const isClearlyUnstretched =
      variant.autoStretch !== true &&
      variant.autoFitted !== true &&
      variant.autoStretched !== true &&
      variantSpeed <= 1.001;
    const significantlyOverflows =
      Number.isFinite(slotDuration) &&
      slotDuration > 0 &&
      Number.isFinite(audioDuration) &&
      audioDuration > slotDuration + 0.5;

    if (!hasFittedMetadata && !durationFitsWithTolerance && isClearlyUnstretched && significantlyOverflows) {
      return false;
    }
  } else if (autoStretch !== undefined && Boolean(variant.autoStretch) !== Boolean(autoStretch)) {
    return false;
  }
  if (
    appliedSpeed !== undefined &&
    normalizeVoiceSpeedKey(variant.appliedSpeed) !== normalizeVoiceSpeedKey(appliedSpeed)
  ) {
    return false;
  }
  if (String(variant.pitch || '+0Hz') !== String(pitch || '+0Hz')) {
    return false;
  }
  const expectedDelivery = deliveryType || 'out_loud';
  const variantDelivery = variant.deliveryType || 'out_loud';
  const expectedEffect = audioEffect || (expectedDelivery === 'inner_thought' ? 'inner_thought_reverb' : 'none');
  const variantEffect = variant.audioEffect || (variantDelivery === 'inner_thought' ? 'inner_thought_reverb' : 'none');
  if (allowDryVoiceForRealtimeInnerThought && !isPreBakedThoughtAudioRef(ref)) {
    const canApplyRealtimeThoughtOnDryVariant =
      expectedDelivery === 'inner_thought' &&
      variantDelivery !== 'inner_thought' &&
      variantEffect === 'none';
    const canPlayDryVariantOutLoud =
      expectedDelivery !== 'inner_thought' &&
      expectedEffect === 'none' &&
      variantDelivery === 'inner_thought';
    if (canApplyRealtimeThoughtOnDryVariant || canPlayDryVariantOutLoud) {
      return true;
    }
  }
  if (variantDelivery !== expectedDelivery) {
    return false;
  }
  if (variantEffect !== expectedEffect) {
    return false;
  }
  const expectedEffectKey = normalizeEffectConfigKey(expectedDelivery, expectedEffect, effectConfig);
  const variantEffectKey = variant.effectConfigKey || normalizeEffectConfigKey(variantDelivery, variantEffect, variant.effectConfig || null);
  if (variantEffectKey !== expectedEffectKey) {
    return false;
  }
  return true;
}

export function isVerifiedSegmentAudioForVoice(seg, targetVoiceId) {
  if (!seg || !targetVoiceId) return false;
  if (seg.audioFileMissing) return false;
  if (!(seg.audioUrl || seg.audioPath || seg.audioFile)) return false;
  if (seg.audioOutdated || seg.voiceMismatch) return false;
  if (seg.ttsStatus === 'error' || seg.ttsStatus === 'voice_mismatch' || seg.ttsStatus === 'pending') return false;
  if (seg.actualVoiceId && seg.actualVoiceId !== targetVoiceId) return false;
  if (seg.rawVoiceId && seg.rawVoiceId !== targetVoiceId) return false;
  if (!isFilenameCompatibleWithVoice(seg.audioFile || seg.audioPath || seg.audioUrl, targetVoiceId)) return false;
  if (seg.rawAudioPath && !isFilenameCompatibleWithVoice(seg.rawAudioPath, targetVoiceId)) return false;
  return true;
}

export function isAlreadyVerifiedSameVoice(seg, currentVoiceId, targetVoiceId) {
  if (currentVoiceId !== targetVoiceId || seg?.audioOutdated) return false;
  if (!isVerifiedSegmentAudioForVoice(seg, targetVoiceId)) return false;
  const readyStatuses = new Set(['ready', 'voice_updated']);
  return readyStatuses.has(seg.textStatus) || seg.ttsStatus === 'ready' || !seg.textStatus;
}

export function isPreBakedThoughtAudioRef(ref) {
  if (!ref) return false;
  return /_thought_/i.test(String(ref).split('?')[0]);
}

export function shouldApplyRealtimeInnerThoughtReverb(seg, resolvedUrl = null) {
  if (!seg || typeof seg !== 'object') return false;
  const isThought = seg.deliveryType === 'inner_thought' || seg.audioEffect === 'inner_thought_reverb';
  if (!isThought) return false;
  const activeRef = resolvedUrl || seg.audioUrl || seg.audioPath || seg.audioFile || '';
  if (!isPreBakedThoughtAudioRef(activeRef)) return true;
  const expectedEffectKey = normalizeEffectConfigKey(
    'inner_thought',
    seg.audioEffect || 'inner_thought_reverb',
    seg.effectConfig || null
  );
  return seg.effectConfigKey !== expectedEffectKey;
}

function isSegmentTextCompatible(recordedText, expectedText) {
  const expected = String(expectedText || '').trim();
  const recorded = String(recordedText || '').trim();
  if (!expected || !recorded) return true;
  return recorded === expected;
}

function isCompatibleVoiceVariant(variant, voiceId, currentKhmerText = '') {
  if (!variant || typeof variant !== 'object') return false;
  const ref = variant.audioFile || variant.audioPath || variant.audioUrl;
  if (!ref) return false;
  if (variant.voiceId && variant.voiceId !== voiceId) return false;
  if (variant.actualVoiceId && variant.actualVoiceId !== voiceId) return false;
  if (!isFilenameCompatibleWithVoice(ref, voiceId)) return false;
  return isSegmentTextCompatible(variant.text, currentKhmerText);
}

export function hasValidReusableAudioForDelivery(seg, { activeVoiceId = null, currentKhmerText = '' } = {}) {
  if (!seg || typeof seg !== 'object') return false;
  const voiceId = activeVoiceId || seg.khmerVoiceId || seg.voiceId || seg.actualVoiceId || seg.rawVoiceId || null;
  if (!voiceId) return false;

  if (isVerifiedSegmentAudioForVoice(seg, voiceId) && isSegmentTextCompatible(seg.rawText, currentKhmerText)) {
    return true;
  }

  const rawRef = seg.rawAudioPath || seg.rawAudioFile;
  if (
    rawRef
    && !seg.audioOutdated
    && !seg.voiceMismatch
    && (!seg.rawVoiceId || seg.rawVoiceId === voiceId)
    && isFilenameCompatibleWithVoice(rawRef, voiceId)
    && isSegmentTextCompatible(seg.rawText, currentKhmerText)
  ) {
    return true;
  }

  const voiceVariant = seg.voiceAudioVariants && typeof seg.voiceAudioVariants === 'object'
    ? seg.voiceAudioVariants[voiceId]
    : null;
  if (isCompatibleVoiceVariant(voiceVariant, voiceId, currentKhmerText)) {
    return true;
  }

  const deliveryVariants = seg.deliveryVariants && typeof seg.deliveryVariants === 'object'
    ? Object.values(seg.deliveryVariants)
    : [];
  for (const variant of deliveryVariants) {
    if (isCompatibleVoiceVariant(variant, voiceId, currentKhmerText)) {
      return true;
    }
  }

  return false;
}

export function resolveDryAudioFieldsForOutLoud(
  seg,
  {
    activeVoiceId = null,
    currentKhmerText = '',
    resolveAudioUrl = null,
  } = {}
) {
  if (!seg || typeof seg !== 'object') return null;
  const voiceId = activeVoiceId || seg.khmerVoiceId || seg.voiceId || seg.actualVoiceId || seg.rawVoiceId || null;
  if (!voiceId) return null;

  const activeRef = seg.audioUrl || seg.audioPath || seg.audioFile;
  if (
    activeRef
    && !isPreBakedThoughtAudioRef(activeRef)
    && isVerifiedSegmentAudioForVoice(seg, voiceId)
    && isSegmentTextCompatible(seg.rawText, currentKhmerText)
  ) {
    return {
      sourceKind: 'active_dry',
      audioUrl: seg.audioUrl || (resolveAudioUrl ? resolveAudioUrl(seg.audioPath || seg.audioFile, seg) : null),
      audioPath: seg.audioPath || null,
      audioFile: seg.audioFile || null,
      audioDurationSec: seg.audioDurationSec ?? null,
      audioFileSpeed: seg.audioFileSpeed ?? null,
      speed: seg.speed ?? null,
      audioStartSec: seg.audioStartSec ?? seg.startTime,
      audioEndSec: seg.audioEndSec,
      rawAudioPath: seg.rawAudioPath || null,
      rawAudioFile: seg.rawAudioFile || null,
      rawDurationSec: seg.rawDurationSec ?? null,
    };
  }

  const outLoudVariant = seg.deliveryVariants?.out_loud;
  if (isCompatibleVoiceVariant(outLoudVariant, voiceId, currentKhmerText)) {
    const varRef = outLoudVariant.audioFile || outLoudVariant.audioPath || outLoudVariant.audioUrl;
    if (!isPreBakedThoughtAudioRef(varRef)) {
      return {
        sourceKind: 'delivery_variant_out_loud',
        audioUrl: outLoudVariant.audioUrl || (resolveAudioUrl ? resolveAudioUrl(outLoudVariant.audioPath || outLoudVariant.audioFile, seg) : null),
        audioPath: outLoudVariant.audioPath || null,
        audioFile: outLoudVariant.audioFile || null,
        audioDurationSec: outLoudVariant.audioDurationSec ?? seg.audioDurationSec ?? null,
        audioFileSpeed: outLoudVariant.audioFileSpeed ?? seg.audioFileSpeed ?? 1,
        speed: outLoudVariant.speed ?? seg.speed ?? 'normal',
        audioStartSec: outLoudVariant.audioStartSec ?? seg.audioStartSec ?? seg.startTime,
        audioEndSec: outLoudVariant.audioEndSec ?? seg.audioEndSec,
        rawAudioPath: outLoudVariant.rawAudioPath || seg.rawAudioPath || null,
        rawAudioFile: outLoudVariant.rawAudioFile || seg.rawAudioFile || null,
        rawDurationSec: outLoudVariant.rawDurationSec ?? seg.rawDurationSec ?? null,
      };
    }
  }

  const voiceVariant = seg.voiceAudioVariants?.[voiceId];
  if (isCompatibleVoiceVariant(voiceVariant, voiceId, currentKhmerText)) {
    const varRef = voiceVariant.audioFile || voiceVariant.audioPath || voiceVariant.audioUrl;
    if (!isPreBakedThoughtAudioRef(varRef)) {
      return {
        sourceKind: 'voice_variant_dry',
        audioUrl: voiceVariant.audioUrl || (resolveAudioUrl ? resolveAudioUrl(voiceVariant.audioPath || voiceVariant.audioFile, seg) : null),
        audioPath: voiceVariant.audioPath || null,
        audioFile: voiceVariant.audioFile || null,
        audioDurationSec: voiceVariant.audioDurationSec ?? seg.audioDurationSec ?? null,
        audioFileSpeed: voiceVariant.audioFileSpeed ?? 1,
        speed: voiceVariant.speed ?? seg.speed ?? 'normal',
        audioStartSec: seg.audioStartSec ?? seg.startTime,
        audioEndSec: seg.audioEndSec,
        rawAudioPath: voiceVariant.rawAudioPath || seg.rawAudioPath || null,
        rawAudioFile: voiceVariant.rawAudioFile || seg.rawAudioFile || null,
        rawDurationSec: voiceVariant.rawDurationSec ?? seg.rawDurationSec ?? null,
      };
    }
  }

  const rawRef = seg.rawAudioPath || seg.rawAudioFile;
  if (
    rawRef
    && !seg.audioOutdated
    && !seg.voiceMismatch
    && !isPreBakedThoughtAudioRef(rawRef)
    && (!seg.rawVoiceId || seg.rawVoiceId === voiceId)
    && isFilenameCompatibleWithVoice(rawRef, voiceId)
    && isSegmentTextCompatible(seg.rawText, currentKhmerText)
  ) {
    const rawFile = seg.rawAudioFile || String(rawRef).split('/').pop().split('\\').pop();
    const resolvedRawUrl = seg.rawAudioUrl || (resolveAudioUrl ? resolveAudioUrl(seg.rawAudioPath || rawFile, seg) : null);
    if (resolvedRawUrl || seg.rawAudioPath || rawFile) {
      return {
        sourceKind: 'raw_audio_1x',
        audioUrl: resolvedRawUrl || null,
        audioPath: seg.rawAudioPath || null,
        audioFile: rawFile || null,
        audioDurationSec: seg.rawDurationSec ?? seg.audioDurationSec ?? null,
        audioFileSpeed: 1,
        speed: seg.speed ?? 'normal',
        audioStartSec: seg.audioStartSec ?? seg.startTime,
        audioEndSec: seg.audioEndSec,
        rawAudioPath: seg.rawAudioPath || null,
        rawAudioFile: rawFile || null,
        rawDurationSec: seg.rawDurationSec ?? null,
      };
    }
  }

  return null;
}
