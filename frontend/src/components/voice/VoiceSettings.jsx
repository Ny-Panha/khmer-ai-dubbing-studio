import React, { useState, useRef, useEffect, useCallback, useMemo, startTransition } from 'react';
import { ChevronDown, ChevronRight, Users, Scissors, Volume2, Sparkles } from 'lucide-react';
import { buildSpeakingIntervals, findIntervalAtTime } from '../../utils/speechIntervals';
import { subscribeDraftPreview } from '../../utils/sliderDraftPreview';
import { resolveSegmentAtTime, resolveSegmentTimeBounds } from '../../utils/timelineUtils';

import { resolveSegmentGender } from '../../utils/voiceCatalog';
import ClipInspectorPanel from './ClipInspectorPanel';
import {
  isVerifiedVoiceVariantHit,
  shouldApplyRealtimeInnerThoughtReverb,
} from '../../utils/voiceCacheUtils';
import { isSegmentAutoFitted } from '../../hooks/audio-dubbing/voiceSwitchMetadata.js';
import { createInnerThoughtEffectChain } from '../../utils/webAudioScheduler';
import { getSegmentRelativePlaybackRate } from '../../utils/audioSyncUtils';
import AudioDuckingPanel from './AudioDuckingPanel';
import ExportSettingsPanel from './ExportSettingsPanel';
import { resolveEpisodeBgmForPreset } from '../dashboard/geminiRouteHelpers';
import { resolveMediaUrl } from '../../utils/mediaUrls';
import { getCanonicalBgVolume, getCanonicalKhmerVolume } from '../../utils/canonicalSchemas';
import { stripDerivedVoiceSettingGroups, saveTimelineOperationToLocalStorage } from '../../utils/projectStorage';
import { persistSegmentPatchReliably } from '../../hooks/audio-dubbing/audioDubbingHelpers';
import { DubbingStepButton } from '../../features/dubbing-runner';
import './VoiceSettings.css';

const LIVE_INSPECTOR_FOLLOW_THROTTLE_MS = 120;

