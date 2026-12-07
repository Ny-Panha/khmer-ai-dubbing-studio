/**
 * Centralized Canonical Timestamp Management & Backward Compatibility Layer (Frontend ESM)
 * Schema Version: 2 (Canonical Numeric Seconds)
 */

export const SCHEMA_VERSION = 2;

/**
 * Result object for timestamp parsing
 * @typedef {Object} ParseResult
 * @property {boolean} valid - Whether the timestamp was successfully parsed
 * @property {number|null} value - Value in canonical numeric seconds
 * @property {string} reason - Parsing classification or error reason
 * @property {any} raw - Original input value
 */

/**
 * Parse any supported legacy timestamp representation to canonical numeric seconds.
 * 
 * Verified legacy formats:
 * - Numeric seconds: 4, 4.25, 0
 * - Explicit milliseconds (unit='ms' or >= 100000 with allowMs=true)
 * - Time strings: "MM:SS" (e.g. "00:04", "01:30")
 * - Time strings with hours: "HH:MM:SS" (e.g. "01:00:15")
 * - Time strings with fractions: "HH:MM:SS.mmm", "HH:MM:SS,mmm", "MM:SS.mmm", "00:05.12"
 * - Numeric string: "14.25", "4"
 * 
 * Rejects without guessing:
 * - Negative values (< 0)
 * - NaN, null, undefined, empty strings
 * - Malformed strings containing invalid characters
 * - Non-finite numbers (Infinity, -Infinity)
 * 
 * @param {any} input 
 * @param {Object} [options]
 * @param {boolean} [options.allowMs=false]
 * @param {string} [options.unit='s']
 * @returns {ParseResult}
 */
export function parseTimestampToSeconds(input, options = {}) {
  const { allowMs = false, unit = 's' } = options;

  if (input === null || input === undefined) {
    return { valid: false, value: null, reason: 'MISSING', raw: input };
  }

  // 1. Direct Numeric representation
  if (typeof input === 'number') {
    if (isNaN(input) || !isFinite(input)) {
      return { valid: false, value: null, reason: 'NOT_FINITE', raw: input };
    }
    if (input < 0) {
      return { valid: false, value: null, reason: 'NEGATIVE', raw: input };
    }
    if (unit === 'ms' || (allowMs && input >= 100000)) {
      return { valid: true, value: parseFloat((input / 1000).toFixed(3)), reason: 'EXPLICIT_MS', raw: input };
    }
    return { valid: true, value: parseFloat(input.toFixed(3)), reason: 'CANONICAL_NUMERIC_SECONDS', raw: input };
  }

  // 2. String representation
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      return { valid: false, value: null, reason: 'EMPTY_STRING', raw: input };
    }
    if (trimmed.startsWith('-')) {
      return { valid: false, value: null, reason: 'NEGATIVE', raw: input };
    }

    // Standardize comma from SRT timestamps (00:00:04,250 -> 00:00:04.250)
    const normalizedStr = trimmed.replace(',', '.');

    // Check for colon-separated timecode ("HH:MM:SS" or "MM:SS")
    if (normalizedStr.includes(':')) {
      const parts = normalizedStr.split(':');
      if (parts.length === 3) {
        const h = Number(parts[0]);
        const m = Number(parts[1]);
        const s = Number(parts[2]);
        if (isNaN(h) || isNaN(m) || isNaN(s) || h < 0 || m < 0 || s < 0 || m >= 60 || s >= 60) {
          return { valid: false, value: null, reason: 'MALFORMED_TIMECODE_HH_MM_SS', raw: input };
        }
        const totalSec = h * 3600 + m * 60 + s;
        return { valid: true, value: parseFloat(totalSec.toFixed(3)), reason: 'PARSED_HH_MM_SS', raw: input };
      }
      if (parts.length === 2) {
        const m = Number(parts[0]);
        const s = Number(parts[1]);
        if (isNaN(m) || isNaN(s) || m < 0 || s < 0) {
          return { valid: false, value: null, reason: 'MALFORMED_TIMECODE_MM_SS', raw: input };
        }
        const totalSec = m * 60 + s;
        return { valid: true, value: parseFloat(totalSec.toFixed(3)), reason: 'PARSED_MM_SS', raw: input };
      }
      return { valid: false, value: null, reason: 'AMBIGUOUS_COLON_FORMAT', raw: input };
    }

    // Single numeric string (e.g. "14.25")
    const num = Number(normalizedStr);
    if (isNaN(num) || !isFinite(num)) {
      return { valid: false, value: null, reason: 'NON_NUMERIC_STRING', raw: input };
    }
    if (num < 0) {
      return { valid: false, value: null, reason: 'NEGATIVE', raw: input };
    }
    if (unit === 'ms' || (allowMs && num >= 100000)) {
      return { valid: true, value: parseFloat((num / 1000).toFixed(3)), reason: 'EXPLICIT_MS_STRING', raw: input };
    }
    return { valid: true, value: parseFloat(num.toFixed(3)), reason: 'PARSED_NUMERIC_STRING', raw: input };
  }

  return { valid: false, value: null, reason: 'UNSUPPORTED_TYPE', raw: input };
}

