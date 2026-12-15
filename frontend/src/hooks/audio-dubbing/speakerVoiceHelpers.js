import {
  firstTruthy,
  resolveEffectiveDelivery,
  buildVoiceVariantEntry,
  addCacheBuster,
} from './audioDubbingHelpers';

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
  return {
    ...seg,
    ...(res || {}),
    audioUrl: cacheBustedUrl || seg.audioUrl,
    audioFileName: res?.audioFileName || res?.audioFile || seg.audioFile || null,
    audioFileMissing: false,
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
