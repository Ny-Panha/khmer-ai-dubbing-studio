/**
 * Canonical Episode, Series, and VoiceSettings Data Models (Single Source of Truth — Phase 2B)
 * Enforces reliable episode numbering, unique IDs, canonical field names, and backward-compatible normalization.
 */

const { normalizeSegment, normalizeSegmentForStorage, toCanonicalSegment, normalizeSegmentSpeed } = require('./segmentModel');

/**
 * Canonical VoiceSettings split into 4 logical groups.
 * @typedef {Object} CanonicalVoiceSettings
 * @property {{ bgVolume: number, khmerVolume: number, enableCustomBgm: boolean, customBgmUrl: string|null, customBgmPath: string|null, customBgmName: string|null, customBgmDuration: number }} audioMix
 * @property {{ voiceId: string, speed: number, previewText: string }} ttsDefaults
 * @property {{ burnSubtitles: boolean, subtitleColor: string, subtitleSize: string, aspectRatio: string|null, verticalStyle: string, enableMirrorFlip: boolean, zoomScale: number, enableColorGrade: boolean, youtubeSafeAudio: boolean, enableWatermark: boolean, watermarkText: string, watermarkPosition: string, watermarkColor: string, enableAntiTheft: boolean, marqueeText: string, marqueeSpeed: string, marqueePosition: string, marqueeTextColor: string, antiTheftBgStyle: string, antiTheftBlur: number, antiTheftHeight: number|null, enableCornerMask: boolean, cornerMaskText: string, cornerMaskStyle: string, cornerMaskPosition: string, cornerMaskWidth: number, cornerMaskHeight: number, cornerMaskOpacity: number, cornerMaskBlur: number, cornerMaskOffsetX: number, cornerMaskOffsetY: number, cornerMaskXPercent: number|null, cornerMaskYPercent: number|null }} exportVideo
 * @property {{ enabled: boolean, preset: string }} cleanBgm
 */

/**
 * Canonical Episode schema.
 * @typedef {Object} CanonicalEpisode
 * @property {string} id
 * @property {string} title
 * @property {string|null} videoUrl
 * @property {string|null} videoPath
 * @property {string|null} fullAudioUrl
 * @property {string|null} bgmAudioUrl
 * @property {string|null} cleanBgmPath
 * @property {string} separationPreset
 * @property {boolean} audioGenerated
 * @property {boolean} audioOutdated
 * @property {boolean} isDemucsDone
 * @property {Array<import('./segmentModel').CanonicalSegment>} segments
 */

const DEFAULT_CANONICAL_VOICE_SETTINGS = Object.freeze({
  audioMix: Object.freeze({
    bgVolume: 0.40,
    khmerVolume: 1.3,
    enableCustomBgm: false,
    customBgmUrl: null,
    customBgmPath: null,
    customBgmName: null,
    customBgmDuration: 0,
  }),
  ttsDefaults: Object.freeze({
    voiceId: 'km-KH-PisethNeural',
    speed: 1.0,
    previewText: 'សួស្តី! នេះជាសំឡេងខ្មែរ AI សម្រាប់បញ្ចូលសំឡេងរឿងភាគ',
  }),
  exportVideo: Object.freeze({
    burnSubtitles: true,
    subtitleColor: 'white',
    subtitleSize: 'medium',
    aspectRatio: null,
    verticalStyle: 'pad',
    enableMirrorFlip: false,
    zoomScale: 1.0,
    enableColorGrade: false,
    youtubeSafeAudio: false,
    enableWatermark: true,
    watermarkText: 'រក្សាសិទ្ធិដោយ ៖ Holiday Kh Drama',
    watermarkPosition: 'above-ticker',
    watermarkColor: '#38BDF8',
    enableAntiTheft: false,
    marqueeText: '«ហាមផុសបន្ត • សូមឱ្យតម្លៃលើការខិតខំរបស់ម្ចាស់ដើម»',
    marqueeSpeed: 'normal',
    marqueePosition: 'bottom',
    marqueeTextColor: '#FFE600',
    antiTheftBgStyle: 'dark',
    antiTheftBlur: 18,
    antiTheftHeight: null,
    enableCornerMask: false,
    cornerMaskText: '«រឿងប្រឌិតសុទ្ធសាធ • ហាមចម្លង»',
    cornerMaskStyle: 'badge',
    cornerMaskPosition: 'top-right',
    cornerMaskWidth: 220,
    cornerMaskHeight: 54,
    cornerMaskOpacity: 0.95,
    cornerMaskBlur: 18,
    cornerMaskOffsetX: 14,
    cornerMaskOffsetY: 14,
    cornerMaskXPercent: null,
    cornerMaskYPercent: null,
  }),
  cleanBgm: Object.freeze({
    enabled: true,
    preset: 'turbo',
  }),
});