/**
 * Backward-compatible helper returning a float number or fallback
 * @param {any} input 
 * @param {number} [fallbackSec=0] 
 * @returns {number}
 */
export function parseTimeToSeconds(input, fallbackSec = 0) {
  const res = parseTimestampToSeconds(input);
  if (res.valid && res.value !== null) {
    return res.value;
  }
  return fallbackSec;
}

/**
 * Format float seconds to MM:SS
 * @param {number} sec 
 * @returns {string}
 */
export function formatMinSec(sec) {
  if (isNaN(sec) || sec < 0 || !isFinite(sec)) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

/**
 * Format seconds into CapCut timecode string: HH:MM:SS.ms or MM:SS.ms
 * @param {number} sec - Total seconds
 * @param {boolean} [includeHours=false]
 * @returns {string}
 */
export function formatTimecode(sec, includeHours = false) {
  if (isNaN(sec) || sec < 0 || !isFinite(sec)) sec = 0;
  
  const totalHundredths = Math.round(sec * 100);
  const ms = totalHundredths % 100;
  const totalSec = Math.floor(totalHundredths / 100);
  const s = totalSec % 60;
  const m = Math.floor((totalSec % 3600) / 60);
  const h = Math.floor(totalSec / 3600);

  const mm = m.toString().padStart(2, '0');
  const ss = s.toString().padStart(2, '0');
  const mss = ms.toString().padStart(2, '0');

  if (includeHours || h > 0) {
    const hh = h.toString().padStart(2, '0');
    return `${hh}:${mm}:${ss}.${mss}`;
  }
  return `${mm}:${ss}.${mss}`;
}

/**
 * Check if a segment has generated or assigned audio
 * @param {Object} seg
 * @returns {boolean}
 */
export function hasSegmentAudio(seg) {
  return Boolean(seg?.audioFile || seg?.audioPath || seg?.audioUrl);
}

/**
 * Canonical helper to retrieve valid audio duration from a segment
 * Resolves across rawAudioDur, finalAudioDuration, audioDuration, and audioDurationSec
 * @param {Object} seg 
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function getSegmentAudioDuration(seg, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;
  const candidates = [
    seg.originalAudioDuration,
    seg.rawAudioDur,
    seg.finalAudioDuration,
    seg.audioDuration,
    seg.audioDurationSec,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
      return parseFloat(c.toFixed(2));
    }
  }
  return fallback;
}

function parseSegmentSpeedValue(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  const token = String(val).trim().toLowerCase();
  if (!token || token === 'normal' || token === 'default') return null;
  if (token === 'slow') return 0.75;
  if (token === 'fast') return 1.25;
  const num = Number(token.replace(/x$/i, ''));
  return Number.isFinite(num) && num > 0 ? num : null;
}

function firstPositiveDuration(values) {
  for (const val of values) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

function roundDuration3(val) {
  return parseFloat(Number(val).toFixed(3));
}

/**
 * Resolve the duration that occupies timeline time after speed and trim edits.
 */
export function getSegmentTimelineDuration(seg, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;

  const audioDurationSec = Number(seg.audioDurationSec);
  const rawAudioDur = Number(seg.rawAudioDur);
  const finalAudioDuration = Number(seg.finalAudioDuration);
  const audioFileDurationSec = Number(seg.audioFileDurationSec);
  const baseSourceDuration = firstPositiveDuration([
    seg.baseAudioDurationSec,
    seg.rawAudioDurationSec,
    seg.naturalAudioDuration,
  ]);

  const parsedSpeed = parseSegmentSpeedValue(seg.speed);
  const appliedSpeed = parseSegmentSpeedValue(seg.appliedSpeed);
  const explicitFileSpeed = parseSegmentSpeedValue(seg.audioFileSpeed);
  const fileSpeed = explicitFileSpeed ?? appliedSpeed ?? 1;

  // When userCustomSpeed is false and speed is default (1.0/empty), appliedSpeed (from TTS or Auto-Fit)
  // is the actual active playback speed — never treat it as a request to slow back down to 1.0x.
  const useAppliedAsEffective = Boolean(
    !seg.userCustomSpeed &&
    appliedSpeed !== null &&
    appliedSpeed > 0 &&
    (parsedSpeed === null || Math.abs(parsedSpeed - 1.0) < 0.005)
  );
  const effectiveSpeed = useAppliedAsEffective
    ? appliedSpeed
    : (parsedSpeed ?? appliedSpeed ?? fileSpeed);

  const isLegacyAutoAlignTrim = Boolean(
    seg.audioTrimmed &&
    !seg.userTrimmed &&
    effectiveSpeed <= 1.005 &&
    Number.isFinite(rawAudioDur) &&
    rawAudioDur > audioDurationSec + 0.01 &&
    (!Number.isFinite(finalAudioDuration) || finalAudioDuration >= rawAudioDur - 0.01)
  );
  if (isLegacyAutoAlignTrim) return roundDuration3(rawAudioDur);

  if (seg.userTrimmed) {
    const startNum = Number(seg.audioStartSec);
    const endNum = Number(seg.audioEndSec);
    const trimmedSpan = (Number.isFinite(startNum) && Number.isFinite(endNum) && endNum > startNum)
      ? (endNum - startNum)
      : null;
    const trimmedDur = firstPositiveDuration([
      audioDurationSec,
      trimmedSpan,
      finalAudioDuration,
    ]);
    if (trimmedDur !== null) {
      return roundDuration3(trimmedDur);
    }
  }

  const speedMatchesApplied = appliedSpeed === null || Math.abs(effectiveSpeed - appliedSpeed) <= 0.005;

  // Authoritative speed-adjusted finalAudioDuration when effectiveSpeed matches appliedSpeed,
  // with stale un-scaled guard (e.g. finalAudioDuration stuck at 1.0x baseAudioDurationSec after speed bump).
  if (speedMatchesApplied && Number.isFinite(finalAudioDuration) && finalAudioDuration > 0) {
    const isStaleUnscaledFinal = Boolean(
      Math.abs(effectiveSpeed - 1.0) > 0.01 &&
      baseSourceDuration !== null &&
      Math.abs(finalAudioDuration - baseSourceDuration) <= 0.02 &&
      Math.abs(finalAudioDuration - (baseSourceDuration / effectiveSpeed)) > 0.04
    );
    if (isStaleUnscaledFinal) {
      return roundDuration3(baseSourceDuration / effectiveSpeed);
    }
    return roundDuration3(finalAudioDuration);
  }

  if (
    Number.isFinite(effectiveSpeed) &&
    effectiveSpeed > 0 &&
    (!speedMatchesApplied || Math.abs(effectiveSpeed - fileSpeed) > 0.005)
  ) {
    if (baseSourceDuration !== null) {
      return roundDuration3(baseSourceDuration / effectiveSpeed);
    }
    if (Number.isFinite(audioFileDurationSec) && audioFileDurationSec > 0) {
      return roundDuration3((audioFileDurationSec * fileSpeed) / effectiveSpeed);
    }
    const baseSpeedRef = appliedSpeed ?? fileSpeed;
    const currentDurRef = firstPositiveDuration([finalAudioDuration, audioDurationSec, seg.audioDuration]);
    if (currentDurRef !== null && baseSpeedRef > 0) {
      return roundDuration3((currentDurRef * baseSpeedRef) / effectiveSpeed);
    }
  }

  const fallbackCandidate = firstPositiveDuration([
    finalAudioDuration,
    audioDurationSec,
    seg.audioDuration,
    Number.isFinite(audioFileDurationSec) && audioFileDurationSec > 0
      ? (Math.abs(effectiveSpeed - fileSpeed) > 0.005
          ? (audioFileDurationSec * fileSpeed) / effectiveSpeed
          : audioFileDurationSec)
      : null,
    baseSourceDuration !== null ? (baseSourceDuration / effectiveSpeed) : null,
    rawAudioDur,
    seg.originalAudioDuration,
  ]);
  if (fallbackCandidate !== null) {
    return roundDuration3(fallbackCandidate);
  }
  return fallback;
}

/**
 * Safely migrate and normalize segment timestamps to canonical representation (Schema V2)
 * Preserves source timing, legitimate gaps, and overlapping dialogue.
 * 
 * @param {Object} seg 
 * @param {number} index 
 * @returns {{ segment: Object, migrated: boolean, alreadyCanonical: boolean, errors: Array<string> }}
 */
export function migrateSegmentTimestamps(seg = {}, index = 0) {
  const errors = [];
  let migrated = false;
  let alreadyCanonical = false;

  const hasCanonicalStart = typeof seg.startSec === 'number' && isFinite(seg.startSec) && seg.startSec >= 0;
  const hasCanonicalEnd = typeof seg.endSec === 'number' && isFinite(seg.endSec) && seg.endSec > seg.startSec;

  if (hasCanonicalStart && hasCanonicalEnd && seg.schemaVersion >= SCHEMA_VERSION) {
    alreadyCanonical = true;
  }

  // 1. Resolve Start Time
  let startRes = parseTimestampToSeconds(seg.startSec);
  if (!startRes.valid) {
    startRes = parseTimestampToSeconds(seg.start);
    if (startRes.valid) migrated = true;
  }

  // 2. Resolve End Time
  let endRes = parseTimestampToSeconds(seg.endSec);
  if (!endRes.valid) {
    endRes = parseTimestampToSeconds(seg.end);
    if (endRes.valid) migrated = true;
  }

  let finalStartSec = startRes.valid ? startRes.value : null;
  let finalEndSec = endRes.valid ? endRes.value : null;

  if (!startRes.valid) {
    errors.push(`Invalid or missing start timestamp: ${JSON.stringify(seg.startSec ?? seg.start)} (${startRes.reason})`);
    finalStartSec = index * 4.0;
  }

  if (!endRes.valid) {
    errors.push(`Invalid or missing end timestamp: ${JSON.stringify(seg.endSec ?? seg.end)} (${endRes.reason})`);
    finalEndSec = (finalStartSec || 0) + 3.5;
  } else if (finalStartSec !== null && finalEndSec <= finalStartSec) {
    errors.push(`End timestamp (${finalEndSec}s) must be greater than start timestamp (${finalStartSec}s)`);
    finalEndSec = finalStartSec + 3.0;
    migrated = true;
  }

  // 3. Audio Timing
  let audioStartRes = parseTimestampToSeconds(seg.audioStartSec);
  if (!audioStartRes.valid) {
    audioStartRes = parseTimestampToSeconds(seg.audioStart);
  }
  const audioStartSec = audioStartRes.valid ? audioStartRes.value : finalStartSec;

  const audioDurationSec = typeof seg.audioDurationSec === 'number' && isFinite(seg.audioDurationSec) && seg.audioDurationSec >= 0
    ? parseFloat(seg.audioDurationSec.toFixed(2))
    : 0;

  const audioEndSec = audioDurationSec > 0
    ? parseFloat((audioStartSec + audioDurationSec).toFixed(2))
    : (typeof seg.audioEndSec === 'number' ? seg.audioEndSec : finalEndSec);

  const sourceStartSec = typeof seg.sourceStartSec === 'number' && isFinite(seg.sourceStartSec)
    ? parseFloat(seg.sourceStartSec.toFixed(2))
    : parseFloat(finalStartSec.toFixed(2));
  const sourceEndSec = typeof seg.sourceEndSec === 'number' && isFinite(seg.sourceEndSec)
    ? parseFloat(seg.sourceEndSec.toFixed(2))
    : parseFloat(finalEndSec.toFixed(2));

  const updatedSegment = {
    ...seg,
    schemaVersion: SCHEMA_VERSION,
    sourceStartSec,
    sourceEndSec,
    startSec: parseFloat(finalStartSec.toFixed(2)),
    endSec: parseFloat(finalEndSec.toFixed(2)),
    start: formatMinSec(finalStartSec),
    end: formatMinSec(finalEndSec),
    audioStartSec: parseFloat(audioStartSec.toFixed(2)),
    audioEndSec: parseFloat(audioEndSec.toFixed(2)),
    audioDurationSec,
    audioStart: formatMinSec(audioStartSec),
    audioEnd: formatMinSec(audioEndSec),
    validationErrors: [...(seg.validationErrors || []), ...errors],
  };

  return {
    segment: updatedSegment,
    migrated: migrated || !alreadyCanonical,
    alreadyCanonical,
    errors,
  };
}

/**
 * Version and migrate project data safely
 * @param {Object} projectData 
 * @returns {{ success: boolean, project: Object, report: Object }}
 */
export function migrateProjectData(projectData = {}) {
  if (!projectData || typeof projectData !== 'object') {
    return {
      success: false,
      project: projectData,
      report: { error: 'Invalid project data object' },
    };
  }

  const currentVersion = projectData.schemaVersion || 1;
  const segments = Array.isArray(projectData.scriptData?.segments)
    ? projectData.scriptData.segments
    : (Array.isArray(projectData.segments) ? projectData.segments : []);

  let migratedCount = 0;
  let alreadyCanonicalCount = 0;
  let invalidCount = 0;
  const reviewRequired = [];

  const migratedSegments = segments.map((seg, idx) => {
    const res = migrateSegmentTimestamps(seg, idx);
    if (res.alreadyCanonical) {
      alreadyCanonicalCount++;
    } else {
      migratedCount++;
    }
    if (res.errors.length > 0) {
      invalidCount++;
      reviewRequired.push({ index: idx + 1, id: seg.id, errors: res.errors, raw: { start: seg.start, end: seg.end } });
    }
    return res.segment;
  });

  const isScriptDataWrapped = Boolean(projectData.scriptData);

  const migratedProject = {
    ...projectData,
    schemaVersion: SCHEMA_VERSION,
    lastMigratedAt: Date.now(),
    ...(isScriptDataWrapped
      ? {
          scriptData: {
            ...projectData.scriptData,
            schemaVersion: SCHEMA_VERSION,
            segments: migratedSegments,
          },
        }
      : {
          segments: migratedSegments,
        }),
  };

  const report = {
    recordsInspected: segments.length,
    migratedSafely: migratedCount,
    alreadyCanonical: alreadyCanonicalCount,
    invalidTimestamps: invalidCount,
    requiresManualReview: reviewRequired.length,
    reviewItems: reviewRequired,
    previousVersion: currentVersion,
    targetVersion: SCHEMA_VERSION,
  };

  return {
    success: invalidCount === 0 || migratedCount > 0,
    project: migratedProject,
    report,
  };
}