function isTypingInInspectorElement() {
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  return Boolean(
    activeEl &&
    (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') &&
    (activeEl.closest?.('.top-suite-col-right') || activeEl.closest?.('.inspector-card-group') || activeEl.closest?.('.clip-inspector-panel'))
  );
}

const DEFAULT_SUPPORTED_VOICES = [
  {
    id: 'km-KH-PisethNeural',
    name: 'Microsoft Edge — ប្រុស (ពិសិដ្ឋ)',
    displayName: 'Microsoft Edge — ប្រុស (ពិសិដ្ឋ)',
    lang: 'km-KH',
    gender: 'MALE',
    quality: 'Neural',
    provider: 'edge-tts',
    providerName: 'Microsoft Edge TTS (Neural)',
    libraryId: 'edge-neural',
    libraryName: 'ឃ្លាំង Microsoft Edge Neural',
    notes: 'សំឡេងប្រុសខ្មែរបែប Neural ពី Microsoft Edge ច្បាស់និងមាំទាំ'
  },
  {
    id: 'km-KH-SreymomNeural',
    name: 'Microsoft Edge — ស្រី (ស្រីមុំ)',
    displayName: 'Microsoft Edge — ស្រី (ស្រីមុំ)',
    lang: 'km-KH',
    gender: 'FEMALE',
    quality: 'Neural',
    provider: 'edge-tts',
    providerName: 'Microsoft Edge TTS (Neural)',
    libraryId: 'edge-neural',
    libraryName: 'ឃ្លាំង Microsoft Edge Neural',
    notes: 'សំឡេងស្រីខ្មែរបែប Neural ពី Microsoft Edge រលូននិងពិរោះរណ្តំ'
  }
];

export default function VoiceSettings({
  settings,
  onUpdateSettings,
  voiceCatalog = null,
  previewAudioUrl,
  onRenderVideo,
  isRendering,
  renderProgress = 0,
  renderStage = '',
  renderedVideo,
  selectedVideo,
  videoMetadata = null,
  activeEpisode = null,
  activeSeries = null,
  seriesId = null,
  episodeId = null,
  batchRender = null,
  selectedClip = null,
  selectedClipKind = null,
  onSplitClip,
  onInsertVideoAd = null,
  onDeleteClip,
  currentTime = 0,
  subscribePlayhead = null,
  isPlaying = false,
  scriptData = null,
  audioGenerated = false,
  onRegenerateSegment = null,
  onTranslateSegment = null,
  speakerRegistry = {},
  onUpdateSpeakerVoice = null,
  onUpdateSpeakerIdentity = null,
  onRescanCharacters = null,
  isRescanningCharacters = false,
  rescanCharactersFeedback = null,
  onUpdateSegmentVoice = null,
  pendingVoiceSwitches = null,
  onUpdateSegmentSpeed = null,
  onAutoFitSegment = null,
  selectedSegmentId = null,
  onSelectSegment = null,
  onDeleteSegment = null,
  onUpdateScript = null,
  onUpdateSegmentText = null,
  onSplitSegment = null,
  onAutoSplitSegment = null,
  onToggleMuteSegment = null,
  onToggleMuteVideoClip = null,
  onReleaseSegmentToAutoAlign = null,
  videoClips = [],
  onToggleDeliveryType = null,
  videoEditScope = 'folder',
  onChangeVideoEditScope = null,
  onApplyVideoEditSettings = null,
}) {
  const [isPlayingTest, setIsPlayingTest] = useState(false);
  const [playingSegmentId, setPlayingSegmentId] = useState(null);
  const [regeneratingId, setRegeneratingId] = useState(null);
  const [regenCooldownMap, setRegenCooldownMap] = useState({});
  const singleRegenInFlightRef = useRef(new Set());
  const activeRegenScopeRef = useRef('');
  const regenScope = JSON.stringify([seriesId, episodeId, selectedVideo?.fileName]);
  activeRegenScopeRef.current = regenScope;
  const [copiedCaption, setCopiedCaption] = useState(false);
  const [livePlaybackSegId, setLivePlaybackSegId] = useState(null);
  const segmentsRef = useRef(scriptData?.segments || []);
  segmentsRef.current = scriptData?.segments || [];
  const liveFollowBoundsRef = useRef(null);
  const lastLiveSegIdRef = useRef(null);
  const lastLiveTimeRef = useRef(currentTime);
  const liveFollowSkippedWhileTypingRef = useRef(false);
  const liveFollowUpdateRef = useRef({
    timeout: null,
    pendingSegId: null,
    hasPending: false,
    lastCommittedAt: 0,
  });

  useEffect(() => {
    if (!isPlaying && Number.isFinite(currentTime)) {
      lastLiveTimeRef.current = currentTime;
    }
  }, [currentTime, isPlaying]);

  useEffect(() => {
    liveFollowBoundsRef.current = null;
  }, [scriptData?.segments]);

  // If user explicitly clicks a different segment, sync live follow state immediately
  useEffect(() => {
    const pendingUpdate = liveFollowUpdateRef.current;
    if (pendingUpdate.timeout !== null) clearTimeout(pendingUpdate.timeout);
    pendingUpdate.timeout = null;
    pendingUpdate.pendingSegId = null;
    pendingUpdate.hasPending = false;
    if (isPlaying) {
      lastLiveSegIdRef.current = selectedSegmentId;
      setLivePlaybackSegId(selectedSegmentId);
    } else {
      liveFollowBoundsRef.current = null;
      lastLiveSegIdRef.current = null;
      setLivePlaybackSegId(null);
    }
  }, [selectedSegmentId, isPlaying]);

  // Real-time edge-triggered Inspector auto-follow during active playback:
  // updates ONLY when playhead crosses into a new dialogue segment (zero App/MediaLibrary/Timeline re-renders).
  useEffect(() => {
    liveFollowBoundsRef.current = null;
    liveFollowSkippedWhileTypingRef.current = false;
    const followUpdate = liveFollowUpdateRef.current;
    if (!isPlaying) {
      lastLiveSegIdRef.current = null;
      setLivePlaybackSegId(null);
      return undefined;
    }
    if (typeof subscribePlayhead !== 'function') return undefined;
    followUpdate.lastCommittedAt = 0;

    const commitInspectorFollow = (segKey) => {
      if (followUpdate.timeout !== null) clearTimeout(followUpdate.timeout);
      followUpdate.timeout = null;
      followUpdate.pendingSegId = null;
      followUpdate.hasPending = false;
      followUpdate.lastCommittedAt = performance.now();
      startTransition(() => {
        setLivePlaybackSegId(segKey);
      });
    };

    const scheduleInspectorFollow = (segKey) => {
      followUpdate.pendingSegId = segKey;
      followUpdate.hasPending = true;
      const elapsed = performance.now() - followUpdate.lastCommittedAt;
      const waitMs = followUpdate.lastCommittedAt === 0
        ? 0
        : Math.max(0, LIVE_INSPECTOR_FOLLOW_THROTTLE_MS - elapsed);

      if (waitMs === 0) {
        commitInspectorFollow(segKey);
      } else if (followUpdate.timeout === null) {
        followUpdate.timeout = setTimeout(() => {
          if (followUpdate.hasPending) {
            commitInspectorFollow(followUpdate.pendingSegId);
          }
        }, waitMs);
      }
    };

    const syncInspectorAtTime = (liveTime, { force = false } = {}) => {
      if (!Number.isFinite(liveTime)) return;
      lastLiveTimeRef.current = liveTime;
      const segs = segmentsRef.current;
      if (!segs || segs.length === 0) return;

      const cached = liveFollowBoundsRef.current;
      if (!force && cached && liveTime >= cached.start && liveTime < cached.end) return;

      const activeSeg = resolveSegmentAtTime(segs, liveTime);
      if (!activeSeg) {
        let nextSegStart = Infinity;
        for (let i = 0; i < segs.length; i++) {
          const { start: candStart } = resolveSegmentTimeBounds(segs[i]);
          if (candStart > liveTime && candStart < nextSegStart) {
            nextSegStart = candStart;
          }
        }
        liveFollowBoundsRef.current = { start: liveTime, end: nextSegStart, segKey: null };
        return;
      }

      const { start, end } = resolveSegmentTimeBounds(activeSeg);
      const segKey = activeSeg._uid || (activeSeg.id !== undefined && activeSeg.id !== null ? activeSeg.id : segs.indexOf(activeSeg));
      liveFollowBoundsRef.current = { start, end, segKey };

      if (String(segKey) === String(lastLiveSegIdRef.current)) return;
      if (isTypingInInspectorElement()) {
        liveFollowSkippedWhileTypingRef.current = true;
        return;
      }

      liveFollowSkippedWhileTypingRef.current = false;
      lastLiveSegIdRef.current = segKey;
      scheduleInspectorFollow(segKey);
    };

    if (Number.isFinite(lastLiveTimeRef.current)) {
      syncInspectorAtTime(lastLiveTimeRef.current, { force: true });
    }

    const unsubscribe = subscribePlayhead((liveTime) => {
      syncInspectorAtTime(liveTime);
    });

    let focusOutTimer = null;
    const handleFocusOut = (e) => {
      const target = e.target;
      if (!target || (target.tagName !== 'TEXTAREA' && target.tagName !== 'INPUT')) return;
      if (!(target.closest?.('.top-suite-col-right') || target.closest?.('.inspector-card-group') || target.closest?.('.clip-inspector-panel'))) {
        return;
      }
      if (focusOutTimer) clearTimeout(focusOutTimer);
      focusOutTimer = setTimeout(() => {
        focusOutTimer = null;
        if (!liveFollowSkippedWhileTypingRef.current || isTypingInInspectorElement()) return;
        liveFollowSkippedWhileTypingRef.current = false;
        syncInspectorAtTime(lastLiveTimeRef.current, { force: true });
      }, 50);
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('focusout', handleFocusOut);
    }

    return () => {
      unsubscribe?.();
      if (followUpdate.timeout !== null) clearTimeout(followUpdate.timeout);
      followUpdate.timeout = null;
      followUpdate.pendingSegId = null;
      followUpdate.hasPending = false;
      if (focusOutTimer) clearTimeout(focusOutTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('focusout', handleFocusOut);
      }
    };
  }, [isPlaying, subscribePlayhead]);

  const getSegTimeBounds = (seg) => {
    const { start, end } = resolveSegmentTimeBounds(seg);
    return { start, end, dur: Math.max(0.1, end - start) };
  };

  // Check if user is currently typing in textarea to prevent jarring cursor shifts
  const isEditingTextarea = Boolean(
    typeof document !== 'undefined' &&
    document.activeElement &&
    document.activeElement.tagName === 'TEXTAREA' &&
    document.activeElement.closest('.inspector-card-group')
  );

  // During active playback, keep using the auto-followed live segment (subscribePlayhead already freezes
  // updates while typing in Inspector, so focusing a textarea never snaps back to a stale selectedSegmentId).
  const effectiveSelectedSegmentId = (isPlaying && livePlaybackSegId !== null && livePlaybackSegId !== undefined)
    ? livePlaybackSegId
    : selectedSegmentId;

  // Find dialogue segment directly under playhead line | (currentTime)
  // PERF: Skip 666-segment linear scan during active playback — only compute when paused/seeking
  const playheadSegmentIndex = (scriptData?.segments && Number.isFinite(currentTime) && !isPlaying)
    ? scriptData.segments.findIndex((seg) => {
        const { start, end } = getSegTimeBounds(seg);
        return currentTime >= start && currentTime <= end;
      })
    : -1;

  const explicitSegmentIndex = scriptData?.segments
    ? scriptData.segments.findIndex((s, idx) => {
        if (effectiveSelectedSegmentId === null || effectiveSelectedSegmentId === undefined) return false;
        if (s._uid && String(s._uid) === String(effectiveSelectedSegmentId)) return true;
        if (s.id !== undefined && s.id !== null && String(s.id) === String(effectiveSelectedSegmentId)) return true;
        if (s.segmentId !== undefined && s.segmentId !== null && String(s.segmentId) === String(effectiveSelectedSegmentId)) return true;
        if (typeof effectiveSelectedSegmentId === 'number' && (idx === effectiveSelectedSegmentId || idx + 1 === effectiveSelectedSegmentId)) return true;
        if (/^\d+$/.test(String(effectiveSelectedSegmentId))) {
          const num = parseInt(effectiveSelectedSegmentId, 10);
          if (idx === num || idx + 1 === num) return true;
        }
        return false;
      })
    : -1;

  // When user manually selects a segment, preserve that selection when paused so editing and typing are 100% stable.
  // Fall back to playhead segment if no explicit segment is selected
  const selectedSegmentIndex = (isEditingTextarea && explicitSegmentIndex !== -1)
    ? explicitSegmentIndex
    : (explicitSegmentIndex !== -1 ? explicitSegmentIndex : playheadSegmentIndex);

  const selectedSegment = selectedSegmentIndex !== -1 ? scriptData.segments[selectedSegmentIndex] : null;

  // Preload at most 2 voice variants for the currently selected clip, aborting on switch
  useEffect(() => {
    if (!selectedSegment?.voiceAudioVariants) return undefined;
    const controller = new AbortController();
    const variantUrls = Object.values(selectedSegment.voiceAudioVariants)
      .map((v) => v?.audioUrl)
      .filter(Boolean)
      .slice(0, 2);
    variantUrls.forEach((url) => {
      fetch(url, { cache: 'force-cache', signal: controller.signal }).catch(() => {});
    });
    return () => controller.abort();
  }, [selectedSegment?.id, selectedSegment?.voiceAudioVariants]);

  // When video is playing, avoid thrashing selectedSegmentId to prevent layout freezes and stuttering.
  // Segment selection is reserved for user clicks while editing or paused.

  const editingOriginalTextRef = useRef({});
  const debounceTimerRef = useRef({});
  const [regenStatusMap, setRegenStatusMap] = useState({}); // { [segKey]: 'text_updated' | 'generating' | 'voice_updated' | 'error' | 'ready' }
  const voiceSwitchSeqRef = React.useRef({});
  useEffect(() => {
    setRegeneratingId(null);
    setRegenStatusMap({});
    setRegenCooldownMap({});
  }, [regenScope]);
  const [autoplayBlockedId, setAutoplayBlockedId] = useState(null);
  const [playbackErrorMap, setPlaybackErrorMap] = useState({});

  const [editingSpeakerKey, setEditingSpeakerKey] = useState(null);
  const [editingSpeakerName, setEditingSpeakerName] = useState('');

  // Active characters that actually speak in the current episode script
  const activeEpisodeSpeakers = useMemo(() => {
    const segments = scriptData?.segments || [];
    const isPlaceholderName = (raw) => {
      const s = String(raw || '').trim().toLowerCase();
      return !s || s === 'unknown' || s === 'តួអង្គ' || s === 'តួ' || s === 'speaker' || /^speaker[\s_-]*\d+$/i.test(s);
    };
    const isPositionalId = (sid) => /^(?:spk_ocr_\d+|spk_\d+|spk_1|spk_default|spk)$/i.test(String(sid || '').trim());

    if (!segments.length) {
      if (Array.isArray(activeSeries?.glossary?.characters) && activeSeries.glossary.characters.length > 0) {
        const seenGlossaryKeys = new Set();
        return activeSeries.glossary.characters
          .filter((ch) => ch && !isPlaceholderName(ch.khmerName || ch.name))
          .map((ch, gIdx) => {
            const currentVoice = ch.voiceId || ch.khmerVoiceId || settings?.voiceId || 'km-KH-PisethNeural';
            const isVoiceFemale = String(currentVoice).toLowerCase().includes('sreymom');
            const isCharacterFemale = (ch.gender === 'female' || ch.gender === 'FEMALE');
            const baseKey = ch.speakerId || ch.id || ch.name || `glossary_${gIdx}`;
            const uniqueKey = seenGlossaryKeys.has(baseKey) ? `${baseKey}__${gIdx}` : baseKey;
            seenGlossaryKeys.add(uniqueKey);
            return {
              key: uniqueKey,
              characterId: ch.characterId || ch.id || null,
              name: ch.khmerName || ch.name,
              rawName: ch.name || ch.khmerName,
              isUnresolved: false,
              reviewNeeded: false,
              count: 0,
              voiceId: currentVoice,
              isVoiceFemale,
              isFemale: isVoiceFemale,
              isCharacterFemale,
              userOverridden: Boolean(ch.userOverridden || ch.manualCharacterOverridden),
            };
          });
      }
      return [];
    }

    const speakerBuckets = new Map();
    segments.forEach((seg, idx) => {
      const rawName = (seg.speaker || seg.speakerName || 'តួអង្គ').trim();
      const placeholder = isPlaceholderName(rawName);
      const explicitSpkId = seg.speakerId && String(seg.speakerId).trim();
      // Group strictly by character/speaker identity (never collapse different unresolved or distinct characters together)
      const groupKey = explicitSpkId || seg.characterId || (placeholder ? `spk_unresolved_${seg.id ?? idx + 1}` : rawName);

      if (!speakerBuckets.has(groupKey)) {
        speakerBuckets.set(groupKey, {
          groupKey,
          rawName,
          characterId: seg.characterId || null,
          count: 0,
          segs: [],
        });
      }
      const bucket = speakerBuckets.get(groupKey);
      bucket.count += 1;
      bucket.segs.push(seg);
      if (!placeholder && isPlaceholderName(bucket.rawName)) {
        bucket.rawName = rawName;
      }
    });

    const list = [];
    for (const bucket of speakerBuckets.values()) {
      const { groupKey, rawName, count, segs } = bucket;
      const firstSeg = segs[0] || {};
      const placeholder = isPlaceholderName(rawName);
      const reg = (speakerRegistry && (
        speakerRegistry[groupKey] ||
        (!placeholder ? speakerRegistry[rawName] : null) ||
        Object.values(speakerRegistry).find((r) => r && (
          r.speakerId === groupKey ||
          r.id === groupKey ||
          (bucket.characterId && r.characterId === bucket.characterId) ||
          (!placeholder && (r.name === rawName || r.speakerName === rawName))
        ))
      )) || {};

      const currentVoice = firstSeg.voiceOverride || reg.voiceId || reg.khmerVoiceId || firstSeg.khmerVoiceId || firstSeg.voiceId || settings?.voiceId || 'km-KH-PisethNeural';
      const isVoiceFemale = String(currentVoice).toLowerCase().includes('sreymom');
      const resolvedCharGender = resolveSegmentGender({
        voiceGender: reg.voiceGender || firstSeg.voiceGender,
        speakerGender: reg.speakerGender || firstSeg.speakerGender,
        gender: reg.gender || firstSeg.gender,
        voiceId: currentVoice,
        voiceOverride: firstSeg.voiceOverride,
        voiceAssignmentSource: reg.voiceAssignmentSource || firstSeg.voiceAssignmentSource,
        isFallback: reg.isFallback || firstSeg.isFallback,
        speakerStatus: firstSeg.speakerStatus,
      });
      const isCharacterFemale = resolvedCharGender === 'FEMALE';
      const isCharacterUnknown = resolvedCharGender === 'UNKNOWN';
      const anyReviewNeeded = segs.some((s) => Boolean(s.speakerReviewNeeded || s.unverifiedSpeaker || s.speakerStatus === 'review_needed' || s.isFallback));
      const isUnresolved = placeholder || isCharacterUnknown || (anyReviewNeeded && isPositionalId(groupKey));
      const shortId = String(bucket.characterId || groupKey || '').replace(/^char_|^spk_/i, '');
      const displayLabel = !placeholder
        ? rawName
        : `មិនស្គាល់ (${shortId.length > 12 ? shortId.slice(-10) : shortId})`;

      list.push({
        key: groupKey || reg.speakerId || reg.id,
        characterId: bucket.characterId || reg.characterId || null,
        name: displayLabel,
        rawName: placeholder ? '' : rawName,
        isUnresolved,
        reviewNeeded: Boolean(placeholder || anyReviewNeeded || reg.reviewNeeded),
        recognitionConfidence: firstSeg.recognitionConfidence ?? firstSeg.speakerConfidence ?? reg.recognitionConfidence ?? reg.genderConfidence ?? null,
        count,
        voiceId: currentVoice,
        isVoiceFemale,
        isFemale: isVoiceFemale,
        characterGender: resolvedCharGender,
        isCharacterFemale,
        isCharacterUnknown,
        userOverridden: Boolean(reg.userOverridden || reg.manualCharacterOverridden || segs.some((s) => s.userOverridden)),
      });
    }

    // Sort by line count descending so main speakers appear first
    return list.sort((a, b) => b.count - a.count);
  }, [scriptData?.segments, speakerRegistry, settings?.voiceId, activeSeries?.glossary?.characters]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      Object.values(debounceTimerRef.current).forEach((t) => clearTimeout(t));
    };
  }, []);

  // Stop segment audio if user switches to a different segment
  useEffect(() => {
    if (segmentAudioRef.current && playingSegmentId !== null) {
      const currentId = String(selectedSegment?.id ?? selectedSegmentIndex);
      if (String(playingSegmentId) !== currentId) {
        releaseSegmentAudio();
        setPlayingSegmentId(null);
      }
    }
  }, [selectedSegment?.id, selectedSegmentIndex, playingSegmentId]);

  const handleSegmentTextChange = useCallback((segIdx, newText) => {
    if (!scriptData?.segments) return;
    const targetSeg = scriptData.segments[segIdx];
    const segKey = String(targetSeg?.id ?? segIdx);
    if (editingOriginalTextRef.current[segKey] === undefined) {
      editingOriginalTextRef.current[segKey] = targetSeg?.khmer || targetSeg?.khmerText || '';
    }

    setRegenStatusMap((prev) => ({ ...prev, [segKey]: 'text_updated' }));

    // Save text to state immediately with autoRegen: false (no auto TTS audio generation)
    if (onUpdateSegmentText) {
      onUpdateSegmentText(targetSeg?.id || segIdx, newText, false, segIdx);
    } else if (onUpdateScript) {
      const updated = [...scriptData.segments];
      updated[segIdx] = {
        ...updated[segIdx],
        khmer: newText,
        khmerText: newText,
        khmerTranslatedText: newText,
        textKh: newText,
        audioOutdated: true,
      };
      onUpdateScript({
        ...scriptData,
        segments: updated,
      });
    }

    if (debounceTimerRef.current[segKey]) {
      clearTimeout(debounceTimerRef.current[segKey]);
      delete debounceTimerRef.current[segKey];
    }
  }, [scriptData, onUpdateSegmentText, onUpdateScript]);

  const handleSegmentTextBlur = useCallback(async (segIdx, explicitText = null) => {
    if (!scriptData?.segments) return;
    const targetSeg = scriptData.segments[segIdx];
    if (!targetSeg) return;

    const segKey = String(targetSeg?.id ?? segIdx);

    if (debounceTimerRef.current[segKey]) {
      clearTimeout(debounceTimerRef.current[segKey]);
      delete debounceTimerRef.current[segKey];
    }

    const currentText = (explicitText !== null && explicitText !== undefined)
      ? String(explicitText).trim()
      : (targetSeg.khmer || targetSeg.khmerText || '').trim();

    if (!currentText) return;

    const origText = editingOriginalTextRef.current[segKey];
    const hasChanged = origText !== undefined ? origText.trim() !== currentText : false;

    // Only persist text to state; DO NOT trigger TTS voice generation automatically!
    // The user will click the Generate button manually when ready.
    if (hasChanged) {
      if (onUpdateSegmentText) {
        await onUpdateSegmentText(targetSeg.id || segIdx, currentText, false, segIdx);
      }
      setRegenStatusMap((prev) => ({ ...prev, [segKey]: 'text_updated' }));
    }
  }, [scriptData, onUpdateSegmentText]);

  const handleSegmentChineseChange = useCallback((segIdx, newChineseText) => {
    if (!scriptData?.segments) return;
    const targetSeg = scriptData.segments[segIdx];
    if (!targetSeg) return;

    const chinesePatch = {
      originalChineseText: newChineseText,
      chineseText: newChineseText,
      originalText: newChineseText,
      original: newChineseText,
      chinese: newChineseText,
      textZh: newChineseText,
    };
    const updated = [...scriptData.segments];
    updated[segIdx] = {
      ...updated[segIdx],
      ...chinesePatch,
    };
    if (onUpdateScript) {
      onUpdateScript({
        ...scriptData,
        segments: updated,
      });
    }
    if (seriesId && episodeId) {
      const syncedAt = Math.max(Date.now(), Number(scriptData?.updatedAt || 0) + 1);
      saveTimelineOperationToLocalStorage(seriesId, episodeId, {
        segments: updated,
        updatedAt: syncedAt,
        invalidateMaster: false,
      });
      persistSegmentPatchReliably({
        seriesId,
        episodeId,
        seg: updated[segIdx],
        segIdx,
        patch: chinesePatch,
        updatedAt: syncedAt,
        contextLabel: 'SegmentChineseEdit',
      });
    }
  }, [scriptData, onUpdateScript, seriesId, episodeId]);

  const handleClipVoiceChange = useCallback(async (segIdOrIndex, newVoiceId, targetIndex = null, autoRegen = true) => {
    if (onUpdateSegmentVoice) {
      const effectiveIndex = typeof targetIndex === 'number' ? targetIndex : selectedSegmentIndex;
      const liveSegs = segmentsRef.current || scriptData?.segments || [];
      const seg = liveSegs[effectiveIndex] || liveSegs.find((s, idx) => String(s?.id ?? idx) === String(segIdOrIndex));
      const segKey = String(seg?.id ?? segIdOrIndex ?? effectiveIndex);
      const scopeAtStart = regenScope;
      const requestSeq = (voiceSwitchSeqRef.current[segKey] || 0) + 1;
      voiceSwitchSeqRef.current[segKey] = requestSeq;
      const isCurrentRequest = () => (
        voiceSwitchSeqRef.current[segKey] === requestSeq &&
        activeRegenScopeRef.current === scopeAtStart
      );
      const wasPlaying = String(playingSegmentId) === String(seg?.id ?? effectiveIndex);
      if (wasPlaying && segmentAudioRef.current) {
        releaseSegmentAudio();
        setPlayingSegmentId(null);
      }
      const wasAutoFitted = isSegmentAutoFitted(seg);
      const activeSpeed = seg?.userCustomSpeed ? seg.speed : (wasAutoFitted ? 'normal' : (settings?.speed || 'normal'));
      const isCached = Boolean(
        seg &&
        isVerifiedVoiceVariantHit(seg?.voiceAudioVariants?.[newVoiceId], {
          targetVoiceId: newVoiceId,
          currentText: (seg.khmer || seg.khmerText || seg.khmerTranslatedText || '').trim(),
          speed: activeSpeed,
          autoStretch: wasAutoFitted ? true : false,
          appliedSpeed: seg.userCustomSpeed ? seg.speed : undefined,
          pitch: seg.pitch || '+0Hz',
          deliveryType: seg.deliveryType || 'out_loud',
          audioEffect: seg.audioEffect || (seg.deliveryType === 'inner_thought' ? 'inner_thought_reverb' : 'none'),
          effectConfig: seg.effectConfig || null,
          slotStartSec: seg.startSec ?? seg.audioStartSec,
          slotEndSec: seg.endSec,
        })
      );
      setRegenStatusMap((prev) => ({ ...prev, [segKey]: isCached ? 'ready' : 'generating' }));
      try {
        const result = await onUpdateSegmentVoice(segIdOrIndex, newVoiceId, autoRegen, effectiveIndex);
        if (isCurrentRequest()) {
          setRegenStatusMap((prev) => ({ ...prev, [segKey]: result ? 'ready' : 'error' }));
        }
        return result;
      } catch (error) {
        if (isCurrentRequest()) {
          setRegenStatusMap((prev) => ({ ...prev, [segKey]: 'error' }));
        }
        throw error;
      }
    }
  }, [onUpdateSegmentVoice, selectedSegmentIndex, scriptData?.segments, settings?.speed, playingSegmentId, regenScope]);

  const handleClipSpeedChange = useCallback((segIdOrIndex, newSpeed, targetIndex = null) => {
    if (!onUpdateSegmentSpeed) return;
    const effectiveIndex = typeof targetIndex === 'number' ? targetIndex : selectedSegmentIndex;
    const segment = scriptData?.segments?.[effectiveIndex];
    const fileSpeed = Number(segment?.audioFileSpeed || segment?.appliedSpeed || 1);
    if (String(playingSegmentId) === String(segIdOrIndex) && segmentAudioRef.current) {
      if ('preservesPitch' in segmentAudioRef.current) segmentAudioRef.current.preservesPitch = true;
      if ('mozPreservesPitch' in segmentAudioRef.current) segmentAudioRef.current.mozPreservesPitch = true;
      if ('webkitPreservesPitch' in segmentAudioRef.current) segmentAudioRef.current.webkitPreservesPitch = true;
      segmentAudioRef.current.playbackRate = getSegmentRelativePlaybackRate(newSpeed, fileSpeed);
    }

    Promise.resolve(onUpdateSegmentSpeed(segIdOrIndex, newSpeed, false, effectiveIndex))
      .catch((error) => console.warn('[AudioPlayback] Failed to apply clip speed:', error));
  }, [onUpdateSegmentSpeed, selectedSegmentIndex, scriptData?.segments, playingSegmentId]);

  // Verified voices list with safe fallback
  const allVoices = (voiceCatalog?.voices && voiceCatalog.voices.length > 0)
    ? voiceCatalog.voices
    : DEFAULT_SUPPORTED_VOICES;

  const currentVoice = allVoices.find((v) => v.id.toLowerCase() === (settings.voiceId || '').toLowerCase()) ||
    allVoices[0];

  // Context-Aware 3-Tab Right Inspector ('clip' | 'audio' | 'visual')
  const [inspectorTab, setInspectorTab] = useState('clip');
  const prevSelectionKeyRef = useRef(null);

  // Collapsible Accordion sections (kept for smooth sub-section toggles)
  const [openSections, setOpenSections] = useState({
    clip: true,
    characters: true,
    mixing: true,
    export: true,
  });

  const toggleSection = (key) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // Auto-focus Clip tab ONLY when user explicitly selects a different segment/clip on Timeline
  useEffect(() => {
    const selKey = selectedSegmentId !== null && selectedSegmentId !== undefined
      ? `seg:${selectedSegmentId}`
      : (selectedClip?.id ? `clip:${selectedClip.id}` : null);
    if (selKey && selKey !== prevSelectionKeyRef.current) {
      setInspectorTab('clip');
      setOpenSections((prev) => ({ ...prev, clip: true }));
    }
    prevSelectionKeyRef.current = selKey;
  }, [selectedSegmentId, selectedClip?.id]);

  const voiceAudioRef = useRef(null);
  const bgAudioRef = useRef(null);
  const testAudioCtxRef = useRef(null);
  const voiceGainNodeRef = useRef(null);
  const bgGainNodeRef = useRef(null);
  const segmentAudioRef = useRef(null);
  const segmentAudioEffectRef = useRef({ ctx: null, source: null, chain: null });
  const segmentAudioStallTimerRef = useRef(null);
  const segmentAudioFallbackAbortRef = useRef(null);
  const segmentAudioFallbackTimerRef = useRef(null);
  const segmentAudioObjectUrlRef = useRef(null);
  const liveTestDuckRef = useRef(null);
  const liveTestKhmerRef = useRef(null);

  const voiceUrl = previewAudioUrl;
  const customBgmCandidate = (settings?.enableCustomBgm && settings?.customBgmUrl) ? settings.customBgmUrl : null;
  const desiredCleanPreset = (!settings?.youtubeSafeAudio && activeEpisode?.separationPreset)
    ? activeEpisode.separationPreset
    : 'turbo';
  const resolvedCleanBgm = resolveEpisodeBgmForPreset(activeEpisode, desiredCleanPreset);
  const cleanBgmCandidate = !settings?.youtubeSafeAudio ? (resolvedCleanBgm?.bgmAudioUrl || null) : null;
  const bgUrl = customBgmCandidate || cleanBgmCandidate ||
    (settings?.youtubeSafeAudio ? null : (selectedVideo ? selectedVideo.videoUrl : null));
  const speakingIntervals = useMemo(
    () => buildSpeakingIntervals(scriptData?.segments),
    [scriptData?.segments]
  );
  const latestSettingsRef = useRef(settings);
  latestSettingsRef.current = settings;

  const applyLiveTestVolumes = useCallback((duckOverride = null, khmerOverride = null) => {
    const cur = latestSettingsRef.current || {};
    const hasCustomLoop = Boolean(cur.enableCustomBgm && cur.customBgmUrl);
    const isYtSafe = Boolean(cur.youtubeSafeAudio && !hasCustomLoop);
    const duckVal = duckOverride !== null && Number.isFinite(Number(duckOverride))
      ? Math.max(0, Math.min(2, Number(duckOverride)))
      : (liveTestDuckRef.current !== null ? liveTestDuckRef.current : getCanonicalBgVolume(cur, 0.15));
    const khmerVal = khmerOverride !== null && Number.isFinite(Number(khmerOverride))
      ? Math.max(0, Math.min(2.0, Number(khmerOverride)))
      : (liveTestKhmerRef.current !== null ? liveTestKhmerRef.current : getCanonicalKhmerVolume(cur, 1.3));

    if (voiceGainNodeRef.current) {
      try {
        const ctx = testAudioCtxRef.current;
        if (ctx) voiceGainNodeRef.current.gain.setValueAtTime(khmerVal <= 0.01 ? 0 : khmerVal, ctx.currentTime);
        else voiceGainNodeRef.current.gain.value = khmerVal <= 0.01 ? 0 : khmerVal;
      } catch (_) {}
    } else if (voiceAudioRef.current) {
      voiceAudioRef.current.muted = khmerVal <= 0.01;
      voiceAudioRef.current.volume = Math.min(1.0, Math.max(0, khmerVal));
    }

    const setTestElementGain = (element, gainNode, gain) => {
      if (!element) return;
      const effectiveGain = isYtSafe ? 0 : Math.max(0, Math.min(2, Number(gain) || 0));
      element.muted = effectiveGain <= 0.001;
      if (gainNode) {
        const ctx = testAudioCtxRef.current;
        if (ctx) {
          try { gainNode.gain.setTargetAtTime(effectiveGain, ctx.currentTime, 0.02); } catch { gainNode.gain.value = effectiveGain; }
        } else {
          gainNode.gain.value = effectiveGain;
        }
        if (element.volume !== 1) element.volume = 1;
      } else {
        element.volume = Math.min(1, effectiveGain);
      }
    };

    setTestElementGain(bgAudioRef.current, bgGainNodeRef.current, duckVal);
  }, []);

  // Real-time 60fps volume update while dragging Audio Mix sliders during "ស្តាប់សាកល្បង (Mix)"
  useEffect(() => {
    return subscribeDraftPreview(['duckingVolume', 'khmerVolume'], ({ key, value, cleared }) => {
      if (key === 'duckingVolume') {
        liveTestDuckRef.current = cleared ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
        applyLiveTestVolumes(liveTestDuckRef.current, null);
      } else if (key === 'khmerVolume') {
        liveTestKhmerRef.current = cleared ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
        applyLiveTestVolumes(null, liveTestKhmerRef.current);
      }
    });
  }, [applyLiveTestVolumes]);

  const handleChange = (field, value) => {
    const patch = (field && typeof field === 'object' && !Array.isArray(field))
      ? { ...field }
      : { [field]: value };
    const hasDuck = Object.prototype.hasOwnProperty.call(patch, 'duckingVolume');
    const hasBg = Object.prototype.hasOwnProperty.call(patch, 'bgVolume');
    if (hasDuck && !hasBg) {
      patch.bgVolume = patch.duckingVolume;
    } else if (hasBg && !hasDuck) {
      patch.duckingVolume = patch.bgVolume;
    }
    const nextSettings = stripDerivedVoiceSettingGroups({
      ...(latestSettingsRef.current || {}),
      ...patch,
    });
    latestSettingsRef.current = nextSettings;
    onUpdateSettings(nextSettings);

    if (Object.prototype.hasOwnProperty.call(patch, 'khmerVolume')) {
      liveTestKhmerRef.current = null;
      applyLiveTestVolumes(null, patch.khmerVolume);
    }
    if (hasDuck || hasBg || Object.prototype.hasOwnProperty.call(patch, 'youtubeSafeAudio')) {
      liveTestDuckRef.current = null;
      applyLiveTestVolumes(getCanonicalBgVolume(nextSettings, 0.15), null);
    }
  };

  const stopTestAudio = () => {
    if (voiceAudioRef.current) {
      voiceAudioRef.current.ontimeupdate = null;
      voiceAudioRef.current.onended = null;
      voiceAudioRef.current.onerror = null;
      try {
        voiceAudioRef.current.pause();
        voiceAudioRef.current.removeAttribute('src');
        voiceAudioRef.current.load();
      } catch (_) {}
      voiceAudioRef.current = null;
    }
    if (bgAudioRef.current) {
      try {
        bgAudioRef.current.pause();
        bgAudioRef.current.removeAttribute('src');
        bgAudioRef.current.load();
      } catch (_) {}
      bgAudioRef.current = null;
    }
    if (voiceGainNodeRef.current) {
      try { voiceGainNodeRef.current.disconnect(); } catch {}
      voiceGainNodeRef.current = null;
    }
    if (bgGainNodeRef.current) {
      try { bgGainNodeRef.current.disconnect(); } catch {}
      bgGainNodeRef.current = null;
    }
    if (testAudioCtxRef.current) {
      try { testAudioCtxRef.current.close(); } catch {}
      testAudioCtxRef.current = null;
    }
    setIsPlayingTest(false);
  };

  useEffect(() => {
    stopTestAudio();
    if (segmentAudioRef.current) {
      releaseSegmentAudio();
      setPlayingSegmentId(null);
    }
  }, [settings.voiceId, settings.speed]);

  const handleToggleTest = async () => {
    if (isPlayingTest) {
      stopTestAudio();
      return;
    }

    if (!voiceUrl) {
      alert('សូមចុច "Generate Khmer Voice (TTS)" ជាមុនសិនដើម្បីបង្កើតសំឡេងខ្មែរ AI!');
      return;
    }

    if (segmentAudioRef.current) {
      releaseSegmentAudio();
      setPlayingSegmentId(null);
    }

    try {
      const vAudio = new Audio();
      vAudio.crossOrigin = 'anonymous';
      vAudio.src = resolveMediaUrl(voiceUrl);
      voiceAudioRef.current = vAudio;

      const curSettings = latestSettingsRef.current || settings || {};
      const khmerBoost = getCanonicalKhmerVolume(curSettings, 1.3);
      const hasCustomLoop = Boolean(curSettings.enableCustomBgm && curSettings.customBgmUrl);
      // Wire Web Audio GainNode so 20%–200% boost & real-time slider dragging actually work!
      let audioContext = null;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          audioContext = new AudioCtx();
          testAudioCtxRef.current = audioContext;
          audioContext.resume().catch((error) => console.warn('Audio test context resume:', error.message));
        }
      } catch (error) {
        console.warn('Audio test Web Audio setup unavailable; using native volume:', error.message);
      }
      const wireGainNode = (element, nodeRef, initialGain) => {
        const safeGain = Math.max(0, Math.min(2, Number(initialGain) || 0));
        if (audioContext) {
          try {
            const source = audioContext.createMediaElementSource(element);
            const gainNode = audioContext.createGain();
            gainNode.gain.setValueAtTime(safeGain, audioContext.currentTime);
            source.connect(gainNode);
            gainNode.connect(audioContext.destination);
            nodeRef.current = gainNode;
            element.volume = 1;
            element.muted = safeGain <= 0.001;
            return;
          } catch (error) {
            console.warn('Audio test gain node unavailable; using native volume:', error.message);
          }
        }
        element.muted = safeGain <= 0.001;
        element.volume = Math.min(1, safeGain);
      };
      wireGainNode(vAudio, voiceGainNodeRef, khmerBoost);

      // If previewAudioUrl is a single segment MP3 (fallback when monolithic fullAudioUrl is absent),
      // align BGM start offset to that segment's actual timeline start time.
      const matchedSeg = Array.isArray(scriptData?.segments)
        ? scriptData.segments.find((s) => s?.audioUrl && s.audioUrl === voiceUrl)
        : null;
      const bgStartSec = matchedSeg
        ? (typeof matchedSeg.audioStartSec === 'number' ? matchedSeg.audioStartSec : (typeof matchedSeg.startSec === 'number' ? matchedSeg.startSec : 0))
        : 0;
      const initialDuck = (curSettings.youtubeSafeAudio && !hasCustomLoop)
        ? 0
        : getCanonicalBgVolume(curSettings, 0.15);

      if (bgUrl) {
        try {
          const isAudioOnlyBg = /\.(wav|mp3|m4a|ogg|aac|flac)(\?|$)/i.test(bgUrl);
          const bAudio = isAudioOnlyBg ? new Audio() : document.createElement('video');
          bAudio.crossOrigin = 'anonymous';
          bAudio.preload = 'auto';
          bAudio.src = resolveMediaUrl(bgUrl);
          bAudio.loop = Boolean(hasCustomLoop);
          bAudio.muted = true;
          bgAudioRef.current = bAudio;
          wireGainNode(bAudio, bgGainNodeRef, initialDuck);

          vAudio.ontimeupdate = () => {
            const liveCur = latestSettingsRef.current || {};
            const liveDuck = liveTestDuckRef.current !== null
              ? liveTestDuckRef.current
              : getCanonicalBgVolume(liveCur, 0.15);
            const isSpeaking = matchedSeg || findIntervalAtTime(
              speakingIntervals,
              bgStartSec + vAudio.currentTime
            );
            const isSmartSelectiveBg = Boolean(
              !hasCustomLoop &&
              !liveCur.fightSfxOnly &&
              String(bgUrl || '').toLowerCase().includes('selective_clean_bgm.wav')
            );
            const targetVol = isSpeaking
              ? liveDuck
              : (isSmartSelectiveBg
                  ? Math.max(1.0, liveDuck)
                  : (liveDuck <= 0.05 ? liveDuck : liveDuck * 1.4));
            applyLiveTestVolumes(Math.min(2, Math.max(0, targetVol)), null);
          };

          if (bgStartSec > 0) {
            const seekBackgroundToStart = () => {
              try { bAudio.currentTime = Math.max(0, bgStartSec); } catch (error) {
                console.warn('Background preview seek:', error.message);
              }
            };
            bAudio.addEventListener('loadedmetadata', seekBackgroundToStart, { once: true });
            seekBackgroundToStart();
          }
          bAudio.play().catch(e => { if (e.name !== 'AbortError') console.warn('Background preview play:', e.message); });
        } catch (e) {
          console.warn('Background preview setup:', e);
        }
      }

      vAudio.currentTime = 0;
      vAudio.onended = () => stopTestAudio();
      vAudio.onerror = () => stopTestAudio();

      await vAudio.play();
      setIsPlayingTest(true);
      applyLiveTestVolumes();
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('Audio test playback failed:', err);
      }
      stopTestAudio();
    }
  };

  function releaseSegmentAudioEffect() {
    const eff = segmentAudioEffectRef.current;
    if (!eff) return;
    try { eff.source?.disconnect(); } catch (_) {}
    try { eff.chain?.disconnect(); } catch (_) {}
    if (eff.ctx && typeof eff.ctx.close === 'function' && eff.ctx.state !== 'closed') {
      eff.ctx.close().catch(() => {});
    }
    segmentAudioEffectRef.current = { ctx: null, source: null, chain: null };
  }

  function releaseSegmentAudio() {
    if (segmentAudioStallTimerRef.current !== null) {
      clearTimeout(segmentAudioStallTimerRef.current);
      segmentAudioStallTimerRef.current = null;
    }
    if (segmentAudioFallbackTimerRef.current !== null) {
      clearTimeout(segmentAudioFallbackTimerRef.current);
      segmentAudioFallbackTimerRef.current = null;
    }
    const fallbackAbortController = segmentAudioFallbackAbortRef.current;
    segmentAudioFallbackAbortRef.current = null;
    fallbackAbortController?.abort();
    releaseSegmentAudioEffect();
    const prev = segmentAudioRef.current;
    segmentAudioRef.current = null;
    if (prev) {
      prev.onended = null;
      prev.onerror = null;
      prev.onplaying = null;
      prev.ontimeupdate = null;
      prev.onstalled = null;
      prev.onwaiting = null;
      prev.oncanplay = null;
      prev.oncanplaythrough = null;
      try {
        prev.pause();
        prev.removeAttribute('src');
        prev.load();
      } catch (_) {}
    }
    const objectUrl = segmentAudioObjectUrlRef.current;
    segmentAudioObjectUrlRef.current = null;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  function playSegmentAudio(url, segId, isUserGesture = false, playbackRate = 1) {
    if (!url) return;
    const segKey = String(segId);
    if (String(playingSegmentId) === segKey && segmentAudioRef.current && !segmentAudioRef.current.paused) {
      releaseSegmentAudio();
      setPlayingSegmentId(null);
      return;
    }
    stopTestAudio();
    releaseSegmentAudio();

    if (isUserGesture) {
      setAutoplayBlockedId((prev) => (prev === segKey ? null : prev));
    }
    setPlaybackErrorMap((prev) => {
      const next = { ...prev };
      delete next[segKey];
      return next;
    });

    // Direct HTML5 <audio> audition (never routed through a potentially suspended AudioContext)
    const audio = new Audio();
    audio.crossOrigin = 'anonymous';
    const safeRate = Number.isFinite(playbackRate) && playbackRate > 0
      ? Math.min(4.0, Math.max(0.25, playbackRate))
      : 1.0;
    audio.preload = 'auto';
    audio.volume = 1.0;
    audio.muted = false;
    if ('preservesPitch' in audio) audio.preservesPitch = true;
    if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = true;
    if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
    audio.playbackRate = safeRate;
    audio.src = resolveMediaUrl(url);
    const resolvedAudioUrl = audio.src;
    segmentAudioRef.current = audio;
    setPlayingSegmentId(segId);

    // Real-time Web Audio reverb for dry inner_thought audition (without muting when AudioContext is suspended)
    const matchedSeg = Array.isArray(scriptData?.segments)
      ? scriptData.segments.find((s) => String(s?.id) === segKey || String(s?._uid) === segKey || s?.audioUrl === url)
      : null;
    if (shouldApplyRealtimeInnerThoughtReverb(matchedSeg, url) && typeof window !== 'undefined') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        try {
          const ctx = new AudioCtx();
          const attachChain = () => {
            if (segmentAudioRef.current !== audio || segmentAudioEffectRef.current.source || ctx.state !== 'running') return;
            try {
              const source = ctx.createMediaElementSource(audio);
              const chain = createInnerThoughtEffectChain(ctx, ctx.destination, matchedSeg?.effectConfig || null);
              if (chain) {
                source.connect(chain.input);
                segmentAudioEffectRef.current = { ctx, source, chain };
              } else {
                source.connect(ctx.destination);
                segmentAudioEffectRef.current = { ctx, source, chain: null };
              }
            } catch (_err) {}
          };
          segmentAudioEffectRef.current = { ctx, source: null, chain: null };
          if (ctx.state === 'running') {
            attachChain();
          } else if (isUserGesture && typeof ctx.resume === 'function') {
            ctx.resume().then(attachChain).catch(() => {});
          }
        } catch (_err) {}
      }
    }

    let lastProgressTime = 0;
    let hasProgressed = false;
    let blobFallbackAttempted = false;
    let blobFallbackInProgress = false;
    const INITIAL_STALL_TIMEOUT_MS = 6000;
    const MID_PLAYBACK_STALL_TIMEOUT_MS = 4000;
    const MAX_AUDITION_BLOB_BYTES = 16 * 1024 * 1024;

    const clearStallTimer = () => {
      if (segmentAudioStallTimerRef.current !== null) {
        clearTimeout(segmentAudioStallTimerRef.current);
        segmentAudioStallTimerRef.current = null;
      }
    };

    const failAndReset = (reason, detail = null) => {
      if (segmentAudioRef.current !== audio) return;
      console.error(`[AudioPlayback] ❌ Segment #${segId} audition failed/stalled:`, reason, {
        url,
        readyState: audio.readyState,
        networkState: audio.networkState,
        paused: audio.paused,
        currentTime: audio.currentTime,
        mediaError: audio.error ? { code: audio.error.code, message: audio.error.message } : null,
        detail,
      });
      releaseSegmentAudio();
      setPlayingSegmentId((prev) => (String(prev) === segKey ? null : prev));
      setPlaybackErrorMap((prev) => ({ ...prev, [segKey]: reason }));
    };

    const retryWithBlobFallback = async (reason, detail = null) => {
      if (blobFallbackAttempted || segmentAudioRef.current !== audio) return;
      blobFallbackAttempted = true;
      blobFallbackInProgress = true;
      clearStallTimer();

      const controller = new AbortController();
      segmentAudioFallbackAbortRef.current = controller;
      let fetchTimedOut = false;
      const fetchTimer = setTimeout(() => {
        fetchTimedOut = true;
        controller.abort();
      }, INITIAL_STALL_TIMEOUT_MS);
      segmentAudioFallbackTimerRef.current = fetchTimer;

      try {
        // Fetching a small clip once avoids Chromium's range-stream stall under socket contention.
        const response = await fetch(resolvedAudioUrl, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Audio fetch failed (${response.status})`);
        }
        const contentLength = Number(response.headers?.get?.('content-length') || 0);
        if (contentLength > MAX_AUDITION_BLOB_BYTES) {
          throw new Error('Audio clip is too large for blob fallback');
        }
        const blob = await response.blob();
        if (!blob.size || blob.size > MAX_AUDITION_BLOB_BYTES) {
          throw new Error('Audio clip is empty or too large for blob fallback');
        }
        if (segmentAudioRef.current !== audio || controller.signal.aborted) return;

        const objectUrl = URL.createObjectURL(blob);
        segmentAudioObjectUrlRef.current = objectUrl;
        audio.pause();
        audio.src = objectUrl;
        audio.currentTime = 0;
        lastProgressTime = 0;
        hasProgressed = false;
        armStallWatchdog('Audio blob retry stalled (>6s)', INITIAL_STALL_TIMEOUT_MS);
        audio.load();
        const playPromise = audio.play();
        if (playPromise !== undefined) {
          playPromise.catch(handlePlayError);
        }
      } catch (error) {
        if (segmentAudioRef.current !== audio || (controller.signal.aborted && !fetchTimedOut)) return;
        const failure = fetchTimedOut
          ? 'Audio blob fallback fetch timed out'
          : `${reason}; blob fallback failed: ${error.message || error}`;
        failAndReset(failure, detail || error);
      } finally {
        blobFallbackInProgress = false;
        if (segmentAudioFallbackTimerRef.current === fetchTimer) {
          clearTimeout(fetchTimer);
          segmentAudioFallbackTimerRef.current = null;
        }
        if (segmentAudioFallbackAbortRef.current === controller) {
          segmentAudioFallbackAbortRef.current = null;
        }
      }
    };

    const handlePlayError = (err) => {
      if (segmentAudioRef.current !== audio) return;
      if (err.name === 'NotAllowedError') {
        console.error(`[AudioPlayback] ⚠️ Autoplay blocked by browser for segment #${segId}:`, err);
        releaseSegmentAudio();
        setAutoplayBlockedId(segKey);
        setPlayingSegmentId((prev) => (String(prev) === segKey ? null : prev));
      } else if (err.name === 'AbortError') {
        releaseSegmentAudio();
        setPlayingSegmentId((prev) => (String(prev) === segKey ? null : prev));
      } else if (!blobFallbackAttempted && (err.name === 'NetworkError' || audio.error?.code === 2)) {
        void retryWithBlobFallback(err.message || 'Audio network error', err);
      } else {
        failAndReset(err.message || err.name || 'Play failed', err);
      }
    };

    const armStallWatchdog = (reasonLabel, timeoutMs = INITIAL_STALL_TIMEOUT_MS) => {
      clearStallTimer();
      const snapshotTime = audio.currentTime || 0;
      segmentAudioStallTimerRef.current = setTimeout(() => {
        segmentAudioStallTimerRef.current = null;
        if (segmentAudioRef.current !== audio) return;
        const advanced = (audio.currentTime || 0) > snapshotTime + 0.01;
        if (audio.ended) {
          releaseSegmentAudio();
          setPlayingSegmentId((prev) => (String(prev) === segKey ? null : prev));
          return;
        }
        if (advanced) return;
        if (!blobFallbackAttempted) {
          void retryWithBlobFallback(reasonLabel);
        } else {
          failAndReset(reasonLabel);
        }
      }, timeoutMs);
    };

    console.log(`[AudioPlayback] 🔊 Starting direct HTML5 audio audition for segment #${segId}:`, {
      url,
      volume: audio.volume,
      muted: audio.muted,
      playbackRate: audio.playbackRate,
      isUserGesture,
    });

    audio.onplaying = () => {
      if (segmentAudioRef.current !== audio) return;
      audio.muted = false;
      audio.volume = 1.0;
      if ('preservesPitch' in audio) audio.preservesPitch = true;
      audio.playbackRate = safeRate;
      if (!hasProgressed && !blobFallbackInProgress) {
        armStallWatchdog('Audio stalled (>6s without playback progress)', INITIAL_STALL_TIMEOUT_MS);
      }
    };

    audio.ontimeupdate = () => {
      if (segmentAudioRef.current !== audio) return;
      if ((audio.currentTime || 0) > lastProgressTime + 0.005) {
        lastProgressTime = audio.currentTime;
        hasProgressed = true;
        clearStallTimer();
      }
    };

    audio.onstalled = () => {
      if (segmentAudioRef.current !== audio || blobFallbackInProgress) return;
      armStallWatchdog(
        'Audio stream stalled without progress',
        hasProgressed ? MID_PLAYBACK_STALL_TIMEOUT_MS : INITIAL_STALL_TIMEOUT_MS
      );
    };

    audio.onwaiting = () => {
      if (segmentAudioRef.current !== audio || blobFallbackInProgress) return;
      armStallWatchdog(
        'Audio buffering stalled without progress',
        hasProgressed ? MID_PLAYBACK_STALL_TIMEOUT_MS : INITIAL_STALL_TIMEOUT_MS
      );
    };

    audio.oncanplay = clearStallTimer;
    audio.oncanplaythrough = clearStallTimer;

    audio.onended = () => {
      if (segmentAudioRef.current !== audio) return;
      releaseSegmentAudio();
      setPlayingSegmentId((prev) => (String(prev) === segKey ? null : prev));
    };

    audio.onerror = (e) => {
      if (segmentAudioRef.current !== audio) return;
      if (blobFallbackInProgress) return;
      const errMsg = audio.error?.message || `Audio decode/network error (code ${audio.error?.code ?? 'unknown'})`;
      if (audio.error?.code === 2 && !blobFallbackAttempted) {
        void retryWithBlobFallback(errMsg, e);
      } else {
        failAndReset(errMsg, e);
      }
    };

    armStallWatchdog('Audio playback timed out (>6s)', INITIAL_STALL_TIMEOUT_MS);

    const playPromise = audio.play();
    if (playPromise !== undefined) {
      playPromise.catch(handlePlayError);
    }
  }

  const handleSingleRegen = async (segId, targetIndex = null, overrideText = null) => {
    if (!onRegenerateSegment && !onUpdateSegmentText) return;
    const effectiveIndex = typeof targetIndex === 'number' ? targetIndex : selectedSegmentIndex;
    const segKey = String(segId);
    const requestKey = JSON.stringify([regenScope, segKey]);
    if (singleRegenInFlightRef.current.has(requestKey)) return;
    singleRegenInFlightRef.current.add(requestKey);
    const sameScope = () => activeRegenScopeRef.current === regenScope;
    setRegeneratingId(segId);
    setRegenStatusMap((prev) => ({ ...prev, [segKey]: 'generating' }));
    try {
      let res = null;
      if (onRegenerateSegment) {
        res = await onRegenerateSegment(segId, null, effectiveIndex, overrideText, deadline => {
          if (sameScope()) setRegenCooldownMap(prev => ({ ...prev, [segKey]: deadline }));
        });
      } else if (onUpdateSegmentText) {
        const seg = scriptData?.segments?.[effectiveIndex];
        const text = (typeof overrideText === 'string' && overrideText.trim())
          ? overrideText.trim()
          : (seg?.khmer || seg?.khmerText || '');
        res = await onUpdateSegmentText(segId, text, true, effectiveIndex);
      }
      if (!sameScope()) return;
      if (res?.cancelled) {
        setRegenStatusMap(prev => ({ ...prev, [segKey]: 'text_updated' }));
        return;
      }
      if (res && (res.audioUrl || res.audioPath || res.audioFile)) {
        setRegenStatusMap((prev) => ({ ...prev, [segKey]: 'voice_updated' }));
        if (selectedSegment && (String(selectedSegment.id) === segKey || selectedSegmentIndex === effectiveIndex)) {
          selectedSegment.textStatus = 'voice_updated';
          delete selectedSegment.regenError;
        }
        if (res.audioUrl && !isPlaying) {
          playSegmentAudio(res.audioUrl, segId);
        }
        setTimeout(() => {
          if (sameScope()) setRegenStatusMap((prev) => prev[segKey] === 'voice_updated' ? { ...prev, [segKey]: 'ready' } : prev);
        }, 4000);
      } else {
        setRegenStatusMap((prev) => ({ ...prev, [segKey]: 'error' }));
        if (selectedSegment && (String(selectedSegment.id) === segKey || selectedSegmentIndex === effectiveIndex)) {
          if (!selectedSegment.regenError) {
            selectedSegment.regenError = 'បង្កើតសំឡេងបរាជ័យ';
          }
        }
      }
    } catch (err) {
      if (!sameScope()) return;
      console.error('Manual regenerate error:', err);
      setRegenStatusMap((prev) => ({ ...prev, [segKey]: 'error' }));
      if (selectedSegment && (String(selectedSegment.id) === segKey || selectedSegmentIndex === effectiveIndex)) {
        selectedSegment.regenError = err?.message || 'បង្កើតសំឡេងបរាជ័យ';
      }
    } finally {
      singleRegenInFlightRef.current.delete(requestKey);
      if (sameScope()) setRegeneratingId(prev => String(prev) === segKey ? null : prev);
    }
  };

  const handleCopyCaption = () => {
    if (!scriptData) return;
    const lines = scriptData.segments?.map(s => s.khmer).filter(Boolean).join('\n\n') || '';
    const captionText = `${scriptData.title || 'រឿងភាគចិន សម្រាយជាភាសាខ្មែរ'}\n\n${scriptData.summary || ''}\n\n${lines}`;
    navigator.clipboard.writeText(captionText);
    setCopiedCaption(true);
    setTimeout(() => setCopiedCaption(false), 2500);
  };

  useEffect(() => {
    return () => {
      stopTestAudio();
      releaseSegmentAudio();
    };
  }, []);

  const renderVoiceOptions = () => (
    <>
      <optgroup label="ឃ្លាំង Microsoft Edge Neural (ពិសិដ្ឋ & ស្រីមុំ)" style={{ background: '#181A20', color: 'var(--accent-cyan)' }}>
        {allVoices.map(v => (
          <option key={v.id} value={v.id} style={{ background: '#1c1f26', color: '#fff' }}>
            {v.displayName || v.name}
          </option>
        ))}
      </optgroup>
    </>
  );

  const activeSegBadge = selectedSegment
    ? `#${selectedSegment.id ?? (selectedSegmentIndex >= 0 ? selectedSegmentIndex + 1 : '')}`
    : null;

  return (
    <div className="capcut-inspector-panel">
      {/* Context-Aware 3-Tab Inspector Header (Clip | Audio | Visual & Export) */}
      <div className="inspector-tabs-header" role="tablist" aria-label="Inspector Tabs">
        <button
          type="button"
          role="tab"
          data-testid="inspector-tab-clip"
          aria-selected={inspectorTab === 'clip'}
          className={`inspector-tab-btn ${inspectorTab === 'clip' ? 'active' : ''}`}
          onClick={() => setInspectorTab('clip')}
          title="កែសម្រួល Clip & ប្រយោគខ្មែរដែលកំពុងជ្រើស (Clip Inspector)"
        >
          <Scissors size={13} />
          <span>Clip</span>
          {activeSegBadge && <span className="inspector-tab-badge">{activeSegBadge}</span>}
        </button>

        <button
          type="button"
          role="tab"
          data-testid="inspector-tab-audio"
          aria-selected={inspectorTab === 'audio'}
          className={`inspector-tab-btn ${inspectorTab === 'audio' ? 'active' : ''}`}
          onClick={() => setInspectorTab('audio')}
          title="កំណត់សំឡេងតួអង្គ & លាយសំឡេង BGM/Ducking (Audio & Cast)"
        >
          <Volume2 size={13} />
          <span>សំឡេង</span>
        </button>

        <button
          type="button"
          role="tab"
          data-testid="inspector-tab-visual"
          aria-selected={inspectorTab === 'visual'}
          className={`inspector-tab-btn ${inspectorTab === 'visual' ? 'active' : ''}`}
          onClick={() => setInspectorTab('visual')}
          title="កំណត់ Subtitle, Blur, Logo, Sponsor & Export (Visual & Export)"
        >
          <Sparkles size={13} />
          <span>រូប &amp; Export</span>
        </button>
      </div>

      <div className="inspector-content">
        {/* TAB 1: Selected Clip & Dialogue Inspector */}
        {inspectorTab === 'clip' && (
          <ClipInspectorPanel
            activeSeries={activeSeries}
            seriesId={seriesId}
            episodeId={episodeId}
            speakerRegistry={speakerRegistry}
            isOpen={openSections.clip}
            onToggle={() => toggleSection('clip')}
            selectedSegment={selectedSegment}
            selectedSegmentIndex={selectedSegmentIndex}
            selectedClip={selectedClip}
            selectedClipKind={selectedClipKind}
            onSegmentTextChange={handleSegmentTextChange}
            onSegmentTextBlur={handleSegmentTextBlur}
            onSegmentChineseChange={handleSegmentChineseChange}
            onSingleRegen={handleSingleRegen}
            onTranslateSegment={onTranslateSegment}
            regeneratingId={regeneratingId}
            regenRetryAt={regenCooldownMap[String(selectedSegment?.id ?? selectedSegmentIndex)] || null}
            regenStatus={regenStatusMap[String(selectedSegment?.id ?? selectedSegmentIndex)] || selectedSegment?.textStatus}
            onSplitSegment={onSplitSegment}
            onClipVoiceChange={handleClipVoiceChange}
            pendingVoiceSwitches={pendingVoiceSwitches}
            onClipSpeedChange={handleClipSpeedChange}
            onAutoFitSegment={onAutoFitSegment}
            settings={settings}
            playingSegmentId={playingSegmentId}
            onPlaySegmentAudio={playSegmentAudio}
            onDeleteSegment={onDeleteSegment}
            currentTime={currentTime}
            onSplitClip={onSplitClip}
            onDeleteClip={onDeleteClip}
            scriptData={scriptData}
            onSelectSegment={onSelectSegment}
            onToggleMuteSegment={onToggleMuteSegment}
            onToggleMuteVideoClip={onToggleMuteVideoClip}
            onReleaseSegmentToAutoAlign={onReleaseSegmentToAutoAlign}
            videoClips={videoClips}
            autoplayBlocked={autoplayBlockedId === String(selectedSegment?.id ?? selectedSegmentIndex)}
            playbackError={playbackErrorMap[String(selectedSegment?.id ?? selectedSegmentIndex)]}
            onUpdateSpeakerVoice={onUpdateSpeakerVoice}
            onAutoSplitSegment={onAutoSplitSegment}
            onToggleDeliveryType={onToggleDeliveryType}
          />
        )}

        {/* TAB 2: Character Voice Mapping + Audio Mixing / Ducking */}
        {inspectorTab === 'audio' && (
          <>
            {activeEpisode && (
              <div
                className="inspector-card-group"
                style={{ padding: '8px', display: 'flex', justifyContent: 'flex-end' }}
              >
                <DubbingStepButton
                  step="voice"
                  episodes={[activeEpisode]}
                  variant="pill"
                  setupOptions={{ voiceId: settings?.voiceId || activeEpisode?.voiceSettings?.voiceId }}
                />
              </div>
            )}
            <div className="inspector-card-group" data-testid="inspector-character-mapping-card">
              <button
                type="button"
                className="inspector-accordion-trigger"
                onClick={() => toggleSection('characters')}
                aria-expanded={openSections.characters}
              >
                <span className="inspector-accordion-title">
                  <Users size={14} color="var(--primary-accent)" />
                  <span>តួសំឡេង (Cast Voices)</span>
                  {activeEpisodeSpeakers.length > 0 && (
                    <span style={{ fontSize: '0.72rem', opacity: 0.7, marginLeft: 4 }}>
                      ({activeEpisodeSpeakers.length})
                    </span>
                  )}
                </span>
                {openSections.characters ? <ChevronDown size={14} color="var(--text-dim)" /> : <ChevronRight size={14} color="var(--text-dim)" />}
              </button>
              {openSections.characters && (
                <div className="inspector-accordion-body">
                  <span className="section-label">
                    សំឡេងគោល (Default Voice)
                  </span>
                  <select
                    value={settings?.voiceId || currentVoice?.id || 'km-KH-PisethNeural'}
                    onChange={(e) => handleChange('voiceId', e.target.value)}
                    className="inspector-select"
                  >
                    {renderVoiceOptions()}
                  </select>
                  {onRescanCharacters && (
                    <div
                      data-testid="cast-rescan-controls"
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '6px',
                        marginTop: '8px',
                        marginBottom: '6px',
                      }}
                    >
                      <button
                        type="button"
                        data-testid="btn-rescan-episode-characters"
                        disabled={isRescanningCharacters || !(scriptData?.segments?.length > 0)}
                        onClick={() => onRescanCharacters('episode')}
                        title="វិភាគតួអង្គឡើងវិញពីវីដេអូដើម (រក្សា Subtitle, ការបកប្រែ និង Timing)"
                        style={{
                          flex: '1 1 auto',
                          padding: '5px 8px',
                          fontSize: '0.73rem',
                          fontWeight: 600,
                          borderRadius: '6px',
                          border: '1px solid rgba(56, 189, 248, 0.45)',
                          background: 'rgba(56, 189, 248, 0.12)',
                          color: '#7dd3fc',
                          cursor: isRescanningCharacters ? 'wait' : 'pointer',
                          opacity: isRescanningCharacters || !(scriptData?.segments?.length > 0) ? 0.55 : 1,
                        }}
                      >
                        {isRescanningCharacters ? '⏳ កំពុងស្កេន...' : '🔍 ស្កេនតួអង្គឡើងវិញ (ភាគនេះ)'}
                      </button>
                      <button
                        type="button"
                        data-testid="btn-rescan-series-characters"
                        disabled={isRescanningCharacters || !(activeSeries?.episodes?.length > 0)}
                        onClick={() => onRescanCharacters('series')}
                        title="ស្កេនតួអង្គឡើងវិញសម្រាប់រឿងភាគទាំងមូល"
                        style={{
                          padding: '5px 8px',
                          fontSize: '0.73rem',
                          fontWeight: 600,
                          borderRadius: '6px',
                          border: '1px solid rgba(251, 191, 36, 0.4)',
                          background: 'rgba(251, 191, 36, 0.1)',
                          color: '#fcd34d',
                          cursor: isRescanningCharacters ? 'wait' : 'pointer',
                          opacity: isRescanningCharacters || !(activeSeries?.episodes?.length > 0) ? 0.55 : 1,
                        }}
                      >
                        ស្កេនរឿងទាំងមូល
                      </button>
                      {rescanCharactersFeedback?.message && (
                        <div
                          data-testid="rescan-characters-feedback"
                          style={{
                            width: '100%',
                            fontSize: '0.71rem',
                            padding: '4px 6px',
                            borderRadius: '5px',
                            color: rescanCharactersFeedback.type === 'error' ? '#fca5a5' : '#86efac',
                            background: rescanCharactersFeedback.type === 'error' ? 'rgba(239, 68, 68, 0.12)' : 'rgba(34, 197, 94, 0.12)',
                          }}
                        >
                          {rescanCharactersFeedback.message}
                        </div>
                      )}
                    </div>
                  )}
                  {activeEpisodeSpeakers.length > 0 ? (
                    <div className="inspector-speaker-list">
                      {activeEpisodeSpeakers.map((spk) => {
                        const isEditingThisSpeaker = editingSpeakerKey === (spk.key || spk.name);
                        return (
                          <div key={spk.key || spk.name} className="inspector-speaker-row" data-speaker-key={spk.key || spk.name} data-review-needed={spk.reviewNeeded ? 'true' : 'false'}>
                            <div className="inspector-speaker-meta">
                              {isEditingThisSpeaker ? (
                                <form
                                  className="inspector-speaker-edit-form"
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    const clean = editingSpeakerName.trim();
                                    if (clean && onUpdateSpeakerIdentity) {
                                      onUpdateSpeakerIdentity(spk.key, { name: clean, voiceId: spk.voiceId, applyAcrossSeries: true });
                                    }
                                    setEditingSpeakerKey(null);
                                  }}
                                >
                                  <input
                                    type="text"
                                    value={editingSpeakerName}
                                    onChange={(e) => setEditingSpeakerName(e.target.value)}
                                    placeholder="បញ្ចូលឈ្មោះតួអង្គ..."
                                    className="inspector-speaker-edit-input"
                                    autoFocus
                                  />
                                  <button type="submit" className="inspector-speaker-edit-save" title="រក្សាទុកឈ្មោះតួអង្គ">✓</button>
                                  <button type="button" onClick={() => setEditingSpeakerKey(null)} className="inspector-speaker-edit-cancel" title="បោះបង់">✕</button>
                                </form>
                              ) : (
                                <>
                                  <span className={`inspector-speaker-name ${spk.isCharacterFemale ? 'is-female' : (spk.isCharacterUnknown ? 'is-unknown' : 'is-male')}`}>
                                    {spk.name} {spk.count > 0 && <span style={{ fontSize: '0.68rem', opacity: 0.6 }}>({spk.count} ឃ្លា)</span>}
                                  </span>
                                  <div className="inspector-speaker-badges">
                                    {spk.reviewNeeded && (
                                      <span className="inspector-speaker-review-badge" title="អត្តសញ្ញាណមិនទាន់ច្បាស់លាស់ — សូមពិនិត្យឬកែឈ្មោះ">
                                        ⚠️ ត្រូវពិនិត្យ
                                      </span>
                                    )}
                                    {spk.userOverridden && (
                                      <span className="inspector-speaker-manual-badge" title="កែដោយដៃ">
                                        ✓ កែដៃ
                                      </span>
                                    )}
                                    {onUpdateSpeakerIdentity && (
                                      <button
                                        type="button"
                                        className="inspector-speaker-rename-btn"
                                        onClick={() => {
                                          setEditingSpeakerKey(spk.key || spk.name);
                                          setEditingSpeakerName(spk.rawName || (spk.isUnresolved ? '' : spk.name));
                                        }}
                                        title="កែឈ្មោះតួអង្គសម្រាប់ឃ្លាទាំងអស់របស់តួនេះ"
                                      >
                                        កែឈ្មោះ
                                      </button>
                                    )}
                                  </div>
                                </>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                onUpdateSpeakerVoice?.(
                                  spk.key || spk.name,
                                  spk.isVoiceFemale ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural'
                                )
                              }
                              className={`inspector-speaker-voice-btn ${spk.isVoiceFemale ? 'is-female' : 'is-male'}`}
                            >
                              {spk.isVoiceFemale ? 'ស្រី (ស្រីមុំ)' : 'ប្រុស (ពិសិដ្ឋ)'}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div style={{ padding: '8px 4px', fontSize: '0.75rem', color: 'var(--text-dim)' }}>
                      មិនទាន់មានតួអង្គក្នុងភាគនេះទេ (សូមបកប្រែ Script ជាមុនសិន)
                    </div>
                  )}
                </div>
              )}
            </div>

            <AudioDuckingPanel
              isOpen={openSections.mixing}
              onToggle={() => toggleSection('mixing')}
              settings={settings}
              onSettingChange={handleChange}
              isPlayingTest={isPlayingTest}
              onToggleTest={handleToggleTest}
              previewAudioUrl={previewAudioUrl}
              hasCleanBgm={Boolean(resolvedCleanBgm?.bgmAudioUrl)}
            />
          </>
        )}

        {/* TAB 3: Visual Frame, Anti-Theft Blur, Subtitles, Logo & Export */}
        {inspectorTab === 'visual' && (
          <ExportSettingsPanel
            isOpen={openSections.export}
            onToggle={() => toggleSection('export')}
            settings={settings}
            onSettingChange={handleChange}
            onRenderVideo={onRenderVideo}
            isRendering={isRendering}
            renderProgress={renderProgress}
            renderStage={renderStage}
            selectedVideo={selectedVideo}
            videoMetadata={videoMetadata}
            activeEpisode={activeEpisode}
            activeSeries={activeSeries}
            batchRender={batchRender}
            audioGenerated={audioGenerated}
            previewAudioUrl={previewAudioUrl}
            renderedVideo={renderedVideo}
            onCopyCaption={handleCopyCaption}
            copiedCaption={copiedCaption}
            videoEditScope={videoEditScope}
            onChangeVideoEditScope={onChangeVideoEditScope}
            onApplyVideoEditSettings={onApplyVideoEditSettings}
            onInsertVideoAd={onInsertVideoAd}
            currentTime={currentTime}
          />
        )}
      </div>
    </div>
  );
}
