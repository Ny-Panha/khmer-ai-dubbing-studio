import { resolveCanonicalKhmerText } from './subtitleImportReplace.js';
import { parseTimeToSeconds } from './timestampUtils.js';
import { getSegmentChineseText, verifiedDialogueGender } from './translationQuality.js';
import { getTranslationProvider } from './translationProvider.js';

export const countKhmerChars = (text) => String(text || '').normalize('NFC').trim().length;

function parseSegTime(seg, keys, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;
  for (const key of keys) {
    if (seg[key] !== undefined && seg[key] !== null) return parseTimeToSeconds(seg[key], fallback);
  }
  return fallback;
}

// Mirror the server's available slot for the pre-request UI. Never use
// generated audio duration or an adjacent gap to increase the allowance.
export function dialogueSlot(segment, next) {
  if (!segment || typeof segment !== 'object') {
    return { startSec: 0, endSec: null, durationSec: 1.5, maxKhmerChars: Math.max(6, Math.round(1.5 * 15)) };
  }
  const startSec = parseSegTime(segment, ['startSec', 'startTime', 'start'], 0);
  const endSec = parseSegTime(segment, ['endSec', 'endTime', 'end'], null);
  const nextStart = parseSegTime(next, ['startSec', 'startTime', 'start'], null);
  const span = endSec > startSec ? endSec - startSec : Number(segment.duration ?? segment.durationSec);
  const durationSec = Number(Math.min(
    span > 0 ? span : 1.5,
    nextStart > startSec ? nextStart - startSec : Infinity,
    segment.speechDuration > 0 ? Number(segment.speechDuration) : Infinity,
  ).toFixed(3));
  return { startSec, endSec, durationSec, maxKhmerChars: Math.max(6, Math.round(durationSec * 15)) };
}

function speakerInfo(seg) {
  if (!seg || typeof seg !== 'object') {
    return { speaker: '', speakerId: undefined, gender: 'unknown', verifiedSpeakerGender: undefined };
  }
  const verified = verifiedDialogueGender(seg);
  const gender = [
    verified,
    seg.speakerGender,
    seg.voiceGender,
    seg.gender,
    seg.detectedGender,
    seg.visualGender,
  ]
    .map((g) => String(g || '').toLowerCase())
    .find((g) => g === 'male' || g === 'female');
  return {
    speaker: seg.verifiedSpeakerName || seg.speaker || seg.speakerName || seg.speakerLabelKh || '',
    speakerId: seg.speakerId || seg.characterId,
    gender: gender || 'unknown',
    verifiedSpeakerGender: verified || undefined,
  };
}

function neighbor(seg) {
  return {
    ...speakerInfo(seg),
    chineseText: getSegmentChineseText(seg) || seg?.spokenAudioText || '',
    khmerText: resolveCanonicalKhmerText(seg),
  };
}

function toCastEntry(entry) {
  if (!entry) return null;
  const isStr = typeof entry === 'string';
  const name = isStr
    ? entry
    : (entry.name || entry.speakerName || entry.speakerLabelKh || entry.khmerName || entry.chineseName);
  const id = isStr ? entry : (entry.speakerId || entry.id || entry.characterId || name);
  if (!id) return null;
  return {
    id,
    name,
    speakerId: entry.speakerId,
    characterId: entry.characterId,
    chineseName: entry.chineseName,
    khmerName: entry.khmerName,
    aliases: entry.aliases,
    gender: entry.gender || entry.voiceGender,
    roleArchetype: entry.roleArchetype,
    selfPronounKh: entry.selfPronounKh,
    addressPronounKh: entry.addressPronounKh,
  };
}

// Serialize only dialogue/cast fields. Media paths, audio variants and other
// episode metadata must stay out of the request.
function dialogueCast(...registries) {
  const cast = new Map();
  for (const registry of registries) {
    for (const entry of Object.values(registry || {})) {
      const normalized = toCastEntry(entry);
      if (normalized && !cast.has(normalized.id)) {
        cast.set(normalized.id, normalized);
      }
    }
  }
  return [...cast.values()];
}