function resolveBoundedNumber(candidates, min, max, fallback) {
  for (const val of candidates) {
    if (val === undefined || val === null || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num)) {
      return Math.max(min, Math.min(max, num));
    }
  }
  return fallback;
}

/**
 * Single canonical background/ducking volume getter (`bgVolume`, falling back to `duckingVolume` / `bgDuckVolume`).
 * @param {Object|null|undefined} settings
 * @param {number} [fallback=0.40]
 * @returns {number}
 */
function getCanonicalBgVolume(settings, fallback = DEFAULT_CANONICAL_VOICE_SETTINGS.audioMix.bgVolume) {
  if (!settings || typeof settings !== 'object') return fallback;
  return resolveBoundedNumber(
    [settings.audioMix?.bgVolume, settings.bgVolume, settings.duckingVolume, settings.bgDuckVolume],
    0,
    2.0,
    fallback
  );
}

/**
 * Single canonical Khmer narration volume getter.
 * @param {Object|null|undefined} settings
 * @param {number} [fallback=1.3]
 * @returns {number}
 */
function getCanonicalKhmerVolume(settings, fallback = DEFAULT_CANONICAL_VOICE_SETTINGS.audioMix.khmerVolume) {
  if (!settings || typeof settings !== 'object') return fallback;
  return resolveBoundedNumber(
    [settings.audioMix?.khmerVolume, settings.khmerVolume],
    0,
    3.0,
    fallback
  );
}

/**
 * Normalizes flat legacy or grouped VoiceSettings into the 4 canonical groups
 * (`audioMix`, `ttsDefaults`, `exportVideo`, `cleanBgm`), optionally preserving flat legacy aliases for compatibility.
 * @param {Object|null|undefined} raw
 * @param {{ preserveFlatLegacy?: boolean }} [options]
 * @returns {Object}
 */
