import {
  firstTruthy,
  resolveEffectiveDelivery,
  buildVoiceVariantEntry,
  addCacheBuster,
} from './audioDubbingHelpers.js';

export function buildSpeakerCommittedSeg(seg, res, { newVoiceId, returnedSpeakerVoice, activeSpeed, appearance }) {
  const cacheBustedUrl = addCacheBuster(res?.audioUrl);
  const { deliveryType, audioEffect } = resolveEffectiveDelivery(seg);
  const segVariants = {
    ...(seg.voiceAudioVariants || {}),
    ...(res?.voiceAudioVariants || {}),
  };
  if (res?.audioUrl) {
    segVariants[newVoiceId] = buildVoiceVariantEntry({
      voiceId: newVoiceId,
      actualVoiceId: returnedSpeakerVoice,
      audioUrl: cacheBustedUrl || res.audioUrl,
      audioFile: res.audioFile,
      audioPath: res.audioPath,
      audioDurationSec: firstTruthy(res.audioDurationSec, res.audioDuration),
      speed: activeSpeed,
      pitch: firstTruthy(res.pitch, seg.pitch) || '+0Hz',
      deliveryType,
      audioEffect,
      effectConfig: seg.effectConfig || null,
      text: firstTruthy(res.khmer, res.khmerText, seg.khmer, seg.khmerText) || '',
      textHash: res.textHash || null,
      provenanceVerified: true,
    });
  }
  const hasFreshStandaloneAudio = Boolean(res?.audioUrl || res?.audioFile || res?.audioPath);
  const committedDur = firstTruthy(
    res?.finalAudioDuration,
    res?.audioDurationSec,
    res?.audioDuration,
    seg.audioDurationSec
  );
  const committedFileDur = firstTruthy(res?.audioFileDurationSec, committedDur);
  const preservedStart = typeof seg.audioStartSec === 'number' && !Number.isNaN(seg.audioStartSec)
    ? seg.audioStartSec
    : (typeof seg.startSec === 'number' && !Number.isNaN(seg.startSec) ? seg.startSec : 0);
  const nextAudioEndSec = hasFreshStandaloneAudio
    ? (typeof res?.audioEndSec === 'number' && !Number.isNaN(res.audioEndSec)
      ? res.audioEndSec
      : (Number.isFinite(Number(committedDur)) && Number(committedDur) > 0
        ? parseFloat((preservedStart + Number(committedDur)).toFixed(2))
        : seg.audioEndSec))
    : (res?.audioEndSec ?? seg.audioEndSec);
  return {
    ...seg,
    ...(res || {}),
    audioUrl: cacheBustedUrl || seg.audioUrl,
    audioFileName: res?.audioFileName || res?.audioFile || seg.audioFile || null,
    audioFileMissing: false,
    ...(hasFreshStandaloneAudio ? {
      audioStartSec: preservedStart,
      audioEndSec: nextAudioEndSec,
      audioOffset: 0,
      audioTrimmed: false,
      userTrimmed: false,
      audioTrimStartSec: undefined,
      audioTrimEndSec: undefined,
      renderedEnd: undefined,
      renderedDuration: undefined,
      ...(Number.isFinite(Number(committedFileDur)) && Number(committedFileDur) > 0 ? {
        audioFileDurationSec: Number(committedFileDur),
        originalAudioDuration: Number(committedFileDur),
        rawAudioDur: Number(committedFileDur),
      } : {}),
    } : {}),
    voiceId: newVoiceId,
    khmerVoiceId: newVoiceId,
    voice: newVoiceId,
    voiceLabel: appearance.voiceLabel,
    avatar: appearance.avatar,
    badgeColor: appearance.badgeColor,
    audioOutdated: false,
    textStatus: 'voice_updated',
    isVoiceSwitching: false,
    voiceAudioVariants: segVariants,
    previousAudioUrl: null,
    previousAudioFile: null,
    previousAudioPath: null,
  };
}

export function rollbackSpeakerSegment(seg, err) {
  return {
    ...seg,
    audioUrl: seg.previousAudioUrl || seg.audioUrl,
    audioFile: seg.previousAudioFile || seg.audioFile,
    audioPath: seg.previousAudioPath || seg.audioPath,
    textStatus: 'error',
    regenError: err?.message || 'TTS generation failed',
    audioOutdated: true,
    isVoiceSwitching: false,
  };
}

export function assertValidSpeakerTtsResponse(res, newVoiceId) {
  const returnedSpeakerVoice = firstTruthy(res?.actualVoiceId, res?.voiceId, res?.khmerVoiceId);
  if (!res || res.voiceMismatch || res.ttsStatus !== 'ready' || returnedSpeakerVoice !== newVoiceId) {
    const msg = res?.error || `Generated voice (${returnedSpeakerVoice || 'unknown'}) did not match requested voice (${newVoiceId})`;
    throw new Error(msg);
  }
  return returnedSpeakerVoice;
}

export async function patchSpeakerIdentityOnServer({
  seriesId,
  episodeId,
  targetKey,
  targetCharacterId,
  cleanNewName,
  voiceActuallyChanged,
  newVoiceId,
  applyAcrossSeries,
}) {
  try {
    const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/speaker-identity`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        episodeId,
        targetKey,
        targetCharacterId: targetCharacterId || null,
        newName: cleanNewName || undefined,
        newVoiceId: voiceActuallyChanged ? newVoiceId : undefined,
        applyAcrossSeries,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.success ? data : null;
  } catch (err) {
    console.warn('[SpeakerIdentity] Persist identity warning:', err?.message || err);
    return null;
  }
}

export function formatRescanSuccessMessage(res) {
  const castCount = Object.keys(res?.speakerRegistry || {}).length;
  const changedCount = Number(res?.changedVoiceCuesCount || 0);
  const keptAudioCount = Number(res?.preservedAudioCount || 0);
  const episodesScanned = res?.episodesScanned || 1;
  const changedSuffix = changedCount > 0 ? ` · ប្តូរសំឡេង ${changedCount} ឃ្លា` : '';
  return `ស្កេនរួចរាល់ (${episodesScanned} ភាគ): រកឃើញ ${castCount} តួអង្គ · រក្សាសំឡេងដើម ${keptAudioCount} ឃ្លា${changedSuffix}`;
}