function serializeSeriesGlossary(glossary) {
  if (!glossary || typeof glossary !== 'object') return undefined;
  const characters = dialogueCast(glossary.characters);
  const terms = Array.isArray(glossary.terms)
    ? glossary.terms
      .filter((t) => t && (t.term || t.key))
      .map((t) => ({
        term: t.term || t.key,
        ...(t.khmerTerm || t.khmer ? { khmer: t.khmerTerm || t.khmer } : {}),
      }))
    : [];
  const relationships = Array.isArray(glossary.relationships)
    ? glossary.relationships
      .filter((r) => r && (r.from || r.to))
      .map((r) => ({
        from: r.from,
        to: r.to,
        relationshipType: r.relationshipType,
        selfKh: r.selfKh,
        otherKh: r.otherKh,
        reverseSelfKh: r.reverseSelfKh,
        reverseOtherKh: r.reverseOtherKh,
      }))
    : [];
  if (!characters.length && !terms.length && !relationships.length) return undefined;
  return { characters, terms, relationships };
}

function segmentMatches(seg, candidate) {
  if (!seg || !candidate) return false;
  if (seg === candidate) return true;
  if (seg._uid != null && candidate._uid != null && String(seg._uid) === String(candidate._uid)) return true;
  if (seg.sourceCueId != null && candidate.sourceCueId != null && String(seg.sourceCueId) === String(candidate.sourceCueId)) return true;
  return seg.id != null && candidate.id != null && String(seg.id) === String(candidate.id);
}

export function resolveDialogueSegmentIndex(segments, segmentIndex, targetSegment = null) {
  const list = Array.isArray(segments) ? segments : [];
  const inRange = Number.isInteger(segmentIndex) && segmentIndex >= 0 && segmentIndex < list.length;
  if (inRange && (!targetSegment || segmentMatches(list[segmentIndex], targetSegment))) {
    return segmentIndex;
  }
  if (targetSegment) {
    const found = list.findIndex((s) => segmentMatches(s, targetSegment));
    if (found >= 0) return found;
  }
  return inRange ? segmentIndex : -1;
}

function targetMeta(target, resolvedIndex) {
  return {
    segmentId: target.segmentId ?? target.id ?? (resolvedIndex >= 0 ? resolvedIndex + 1 : 1),
    sourceCueId: target.sourceCueId,
    addressee: target.addressee || target.listener || target.talkingTo || '',
    addresseeId: target.addresseeId,
    listenerVisualHint: target.listenerVisualHint,
    relationshipType: target.relationshipType,
    pronounPair: target.pronounPair,
    emotion: target.emotion || target.feeling || target.tone,
    deliveryType: target.deliveryType,
  };
}

function surroundingCues(segments, resolvedIndex) {
  if (resolvedIndex < 0) return { previousCues: [], nextCues: [] };
  return {
    previousCues: segments.slice(Math.max(0, resolvedIndex - 5), resolvedIndex).map(neighbor),
    nextCues: segments.slice(resolvedIndex + 1, resolvedIndex + 6).map(neighbor),
  };
}

function resolveGenre(script, series) {
  return [script.genre, script.detectedGenre, series.genre].find((g) => g && g !== 'auto') || 'auto';
}

export function buildDialogueContext({
  scriptData, segmentIndex, targetSegment = null, seriesId, episodeId, activeSeries, speakerRegistry, currentKhmer,
}) {
  const script = scriptData || {};
  const series = activeSeries || {};
  const glossary = series.glossary || {};
  const segments = Array.isArray(script.segments) ? script.segments : [];
  const resolvedIndex = resolveDialogueSegmentIndex(segments, segmentIndex, targetSegment);
  const target = (resolvedIndex >= 0 ? segments[resolvedIndex] : targetSegment) || {};
  const khmer = String(currentKhmer ?? resolveCanonicalKhmerText(target) ?? '').trim();
  const seriesGlossary = serializeSeriesGlossary(series.glossary);
  const nextSeg = resolvedIndex >= 0 ? segments[resolvedIndex + 1] : null;
  return {
    seriesId, episodeId, segmentIndex: resolvedIndex,
    translationProvider: getTranslationProvider(activeSeries, seriesId),
    genre: resolveGenre(script, series),
    castRegistry: dialogueCast(script.castRegistry, glossary.characters, speakerRegistry, script.speakerRegistry),
    ...(seriesGlossary ? { seriesGlossary } : {}),
    ...speakerInfo(target),
    ...targetMeta(target, resolvedIndex),
    ...dialogueSlot(target, nextSeg),
    previousTranslation: khmer,
    currentKhmer: khmer,
    ...surroundingCues(segments, resolvedIndex),
  };
}