function normalizeVoiceSettings(raw = {}, options = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const preserveFlatLegacy = options.preserveFlatLegacy !== false;
  const defMix = DEFAULT_CANONICAL_VOICE_SETTINGS.audioMix;
  const defTts = DEFAULT_CANONICAL_VOICE_SETTINGS.ttsDefaults;
  const defExp = DEFAULT_CANONICAL_VOICE_SETTINGS.exportVideo;
  const defBgm = DEFAULT_CANONICAL_VOICE_SETTINGS.cleanBgm;

  const srcMix = src.audioMix && typeof src.audioMix === 'object' ? src.audioMix : {};
  const srcTts = src.ttsDefaults && typeof src.ttsDefaults === 'object' ? src.ttsDefaults : {};
  const srcExp = src.exportVideo && typeof src.exportVideo === 'object' ? src.exportVideo : {};
  const srcClean = src.cleanBgm && typeof src.cleanBgm === 'object' ? src.cleanBgm : {};

  const bgVolume = getCanonicalBgVolume(src, defMix.bgVolume);
  const khmerVolume = getCanonicalKhmerVolume(src, defMix.khmerVolume);

  const audioMix = {
    bgVolume,
    khmerVolume,
    enableCustomBgm: Boolean(srcMix.enableCustomBgm ?? src.enableCustomBgm ?? defMix.enableCustomBgm),
    customBgmUrl: srcMix.customBgmUrl ?? src.customBgmUrl ?? defMix.customBgmUrl,
    customBgmPath: srcMix.customBgmPath ?? src.customBgmPath ?? src.bgmPath ?? defMix.customBgmPath,
    customBgmName: srcMix.customBgmName ?? src.customBgmName ?? defMix.customBgmName,
    customBgmDuration: resolveBoundedNumber([srcMix.customBgmDuration, src.customBgmDuration], 0, 86400, defMix.customBgmDuration),
  };

  const ttsDefaults = {
    voiceId: String(srcTts.voiceId || src.voiceId || src.defaultVoice || defTts.voiceId),
    speed: normalizeSegmentSpeed(srcTts.speed ?? src.speed, null),
    previewText: String(srcTts.previewText ?? src.previewText ?? defTts.previewText),
  };

  const rawZoom = srcExp.zoomScale ?? src.zoomScale ?? src.zoom;
  const zoomScale = parseFloat(resolveBoundedNumber([rawZoom], 1.0, 1.15, defExp.zoomScale).toFixed(2));
  const exportVideo = {
    burnSubtitles: (srcExp.burnSubtitles ?? src.burnSubtitles) !== undefined ? Boolean(srcExp.burnSubtitles ?? src.burnSubtitles) : defExp.burnSubtitles,
    subtitleColor: srcExp.subtitleColor ?? src.subtitleColor ?? defExp.subtitleColor,
    subtitleSize: srcExp.subtitleSize ?? src.subtitleSize ?? defExp.subtitleSize,
    aspectRatio: srcExp.aspectRatio ?? src.aspectRatio ?? defExp.aspectRatio,
    verticalStyle: srcExp.verticalStyle ?? src.verticalStyle ?? defExp.verticalStyle,
    enableMirrorFlip: Boolean(srcExp.enableMirrorFlip ?? src.enableMirrorFlip ?? defExp.enableMirrorFlip),
    zoomScale,
    enableColorGrade: Boolean(srcExp.enableColorGrade ?? src.enableColorGrade ?? defExp.enableColorGrade),
    youtubeSafeAudio: Boolean(srcExp.youtubeSafeAudio ?? src.youtubeSafeAudio ?? defExp.youtubeSafeAudio),
    enableWatermark: (srcExp.enableWatermark ?? src.enableWatermark) !== undefined ? Boolean(srcExp.enableWatermark ?? src.enableWatermark) : defExp.enableWatermark,
    watermarkText: srcExp.watermarkText ?? src.watermarkText ?? defExp.watermarkText,
    watermarkPosition: srcExp.watermarkPosition ?? src.watermarkPosition ?? defExp.watermarkPosition,
    watermarkColor: srcExp.watermarkColor ?? src.watermarkColor ?? defExp.watermarkColor,
    enableAntiTheft: Boolean(srcExp.enableAntiTheft ?? src.enableAntiTheft ?? defExp.enableAntiTheft),
    marqueeText: srcExp.marqueeText ?? src.marqueeText ?? defExp.marqueeText,
    marqueeSpeed: srcExp.marqueeSpeed ?? src.marqueeSpeed ?? defExp.marqueeSpeed,
    marqueePosition: srcExp.marqueePosition ?? src.marqueePosition ?? defExp.marqueePosition,
    marqueeTextColor: srcExp.marqueeTextColor ?? src.marqueeTextColor ?? defExp.marqueeTextColor,
    antiTheftBgStyle: srcExp.antiTheftBgStyle ?? src.antiTheftBgStyle ?? defExp.antiTheftBgStyle,
    antiTheftBlur: resolveBoundedNumber([srcExp.antiTheftBlur, src.antiTheftBlur], 0, 100, defExp.antiTheftBlur),
    antiTheftHeight: srcExp.antiTheftHeight ?? src.antiTheftHeight ?? defExp.antiTheftHeight,
    enableCornerMask: Boolean(srcExp.enableCornerMask ?? src.enableCornerMask ?? defExp.enableCornerMask),
    cornerMaskText: srcExp.cornerMaskText ?? src.cornerMaskText ?? defExp.cornerMaskText,
    cornerMaskStyle: srcExp.cornerMaskStyle ?? src.cornerMaskStyle ?? defExp.cornerMaskStyle,
    cornerMaskPosition: srcExp.cornerMaskPosition ?? src.cornerMaskPosition ?? defExp.cornerMaskPosition,
    cornerMaskWidth: resolveBoundedNumber([srcExp.cornerMaskWidth, src.cornerMaskWidth], 20, 2000, defExp.cornerMaskWidth),
    cornerMaskHeight: resolveBoundedNumber([srcExp.cornerMaskHeight, src.cornerMaskHeight], 16, 1000, defExp.cornerMaskHeight),
    cornerMaskOpacity: resolveBoundedNumber([srcExp.cornerMaskOpacity, src.cornerMaskOpacity], 0, 1, defExp.cornerMaskOpacity),
    cornerMaskBlur: resolveBoundedNumber([srcExp.cornerMaskBlur, src.cornerMaskBlur], 0, 100, defExp.cornerMaskBlur),
    cornerMaskOffsetX: resolveBoundedNumber([srcExp.cornerMaskOffsetX, src.cornerMaskOffsetX], 0, 500, defExp.cornerMaskOffsetX),
    cornerMaskOffsetY: resolveBoundedNumber([srcExp.cornerMaskOffsetY, src.cornerMaskOffsetY], 0, 500, defExp.cornerMaskOffsetY),
    cornerMaskXPercent: srcExp.cornerMaskXPercent ?? src.cornerMaskXPercent ?? defExp.cornerMaskXPercent,
    cornerMaskYPercent: srcExp.cornerMaskYPercent ?? src.cornerMaskYPercent ?? defExp.cornerMaskYPercent,
  };

  const cleanBgmEnabledRaw = srcClean.enabled ?? src.enableDemucs ?? src.useDemucs;
  const cleanBgm = {
    enabled: cleanBgmEnabledRaw !== undefined ? Boolean(cleanBgmEnabledRaw) : defBgm.enabled,
    preset: String(srcClean.preset || src.separationPreset || defBgm.preset),
  };

  if (!preserveFlatLegacy) {
    return { audioMix, ttsDefaults, exportVideo, cleanBgm };
  }

  return {
    ...src,
    // Canonical grouped structure
    audioMix,
    ttsDefaults,
    exportVideo,
    cleanBgm,
    // Flat compatibility mirrors synced with canonical groups
    bgVolume: audioMix.bgVolume,
    duckingVolume: audioMix.bgVolume,
    khmerVolume: audioMix.khmerVolume,
    enableCustomBgm: audioMix.enableCustomBgm,
    customBgmUrl: audioMix.customBgmUrl,
    customBgmPath: audioMix.customBgmPath,
    customBgmName: audioMix.customBgmName,
    customBgmDuration: audioMix.customBgmDuration,
    voiceId: ttsDefaults.voiceId,
    speed: src.speed !== undefined ? src.speed : ttsDefaults.speed,
    previewText: ttsDefaults.previewText,
    enableDemucs: cleanBgm.enabled,
    separationPreset: cleanBgm.preset,
    ...exportVideo,
  };
}

/**
 * Returns the strict 4-group canonical VoiceSettings object.
 * @param {Object|null|undefined} raw
 * @returns {CanonicalVoiceSettings}
 */
function toCanonicalVoiceSettings(raw = {}) {
  return normalizeVoiceSettings(raw, { preserveFlatLegacy: false });
}

/**
 * Extracts raw segment array from an episode regardless of container field (`segments`, `scriptData.segments`, `scriptSegments`).
 * @param {Object|null|undefined} ep
 * @returns {Array<Object>}
 */
function getEpisodeSegments(ep) {
  if (!ep || typeof ep !== 'object') return [];
  if (Array.isArray(ep.scriptData?.segments)) return ep.scriptData.segments;
  if (Array.isArray(ep.segments)) return ep.segments;
  if (Array.isArray(ep.scriptSegments)) return ep.scriptSegments;
  return [];
}

/**
 * Keep `isMuted` and `muted` synchronized on videoClips without mutating clips that omit mute flags.
 * @param {Array} clips
 * @returns {{ clips: Array, changed: boolean }}
 */
function normalizeVideoClipsMuteFlags(clips) {
  let changed = false;
  const next = clips.map((clip) => {
    if (!clip || typeof clip !== 'object') return clip;
    if (clip.isMuted === undefined && clip.muted === undefined) return clip;
    const mutedVal = Boolean(clip.isMuted === true || clip.muted === true);
    if (clip.isMuted === mutedVal && clip.muted === mutedVal) return clip;
    changed = true;
    return { ...clip, isMuted: mutedVal, muted: mutedVal };
  });
  return { clips: changed ? next : clips, changed };
}

/**
 * Normalizes an episode object at read/write boundary.
 * Populates canonical fields (`videoUrl`, `videoPath`, `fullAudioUrl`, `bgmAudioUrl`, `cleanBgmPath`,
 * `separationPreset`, `audioGenerated`, `audioOutdated`, `isDemucsDone`) and normalizes segments
 * without duplicating heavy segment arrays in split storage.
 * @param {Object} raw
 * @param {{ preserveLegacyAliases?: boolean }} [options]
 * @returns {Object}
 */
function normalizeEpisode(raw = {}, options = {}) {
  if (!raw || typeof raw !== 'object') return raw;
  const preserveLegacyAliases = options.preserveLegacyAliases !== false;

  const id = String(raw.id || `ep_${raw.episodeNumber || 1}`);
  const title = String(raw.title || raw.displayTitle || `ភាគទី ${raw.episodeNumber || 1} (EP${raw.episodeNumber || 1})`);
  const videoUrl = raw.videoUrl || raw.video?.videoUrl || raw.video?.url || null;
  const videoPath = raw.videoPath || raw.sourceVideoPath || raw.video?.videoPath || raw.video?.path || null;
  const fullAudioUrl = raw.fullAudioUrl || raw.masterAudioUrl || null;
  const bgmAudioUrl = raw.bgmAudioUrl || raw.cleanBgAudioUrl || raw.separatedBgAudioUrl || raw.noVocalsUrl || null;
  const cleanBgmPath = raw.cleanBgmPath || raw.noVocalsPath || raw.separatedBgAudioPath || null;
  const separationPreset = String(raw.separationPreset || raw.voiceSettings?.cleanBgm?.preset || 'turbo');
  const audioOutdated = Boolean(raw.audioOutdated);
  const audioGenerated = Boolean(raw.audioGenerated || (!audioOutdated && fullAudioUrl));
  const isDemucsDone = Boolean(raw.isDemucsDone || raw.hasDemucs || raw.demucsDone || cleanBgmPath || bgmAudioUrl);

  const rawSegments = getEpisodeSegments(raw);
  const normalizedSegments = rawSegments
    .filter((seg) => seg && typeof seg === 'object')
    .map((seg, idx) => normalizeSegment(seg, idx, { preserveLegacyAliases }));

  if (!preserveLegacyAliases) {
    return {
      id,
      title,
      videoUrl,
      videoPath,
      fullAudioUrl,
      bgmAudioUrl,
      cleanBgmPath,
      separationPreset,
      audioGenerated,
      audioOutdated,
      isDemucsDone,
      segments: normalizedSegments.map((seg, idx) => toCanonicalSegment(seg, idx)),
      ...(raw.voiceSettings ? { voiceSettings: toCanonicalVoiceSettings(raw.voiceSettings) } : {}),
    };
  }

  const next = {
    ...raw,
    id,
    title,
    ...(videoUrl !== null ? { videoUrl } : {}),
    ...(videoPath !== null ? { videoPath } : {}),
    ...(fullAudioUrl !== null || raw.fullAudioUrl !== undefined ? { fullAudioUrl } : {}),
    ...(bgmAudioUrl !== null ? { bgmAudioUrl } : {}),
    ...(cleanBgmPath !== null ? { cleanBgmPath } : {}),
    ...(raw.separationPreset !== undefined || isDemucsDone ? { separationPreset } : {}),
    audioGenerated,
    audioOutdated,
    ...(raw.isDemucsDone !== undefined || isDemucsDone ? { isDemucsDone } : {}),
  };

  if (raw.voiceSettings && typeof raw.voiceSettings === 'object' && !Array.isArray(raw.voiceSettings)) {
    next.voiceSettings = normalizeVoiceSettings(raw.voiceSettings, { preserveFlatLegacy: true });
  }

  // Keep segments inside scriptData.segments (single array on disk to avoid doubling split-storage size)
  if (raw.scriptData && Array.isArray(raw.scriptData.segments)) {
    next.scriptData = { ...raw.scriptData, segments: normalizedSegments };
  } else if (Array.isArray(raw.segments) || Array.isArray(raw.scriptSegments)) {
    next.scriptData = { ...(raw.scriptData || {}), segments: normalizedSegments };
    delete next.segments;
    delete next.scriptSegments;
  }

  if (Array.isArray(raw.videoClips)) {
    const resClips = normalizeVideoClipsMuteFlags(raw.videoClips);
    if (resClips.changed) next.videoClips = resClips.clips;
  }

  return next;
}

const VOICE_SETTINGS_DRIFT_KEYS = [
  'bgVolume', 'duckingVolume', 'bgDuckVolume', 'khmerVolume',
  'enableDemucs', 'useDemucs', 'bgmPath', 'zoom', 'defaultVoice',
  'audioMix', 'ttsDefaults', 'exportVideo', 'cleanBgm',
];

/**
 * Lightweight, zero-bloat storage-boundary normalizer for Episode records.
 * Migrates present legacy aliases into canonical keys while leaving sparse objects unbloated.
 * @param {Object} raw
 * @returns {Object}
 */
function normalizeEpisodeForStorage(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const next = { ...raw };

  if (!next.videoUrl && (raw.video?.videoUrl || raw.video?.url)) {
    next.videoUrl = raw.video.videoUrl || raw.video.url;
  }
  if (!next.videoPath && (raw.sourceVideoPath || raw.video?.videoPath || raw.video?.path)) {
    next.videoPath = raw.sourceVideoPath || raw.video?.videoPath || raw.video?.path;
  }
  if (!next.fullAudioUrl && raw.masterAudioUrl) {
    next.fullAudioUrl = raw.masterAudioUrl;
  }
  if (!next.bgmAudioUrl && (raw.cleanBgAudioUrl || raw.separatedBgAudioUrl || raw.noVocalsUrl)) {
    next.bgmAudioUrl = raw.cleanBgAudioUrl || raw.separatedBgAudioUrl || raw.noVocalsUrl;
  }
  if (!next.cleanBgmPath && (raw.noVocalsPath || raw.separatedBgAudioPath)) {
    next.cleanBgmPath = raw.noVocalsPath || raw.separatedBgAudioPath;
  }
  if (next.isDemucsDone === undefined && (raw.hasDemucs || raw.demucsDone || next.cleanBgmPath || next.bgmAudioUrl)) {
    next.isDemucsDone = true;
  }

  if (raw.voiceSettings && typeof raw.voiceSettings === 'object' && !Array.isArray(raw.voiceSettings)) {
    const hasDriftOrGroupedKeys = VOICE_SETTINGS_DRIFT_KEYS.some((k) => raw.voiceSettings[k] !== undefined);
    if (hasDriftOrGroupedKeys) {
      next.voiceSettings = normalizeVoiceSettings(raw.voiceSettings, { preserveFlatLegacy: true });
    }
  }

  if (raw.scriptData && Array.isArray(raw.scriptData.segments)) {
    let segChanged = false;
    const normSegs = raw.scriptData.segments.map((seg) => {
      const updated = normalizeSegmentForStorage(seg);
      if (updated !== seg) segChanged = true;
      return updated;
    });
    if (segChanged) {
      next.scriptData = { ...raw.scriptData, segments: normSegs };
    }
  } else if (Array.isArray(raw.scriptSegments)) {
    next.scriptData = {
      ...(raw.scriptData || {}),
      segments: raw.scriptSegments.filter((s) => s && typeof s === 'object').map(normalizeSegmentForStorage),
    };
    delete next.scriptSegments;
  }

  if (Array.isArray(raw.videoClips)) {
    const resClips = normalizeVideoClipsMuteFlags(raw.videoClips);
    if (resClips.changed) next.videoClips = resClips.clips;
  }

  return next;
}

/**
 * Returns a strict canonical Episode projection (with canonical `segments` array and grouped `voiceSettings`).
 * @param {Object} raw
 * @returns {CanonicalEpisode}
 */
function toCanonicalEpisode(raw = {}) {
  return normalizeEpisode(raw, { preserveLegacyAliases: false });
}

/**
 * Extracts and determines the next available episode number for a series.
 * Rules:
 * 1. Checks existing episodes' explicit episodeNumber, id patterns, and title patterns.
 * 2. Does NOT rely on array length (which fails when episodes are deleted or re-added).
 * 3. Preserves intentional numbering gaps (e.g. if Ep 1 and Ep 4 exist, next is 5).
 * 4. Strictly prevents duplicate episode numbers.
 *
 * @param {Array<Object>} episodes - Current array of episode objects
 * @returns {number} The next positive integer episode number
 */
function getNextAvailableEpisodeNumber(episodes = []) {
  if (!Array.isArray(episodes) || episodes.length === 0) {
    return 1;
  }

  const existingNumbers = new Set();

  for (const ep of episodes) {
    if (!ep) continue;

    // 1. Check explicit numeric episodeNumber
    if (typeof ep.episodeNumber === 'number' && !isNaN(ep.episodeNumber) && ep.episodeNumber > 0) {
      existingNumbers.add(Math.floor(ep.episodeNumber));
    } else {
      let found = false;
      // 2. Parse from ep.id (e.g. "ep_2", "ep_2_179310234")
      if (typeof ep.id === 'string') {
        const match = ep.id.match(/^ep_(\d+)(?:_.*)?$/i);
        if (match) {
          const parsed = parseInt(match[1], 10);
          if (!isNaN(parsed) && parsed > 0) {
            existingNumbers.add(parsed);
            found = true;
          }
        }
      }

      // 3. Parse from title (e.g. "ភាគទី 2", "EP2", "Episode 2")
      if (!found && typeof ep.title === 'string') {
        const match = ep.title.match(/(?:ភាគ|ភាគទី|EP|Episode)\s*[:#\s]*(\d+)/i);
        if (match) {
          const parsed = parseInt(match[1], 10);
          if (!isNaN(parsed) && parsed > 0) {
            existingNumbers.add(parsed);
          }
        }
      }
    }
  }

  if (existingNumbers.size === 0) {
    return 1;
  }

  // Find the highest existing episode number
  const maxNumber = Math.max(...existingNumbers);
  let candidate = maxNumber + 1;

  // Collision safety: guarantee candidate is not already present
  while (existingNumbers.has(candidate)) {
    candidate++;
  }

  return candidate;
}

/**
 * Generates a unique, filesystem-safe episode ID independent of display numbers.
 *
 * @param {number} episodeNumber
 * @param {Array<Object>} existingEpisodes
 * @returns {string} Unique episode identifier
 */
function generateUniqueEpisodeId(episodeNumber, existingEpisodes = []) {
  const existingIds = new Set((existingEpisodes || []).filter(Boolean).map((e) => String(e.id)));
  const baseId = `ep_${episodeNumber}`;

  if (!existingIds.has(baseId)) {
    return baseId;
  }

  // If baseId already exists, append unique timestamp hash
  let uniqueId = `ep_${episodeNumber}_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
  while (existingIds.has(uniqueId)) {
    uniqueId = `ep_${episodeNumber}_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
  }
  return uniqueId;
}

/**
 * Factory for creating a clean, isolated episode object
 *
 * @param {Object} params
 * @param {number} [params.episodeNumber]
 * @param {string} [params.title]
 * @param {string} [params.id]
 * @param {Array<Object>} [params.existingEpisodes]
 * @returns {Object} Canonical Episode object
 */
function createEpisode({
  episodeNumber = null,
  title = null,
  id = null,
  existingEpisodes = [],
} = {}) {
  const resolvedNumber = (typeof episodeNumber === 'number' && episodeNumber > 0)
    ? episodeNumber
    : getNextAvailableEpisodeNumber(existingEpisodes);

  const resolvedId = id || generateUniqueEpisodeId(resolvedNumber, existingEpisodes);
  const resolvedTitle = title || `ភាគទី ${resolvedNumber} (EP${resolvedNumber})`;

  return {
    id: resolvedId,
    episodeNumber: resolvedNumber,
    title: resolvedTitle,
    displayTitle: resolvedTitle,
    status: 'idle', // 'idle' | 'uploaded' | 'translating' | 'translated' | 'voicing' | 'completed'
    video: null,
    metadata: null,
    scriptData: null,
    speakerRegistry: {},
    audioGenerated: false,
    audioOutdated: false,
    fullAudioPath: null,
    fullAudioUrl: null,
    duration: 0,
    videoClips: [],
    activeClipId: null,
    selectedSegmentId: null,
    renderedVideo: null,
    voiceSettings: null,
    lastModified: Date.now(),
  };
}

function getSegmentIdentityKeys(segment) {
  if (!segment || typeof segment !== 'object') return [];
  const keys = [];
  if (segment._uid !== undefined && segment._uid !== null && String(segment._uid)) {
    keys.push(`uid:${String(segment._uid)}`);
  }
  if (segment.id !== undefined && segment.id !== null && String(segment.id)) {
    keys.push(`id:${String(segment.id)}`);
  }
  if (segment.segmentId !== undefined && segment.segmentId !== null && String(segment.segmentId)) {
    keys.push(`segmentId:${String(segment.segmentId)}`);
  }
  if (keys.length === 0) {
    const start = segment.startSec ?? segment.start ?? '';
    const end = segment.endSec ?? segment.end ?? '';
    const text = segment.chineseText ?? segment.originalText ?? segment.khmerText ?? segment.text ?? '';
    keys.push(`fallback:${String(start)}|${String(end)}|${String(text)}`);
  }
  return keys;
}

function isSegmentDeletedByTombstone(segment, tombstones) {
  if (segment?._uid !== undefined && segment?._uid !== null && String(segment._uid)) {
    return tombstones.has(`uid:${String(segment._uid)}`);
  }
  return getSegmentIdentityKeys(segment).some((key) => tombstones.has(key));
}

function getVideoClipIdentity(clip) {
  return clip?.id === undefined || clip?.id === null ? null : String(clip.id);
}

/**
 * Validates, heals, and enforces strict uniqueness on episode numbers and IDs in a series
 *
 * @param {Object} series
 * @returns {Object} Sanitized series
 */
function sanitizeSeriesEpisodes(series) {
  if (!series || !Array.isArray(series.episodes)) return series;

  // Natural numeric sort episodes so ep_1, ep_2, ... ep_9, ep_10, ep_11 are always ordered correctly
  series.episodes.sort((a, b) => {
    const numA = (a && a.episodeNumber !== undefined && a.episodeNumber !== null && !isNaN(Number(a.episodeNumber))) ? Number(a.episodeNumber) : null;
    const numB = (b && b.episodeNumber !== undefined && b.episodeNumber !== null && !isNaN(Number(b.episodeNumber))) ? Number(b.episodeNumber) : null;
    if (numA !== null && numB !== null && numA !== numB) {
      return numA - numB;
    }
    const matchA = String(a?.id || '').match(/^ep_(\d+)/i);
    const matchB = String(b?.id || '').match(/^ep_(\d+)/i);
    const idNumA = matchA ? parseInt(matchA[1], 10) : Number.MAX_SAFE_INTEGER;
    const idNumB = matchB ? parseInt(matchB[1], 10) : Number.MAX_SAFE_INTEGER;
    if (idNumA !== idNumB) return idNumA - idNumB;
    return String(a?.id || '').localeCompare(String(b?.id || ''), undefined, { numeric: true, sensitivity: 'base' });
  });

  const seenIds = new Set();
  const sanitizedEpisodes = [];

  for (let i = 0; i < series.episodes.length; i++) {
    const ep = series.episodes[i];
    if (!ep) continue;

    const cloned = { ...ep };
    const expectedNum = i + 1;
    const oldNum = cloned.episodeNumber;

    cloned.episodeNumber = expectedNum;

    // 2. Resolve ID uniqueness
    let epId = cloned.id ? String(cloned.id).trim() : `ep_${expectedNum}`;
    while (seenIds.has(epId)) {
      epId = `ep_${expectedNum}_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
    }
    cloned.id = epId;
    seenIds.add(epId);

    // 3. Ensure title and displayTitle exist and are healed
    const isGeneric = !cloned.title ||
      new RegExp(`^ភាគទី\\s*${oldNum}\\s*\\(EP${oldNum}\\)$`, 'i').test(cloned.title.trim()) ||
      /^ភាគទី\s*[\d០-៩]+\s*\(EP[\d០-៩]+\)$/i.test(cloned.title.trim()) ||
      /^\(EP[\d០-៩]+\)$/i.test(cloned.title.trim()) ||
      /^ភាគទី\s*[\d០-៩]+$/i.test(cloned.title.trim()) ||
      /^Episode\s*[\d]+$/i.test(cloned.title.trim());

    if (isGeneric) {
      cloned.title = `ភាគទី ${expectedNum} (EP${expectedNum})`;
      cloned.displayTitle = cloned.title;
    } else if (typeof cloned.title === 'string' && /^(?:ភាគទី|ភាគ|EP|Episode)\s*[:#\s]*\d+\s*[:\-\s]*/i.test(cloned.title)) {
      const rest = cloned.title.replace(/^(?:ភាគទី|ភាគ|EP|Episode)\s*[:#\s]*\d+\s*[:\-\s]*/i, '').trim();
      cloned.title = `ភាគទី ${expectedNum}: ${rest}`;
      if (cloned.displayTitle) {
        const restDisplay = cloned.displayTitle.replace(/^(?:ភាគទី|ភាគ|EP|Episode)\s*[:#\s]*\d+\s*[:\-\s]*/i, '').trim();
        cloned.displayTitle = `ភាគទី ${expectedNum}: ${restDisplay}`;
      }
    }

    // 4. Ensure scriptData.segments contains zero null / non-object entries and normalize canonical fields
    if (cloned.scriptData && Array.isArray(cloned.scriptData.segments)) {
      const deletedSegmentKeys = new Set(
        (Array.isArray(cloned.deletedSegmentKeys) ? cloned.deletedSegmentKeys : []).map(String)
      );
      cloned.scriptData.segments = cloned.scriptData.segments.filter((seg) =>
        seg && typeof seg === 'object' &&
        !isSegmentDeletedByTombstone(seg, deletedSegmentKeys)
      );
    }

    if (Array.isArray(cloned.videoClips)) {
      const deletedVideoClipIds = new Set(
        (Array.isArray(cloned.deletedVideoClipIds) ? cloned.deletedVideoClipIds : []).map(String)
      );
      cloned.videoClips = cloned.videoClips.filter((clip) => {
        const clipId = getVideoClipIdentity(clip);
        return clip && typeof clip === 'object' && (!clipId || !deletedVideoClipIds.has(clipId));
      });
    }

    sanitizedEpisodes.push(normalizeEpisodeForStorage(cloned));
  }

  series.episodes = sanitizedEpisodes;
  return series;
}

module.exports = {
  DEFAULT_CANONICAL_VOICE_SETTINGS,
  getCanonicalBgVolume,
  getCanonicalKhmerVolume,
  normalizeVoiceSettings,
  toCanonicalVoiceSettings,
  getEpisodeSegments,
  normalizeEpisode,
  normalizeEpisodeForStorage,
  toCanonicalEpisode,
  getNextAvailableEpisodeNumber,
  generateUniqueEpisodeId,
  createEpisode,
  getSegmentIdentityKeys,
  isSegmentDeletedByTombstone,
  getVideoClipIdentity,
  sanitizeSeriesEpisodes,
};
