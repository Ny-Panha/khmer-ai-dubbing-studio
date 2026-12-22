const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
const { registerProcess } = require("../utils/processRegistry");
const { applyBelowNormalPriority } = require("../utils/workerProcessUtils");
const { parseTimeToSec } = require("./ffmpegService");

const FFMPEG_PATH = ffmpegInstaller.path;

const VOICE_BY_GENDER = Object.freeze({
  male: "km-KH-PisethNeural",
  female: "km-KH-SreymomNeural",
});

const SCAN_DEFAULTS = Object.freeze({
  sampleRate: 16000,
  trimRatio: 0.15,
  windowSize: 512, // 32 ms @ 16 kHz
  hopSize: 160,    // 10 ms @ 16 kHz
  minFreqHz: 70,
  maxFreqHz: 400,
  yinThreshold: 0.15,
  yinMaxAperiodicity: 0.22,
  minRmsFloor: 0.012,
  relativeRmsGate: 0.12,
  minVoicedFrames: 3,
  minVoicedRatio: 0.05,
  highConfMaleMaxHz: 155,
  highConfFemaleMinHz: 180,
  maleMaxHz: 160,
  femaleMinHz: 175,
  distanceScaleHz: 35,
  voicedRatioFullScore: 0.65,
});

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function createAbortError(message = "Speaker gender scan stopped") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "SCAN_ABORTED";
  return err;
}

function killChildProcess(child) {
  if (!child) return;
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    }
    child.kill("SIGTERM");
  } catch (_) {}
}

/**
 * Trim `trimRatio` (default 15%) from both ends of a segment [startSec, endSec].
 */
function trimSegmentWindow(startSec, endSec, trimRatio = SCAN_DEFAULTS.trimRatio) {
  const rawStart = Number(startSec);
  const rawEnd = Number(endSec);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) {
    return { startSec: 0, endSec: 0, durationSec: 0, trimSec: 0 };
  }
  const safeRatio = clamp(Number(trimRatio) || 0, 0, 0.45);
  const rawDur = rawEnd - rawStart;
  const trimSec = rawDur * safeRatio;
  const trimmedStart = rawStart + trimSec;
  const trimmedEnd = rawEnd - trimSec;
  return {
    startSec: trimmedStart,
    endSec: trimmedEnd,
    durationSec: Math.max(0, trimmedEnd - trimmedStart),
    trimSec,
  };
}

/**
 * Compute median of a non-empty numeric array.
 */
function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Single-frame YIN fundamental frequency (F0) estimator with parabolic interpolation.
 * Returns null for unvoiced / aperiodic frames.
 */
function estimateYinFrameF0(samples, offset, windowSize, sampleRate, minLag, maxLag, opts = {}) {
  const yinThreshold = opts.yinThreshold ?? SCAN_DEFAULTS.yinThreshold;
  const maxAperiodicity = opts.yinMaxAperiodicity ?? SCAN_DEFAULTS.yinMaxAperiodicity;
  const minFreqHz = opts.minFreqHz ?? SCAN_DEFAULTS.minFreqHz;
  const maxFreqHz = opts.maxFreqHz ?? SCAN_DEFAULTS.maxFreqHz;

  const d = new Float32Array(maxLag + 1);
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0;
    for (let i = 0; i < windowSize; i++) {
      const delta = samples[offset + i] - samples[offset + i + tau];
      sum += delta * delta;
    }
    d[tau] = sum;
  }

  const dPrime = new Float32Array(maxLag + 1);
  dPrime[0] = 1.0;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    runningSum += d[tau];
    dPrime[tau] = runningSum > 0 ? (d[tau] * tau) / runningSum : 1.0;
  }

  // First local minimum below strict YIN threshold (prevents half-frequency octave errors)
  let bestTau = -1;
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (dPrime[tau] < yinThreshold) {
      while (tau + 1 <= maxLag && dPrime[tau + 1] < dPrime[tau]) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  // Secondary check: accept global minimum only if clearly periodic (<= maxAperiodicity)
  if (bestTau === -1) {
    let minVal = Infinity;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (dPrime[tau] < minVal) {
        minVal = dPrime[tau];
        bestTau = tau;
      }
    }
    if (minVal > maxAperiodicity) {
      return null;
    }
  }

  if (bestTau <= 0) return null;

  const s0 = dPrime[bestTau];
  const sMinus = bestTau > 1 ? dPrime[bestTau - 1] : s0;
  const sPlus = bestTau < maxLag ? dPrime[bestTau + 1] : s0;
  let betterTau = bestTau;
  const denom = 2 * (2 * s0 - sMinus - sPlus);
  if (Math.abs(denom) > 1e-6) {
    const shift = (sMinus - sPlus) / denom;
    if (Math.abs(shift) <= 1.0) {
      betterTau = bestTau + shift;
    }
  }

  if (betterTau <= 0) return null;
  const f0 = sampleRate / betterTau;
  if (!Number.isFinite(f0) || f0 < minFreqHz || f0 > maxFreqHz) return null;

  return {
    f0,
    aperiodicity: s0,
  };
}

/**
 * Classify median F0 and compute confidence from voiced-frame ratio + distance from threshold.
 * Thresholds:
 * - median F0 < 160 Hz => male (km-KH-PisethNeural)
 * - median F0 > 175 Hz => female (km-KH-SreymomNeural)
 * - 160..175 Hz (or insufficient voiced frames) => uncertain (no silent guess)
 */
function classifyPitchGender(medianHz, voicedFrames, totalFrames, opts = {}) {
  const maleMaxHz = opts.maleMaxHz ?? SCAN_DEFAULTS.maleMaxHz;
  const femaleMinHz = opts.femaleMinHz ?? SCAN_DEFAULTS.femaleMinHz;
  const minVoicedFrames = opts.minVoicedFrames ?? SCAN_DEFAULTS.minVoicedFrames;
  const minVoicedRatio = opts.minVoicedRatio ?? SCAN_DEFAULTS.minVoicedRatio;
  const distanceScaleHz = opts.distanceScaleHz ?? SCAN_DEFAULTS.distanceScaleHz;
  const voicedRatioFullScore = opts.voicedRatioFullScore ?? SCAN_DEFAULTS.voicedRatioFullScore;

  const safeTotal = Math.max(0, Number(totalFrames) || 0);
  const safeVoiced = Math.max(0, Number(voicedFrames) || 0);
  const voicedRatio = safeTotal > 0 ? clamp(safeVoiced / safeTotal, 0, 1) : 0;
  const voicedScore = clamp(voicedRatio / voicedRatioFullScore, 0, 1);

  if (
    medianHz === null ||
    medianHz === undefined ||
    !Number.isFinite(Number(medianHz)) ||
    Number(medianHz) <= 0 ||
    safeVoiced < minVoicedFrames ||
    voicedRatio < minVoicedRatio
  ) {
    return {
      gender: "uncertain",
      voiceId: null,
      medianHz: Number.isFinite(Number(medianHz)) && Number(medianHz) > 0 ? round1(Number(medianHz)) : null,
      confidence: safeVoiced > 0 ? round2(clamp(0.2 * voicedScore, 0, 0.2)) : 0,
      voicedFrames: safeVoiced,
      totalFrames: safeTotal,
      voicedRatio: round3(voicedRatio),
      distanceHz: 0,
    };
  }

  const hz = round1(Number(medianHz));

  if (hz < maleMaxHz) {
    const distanceHz = round1(maleMaxHz - hz);
    const distanceScore = clamp(distanceHz / distanceScaleHz, 0, 1);
    const confidence = round2(clamp(0.45 * voicedScore + 0.55 * distanceScore, 0.05, 0.99));
    return {
      gender: "male",
      voiceId: VOICE_BY_GENDER.male,
      medianHz: hz,
      confidence,
      voicedFrames: safeVoiced,
      totalFrames: safeTotal,
      voicedRatio: round3(voicedRatio),
      distanceHz,
    };
  }

  if (hz > femaleMinHz) {
    const distanceHz = round1(hz - femaleMinHz);
    const distanceScore = clamp(distanceHz / distanceScaleHz, 0, 1);
    const confidence = round2(clamp(0.45 * voicedScore + 0.55 * distanceScore, 0.05, 0.99));
    return {
      gender: "female",
      voiceId: VOICE_BY_GENDER.female,
      medianHz: hz,
      confidence,
      voicedFrames: safeVoiced,
      totalFrames: safeTotal,
      voicedRatio: round3(voicedRatio),
      distanceHz,
    };
  }

  // Uncertain overlap band: 160 <= medianHz <= 175 Hz — never silently guess
  const confidence = round2(clamp(0.35 * voicedScore, 0.05, 0.35));
  return {
    gender: "uncertain",
    voiceId: null,
    medianHz: hz,
    confidence,
    voicedFrames: safeVoiced,
    totalFrames: safeTotal,
    voicedRatio: round3(voicedRatio),
    distanceHz: 0,
  };
}

/**
 * Analyze a single segment's original PCM audio slice:
 * 1. Trims 15% from both ends.
 * 2. Ignores silent & unvoiced frames.
 * 3. Computes median F0 of voiced frames via YIN.
 * 4. Classifies male / female / uncertain + confidence.
 */
function analyzeSegmentPitchPcm(pcmData, sampleRate, startSec, endSec, opts = {}) {
  const sr = Number(sampleRate) || SCAN_DEFAULTS.sampleRate;
  const trimRatio = opts.trimRatio ?? SCAN_DEFAULTS.trimRatio;
  const windowSize = opts.windowSize ?? SCAN_DEFAULTS.windowSize;
  const hopSize = opts.hopSize ?? SCAN_DEFAULTS.hopSize;
  const minFreqHz = opts.minFreqHz ?? SCAN_DEFAULTS.minFreqHz;
  const maxFreqHz = opts.maxFreqHz ?? SCAN_DEFAULTS.maxFreqHz;
  const minRmsFloor = opts.minRmsFloor ?? SCAN_DEFAULTS.minRmsFloor;
  const relativeRmsGate = opts.relativeRmsGate ?? SCAN_DEFAULTS.relativeRmsGate;

  const trimmed = trimSegmentWindow(startSec, endSec, trimRatio);
  if (!pcmData || pcmData.length === 0 || trimmed.durationSec <= 0) {
    return classifyPitchGender(null, 0, 0, opts);
  }

  const startSample = clamp(Math.floor(trimmed.startSec * sr), 0, pcmData.length);
  const endSample = clamp(Math.floor(trimmed.endSec * sr), startSample, pcmData.length);
  const sliceLen = endSample - startSample;

  const minLag = Math.max(2, Math.floor(sr / maxFreqHz));
  const maxLag = Math.floor(sr / minFreqHz);

  if (sliceLen < windowSize + maxLag + 1) {
    return classifyPitchGender(null, 0, 0, opts);
  }

  // Convert slice once to normalized Float32 samples
  const samples = new Float32Array(sliceLen);
  if (pcmData instanceof Float32Array) {
    samples.set(pcmData.subarray(startSample, endSample));
  } else {
    for (let i = 0; i < sliceLen; i++) {
      samples[i] = pcmData[startSample + i] / 32768.0;
    }
  }

  const numFrames = Math.floor((sliceLen - windowSize - maxLag) / hopSize) + 1;
  if (numFrames <= 0) {
    return classifyPitchGender(null, 0, 0, opts);
  }

  // Pass 1: Frame RMS & adaptive noise/silence gate
  const frameRms = new Float32Array(numFrames);
  let peakRms = 0;
  for (let f = 0; f < numFrames; f++) {
    const off = f * hopSize;
    let energy = 0;
    for (let i = 0; i < windowSize; i++) {
      const s = samples[off + i];
      energy += s * s;
    }
    const rms = Math.sqrt(energy / windowSize);
    frameRms[f] = rms;
    if (rms > peakRms) peakRms = rms;
  }

  if (peakRms < minRmsFloor) {
    return classifyPitchGender(null, 0, numFrames, opts);
  }

  const rmsGate = Math.max(minRmsFloor, peakRms * relativeRmsGate);

  // Pass 2: YIN F0 on non-silent frames, ignoring unvoiced/aperiodic frames
  const voicedF0s = [];
  for (let f = 0; f < numFrames; f++) {
    if (frameRms[f] < rmsGate) continue;
    const est = estimateYinFrameF0(samples, f * hopSize, windowSize, sr, minLag, maxLag, opts);
    if (est && Number.isFinite(est.f0)) {
      voicedF0s.push(est.f0);
    }
  }

  const medianHz = computeMedian(voicedF0s);
  return classifyPitchGender(medianHz, voicedF0s.length, numFrames, opts);
}

/**
 * Determine whether a segment's gender is locked by manual user action.
 */
function isSegmentManualGender(segment) {
  if (!segment || typeof segment !== "object") return false;
  return Boolean(
    segment.manualCharacterOverridden === true ||
    segment.genderSource === "manual" ||
    segment.userOverridden === true ||
    segment.voiceAssignmentSource === "manual" ||
    Boolean(segment.voiceOverride)
  );
}

/**
 * Resolve segment [startSec, endSec] in seconds from canonical or legacy fields.
 */
function resolveSegmentTimeRange(segment) {
  const parseBound = (secVal, strVal) => {
    if (secVal !== undefined && secVal !== null && secVal !== "" && Number.isFinite(Number(secVal))) {
      return Number(secVal);
    }
    return parseTimeToSec(strVal, NaN);
  };
  const startSec = parseBound(segment?.startSec ?? segment?.startSeconds, segment?.start ?? segment?.startTime);
  const endSec = parseBound(segment?.endSec ?? segment?.endSeconds, segment?.end ?? segment?.endTime);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    return null;
  }
  return { startSec, endSec };
}

function normalizeBinaryGender(raw) {
  if (!raw || typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "male" || v === "m" || v === "boy" || v === "man" || v === "ប្រុស") return "male";
  if (v === "female" || v === "f" || v === "girl" || v === "woman" || v === "ស្រី") return "female";
  return null;
}

function inferGenderFromVoiceId(voiceId) {
  if (!voiceId || typeof voiceId !== "string") return null;
  const v = voiceId.trim().toLowerCase();
  if (v.includes("piseth") || v === "male") return "male";
  if (v.includes("sreymom") || v === "female") return "female";
  return null;
}

function inferGenderFromSpeakerLabel(label) {
  if (!label || typeof label !== "string") return null;
  const raw = label.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const hasFemale =
    raw.includes("ស្រី") ||
    raw.includes("នាង") ||
    raw.includes("女") ||
    /\b(female|woman|girl|lady|mother|mom|sister|aunt|wife|queen|princess)\b/i.test(lower);
  const hasMale =
    raw.includes("ប្រុស") ||
    raw.includes("លោក") ||
    raw.includes("男") ||
    /\b(male|man|boy|father|dad|brother|uncle|husband|king|prince)\b/i.test(lower);
  if (hasFemale && !hasMale) return "female";
  if (hasMale && !hasFemale) return "male";
  return null;
}

function inferGenderFromPronounPair(segment) {
  const candidates = [
    segment?.pronounPair,
    segment?.selfPronoun,
    segment?.pronoun,
    segment?.pronounHint,
  ];
  const classifyToken = (token) => {
    if (!token || typeof token !== "string") return null;
    const text = token.trim();
    if (!text) return null;
    const hasFemale = text.includes("អូន") || text.includes("នាង") || text.includes("ខ្ញុំស្រី");
    const hasMale = text.includes("បង") || text.includes("លោក") || text.includes("ខ្ញុំប្រុស");
    if (hasFemale && !hasMale) return "female";
    if (hasMale && !hasFemale) return "male";
    return null;
  };
  for (const raw of candidates) {
    if (!raw) continue;
    if (typeof raw === "object") {
      const selfPart = raw.self ?? raw.speaker ?? raw.first ?? raw.from ?? null;
      const fromSelf = classifyToken(typeof selfPart === "string" ? selfPart : "");
      if (fromSelf) return fromSelf;
      continue;
    }
    const str = String(raw).trim();
    if (!str) continue;
    // For pairs like "អូន/បង" or "បង -> អូន", the first token represents the speaker's self-pronoun
    const parts = str.split(/\s*(?:->|=>|\/|,|\||-)\s*/).filter(Boolean);
    if (parts.length >= 2) {
      const firstHit = classifyToken(parts[0]);
      if (firstHit) return firstHit;
    }
    const directHit = classifyToken(str);
    if (directHit) return directHit;
  }
  return null;
}

/**
 * Deterministic Visual/Context tie-breaker for ambiguous pitch (155-180 Hz)
 * or low-confidence/unvoiced frames.
 * Priority: visualGender > segment gender > existing voice > speaker hint (ស្រី/ប្រុស) > pronounPair (អូន/បង).
 */
function resolveSegmentContextGenderHint(segment) {
  if (!segment || typeof segment !== "object") return null;

  const visual = normalizeBinaryGender(segment.visualGender);
  if (visual) return { gender: visual, source: "visualGender" };

  const existingGender =
    normalizeBinaryGender(segment.gender) ||
    normalizeBinaryGender(segment.voiceGender) ||
    normalizeBinaryGender(segment.speakerGender);
  if (existingGender) return { gender: existingGender, source: "segmentGender" };

  const voiceGender =
    inferGenderFromVoiceId(segment.voiceId) ||
    inferGenderFromVoiceId(segment.khmerVoiceId) ||
    inferGenderFromVoiceId(segment.voice);
  if (voiceGender) return { gender: voiceGender, source: "voice" };

  const speakerGender =
    inferGenderFromSpeakerLabel(segment.speaker) ||
    inferGenderFromSpeakerLabel(segment.speakerName) ||
    inferGenderFromSpeakerLabel(segment.character) ||
    inferGenderFromSpeakerLabel(segment.speakerLabel);
  if (speakerGender) return { gender: speakerGender, source: "speaker" };

  const pronounGender = inferGenderFromPronounPair(segment);
  if (pronounGender) return { gender: pronounGender, source: "pronounPair" };

  return null;
}

/**
 * Apply pitch-scan analysis result to one segment without ever overwriting manual segments.
 * Hybrid Audio + Visual/Context rule:
 * - High-confidence pitch (< 155 Hz => male, > 180 Hz => female with sufficient voiced frames) trusts Audio 100%.
 * - Ambiguous band (155-180 Hz) or low-confidence/unvoiced frames use deterministic visual/context tie-breaker.
 */
function applyPitchScanResultToSegment(segment, analysis) {
  if (isSegmentManualGender(segment)) {
    return {
      segment: { ...segment, genderSource: "manual" },
      skippedManual: true,
      voiceChanged: false,
      tieBreakerUsed: false,
    };
  }

  const hasGeneratedAudio = Boolean(
    segment.audioUrl || segment.audioPath || segment.audioFile || segment.audioGenerated
  );
  const currentVoiceId = segment.voiceId || segment.khmerVoiceId || segment.voice || "";

  const hz = analysis?.medianHz;
  const hasSufficientVoiced =
    hz !== null &&
    hz !== undefined &&
    Number.isFinite(Number(hz)) &&
    Number(hz) > 0 &&
    (Number(analysis?.voicedFrames) || 0) >= SCAN_DEFAULTS.minVoicedFrames &&
    (Number(analysis?.voicedRatio) || 0) >= SCAN_DEFAULTS.minVoicedRatio;

  const isHighConfidenceAudio =
    hasSufficientVoiced &&
    ((analysis.gender === "male" && Number(hz) < SCAN_DEFAULTS.highConfMaleMaxHz) ||
      (analysis.gender === "female" && Number(hz) > SCAN_DEFAULTS.highConfFemaleMinHz));

  const buildResolvedSegment = (resolvedGender, { tieBreakerSource = null } = {}) => {
    const targetVoiceId = VOICE_BY_GENDER[resolvedGender];
    const voiceChanged = currentVoiceId !== targetVoiceId;
    const audioOutdatedPatch = voiceChanged
      ? {
          audioOutdated: true,
          ttsStatus: "outdated",
          ...(hasGeneratedAudio ? { audioGenerated: false } : {}),
        }
      : {};

    return {
      skippedManual: false,
      voiceChanged,
      tieBreakerUsed: Boolean(tieBreakerSource),
      segment: {
        ...segment,
        gender: resolvedGender,
        medianHz: analysis.medianHz,
        confidence: analysis.confidence,
        genderSource: "auto",
        voicedRatio: analysis.voicedRatio,
        voicedFrames: analysis.voicedFrames,
        voiceGender: resolvedGender,
        speakerGender: resolvedGender.toUpperCase(),
        voiceId: targetVoiceId,
        khmerVoiceId: targetVoiceId,
        voice: targetVoiceId,
        voiceAssignmentSource: tieBreakerSource ? "hybrid_context_tiebreak" : "pitch_scan",
        genderDetectionSource: tieBreakerSource ? "hybrid_context_tiebreak" : "pitch_scan",
        ...(tieBreakerSource ? { hybridTieBreakerSource: tieBreakerSource } : {}),
        genderConfidence: analysis.confidence,
        acousticF0: analysis.medianHz !== null ? Math.round(analysis.medianHz) : 0,
        pitchHz: analysis.medianHz !== null ? Math.round(analysis.medianHz) : 0,
        acousticGender: analysis.gender === "male" || analysis.gender === "female" ? analysis.gender : "unknown",
        audioGender: analysis.gender === "male" || analysis.gender === "female" ? analysis.gender : "unknown",
        acousticConfidence: analysis.confidence,
        acousticAmbiguous: Boolean(tieBreakerSource),
        unverifiedSpeaker: false,
        speakerReviewNeeded: false,
        speakerStatus: "verified",
        isFallback: false,
        userOverridden: false,
        ...audioOutdatedPatch,
      },
    };
  };

  if (isHighConfidenceAudio) {
    return buildResolvedSegment(analysis.gender);
  }

  // Ambiguous band (155-180 Hz) or low-confidence/unvoiced: prefer deterministic visual/context tie-breaker
  const contextHint = resolveSegmentContextGenderHint(segment);
  if (contextHint) {
    return buildResolvedSegment(contextHint.gender, { tieBreakerSource: contextHint.source });
  }

  if (analysis.gender === "male" || analysis.gender === "female") {
    return buildResolvedSegment(analysis.gender);
  }

  // Uncertain (160-175 Hz or silent/unvoiced) with no context hint: never silently guess!
  return {
    skippedManual: false,
    voiceChanged: false,
    tieBreakerUsed: false,
    segment: {
      ...segment,
      gender: "uncertain",
      medianHz: analysis.medianHz,
      confidence: analysis.confidence,
      genderSource: "auto",
      voicedRatio: analysis.voicedRatio,
      voicedFrames: analysis.voicedFrames,
      voiceGender: "uncertain",
      speakerGender: "UNKNOWN",
      voiceAssignmentSource: "pitch_scan_uncertain",
      genderDetectionSource: "pitch_scan",
      genderConfidence: analysis.confidence,
      acousticF0: analysis.medianHz !== null ? Math.round(analysis.medianHz) : 0,
      pitchHz: analysis.medianHz !== null ? Math.round(analysis.medianHz) : 0,
      acousticGender: "unknown",
      audioGender: "unknown",
      acousticConfidence: analysis.confidence,
      acousticAmbiguous: true,
      unverifiedSpeaker: true,
      speakerReviewNeeded: true,
      speakerStatus: "review_needed",
      userOverridden: false,
    },
  };
}

/**
 * Decode original episode audio once to 16 kHz mono s16le PCM using existing FFmpeg.
 */
function extractOriginalAudioPcm(mediaPath, pcmPath, { sampleRate = SCAN_DEFAULTS.sampleRate, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(createAbortError("Speaker gender scan stopped before audio extraction"));
    }
    if (!mediaPath || !fs.existsSync(mediaPath)) {
      return reject(new Error(`Original media file not found: ${mediaPath || "(empty)"}`));
    }

    const args = [
      "-y",
      "-threads", "2",
      "-i", mediaPath,
      "-vn",
      "-af", "highpass=f=65,lowpass=f=1000",
      "-f", "s16le",
      "-ac", "1",
      "-ar", String(sampleRate),
      pcmPath,
    ];

    let settled = false;
    let stderrBuf = "";
    const child = spawn(FFMPEG_PATH, args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    applyBelowNormalPriority(child);
    registerProcess(child, { type: "ffmpeg", label: "speaker-gender-scan-pcm" });

    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    const onAbort = () => {
      killChildProcess(child);
      if (!settled) {
        settled = true;
        reject(createAbortError("Speaker gender scan stopped"));
      }
    };
    const detach = () => {
      if (signal) {
        try { signal.removeEventListener("abort", onAbort); } catch (_) {}
      }
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      detach();
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on("close", (code) => {
      detach();
      if (settled) return;
      settled = true;
      if (signal?.aborted) {
        return reject(createAbortError("Speaker gender scan stopped"));
      }
      if (code !== 0) {
        return reject(new Error(`FFmpeg audio extraction failed (exit ${code}): ${stderrBuf.trim()}`));
      }
      resolve(pcmPath);
    });
  });
}

function yieldImmediate() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Scan all segments of an episode using original audio F0 pitch measurement.
 * Never auto-runs; supports live progress callbacks and instant AbortSignal Stop.
 */
async function scanEpisodeSpeakerGender({
  mediaPath,
  segments = [],
  onProgress = null,
  signal = null,
  sampleRate = SCAN_DEFAULTS.sampleRate,
  audioSource = "original_video",
} = {}) {
  if (!Array.isArray(segments)) {
    throw new TypeError("segments must be an array");
  }
  const total = segments.length;
  if (total === 0) {
    return {
      audioSource,
      segments: [],
      summary: {
        total: 0,
        scanned: 0,
        maleCount: 0,
        femaleCount: 0,
        uncertainCount: 0,
        skippedManualCount: 0,
        changedVoiceCount: 0,
        changedCount: 0,
        unchangedCount: 0,
        audioSource,
        cancelled: false,
      },
    };
  }

  const report = (payload) => {
    if (typeof onProgress === "function") {
      try { onProgress(payload); } catch (_) {}
    }
  };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dragondub_gender_scan_"));
  const pcmPath = path.join(tempDir, "original_16k_mono.pcm");

  try {
    report({
      stage: "extracting",
      current: 0,
      total,
      percent: 5,
      audioSource,
      message: audioSource === "vocals_stem"
        ? "កំពុងអានសំឡេង vocals.wav (Step 4 Demucs)..."
        : "កំពុងអានសំឡេងដើម (Extracting original audio)...",
    });

    await extractOriginalAudioPcm(mediaPath, pcmPath, { sampleRate, signal });

    if (signal?.aborted) {
      throw createAbortError("Speaker gender scan stopped");
    }

    if (!fs.existsSync(pcmPath) || fs.statSync(pcmPath).size < 64) {
      throw new Error("Original audio track is empty or could not be decoded");
    }

    const pcmBuf = await fs.promises.readFile(pcmPath);
    const pcmData = new Int16Array(
      pcmBuf.buffer,
      pcmBuf.byteOffset,
      Math.floor(pcmBuf.byteLength / 2)
    );

    const updatedSegments = [];
    let scanned = 0;
    let maleCount = 0;
    let femaleCount = 0;
    let uncertainCount = 0;
    let skippedManualCount = 0;
    let changedVoiceCount = 0;

    for (let i = 0; i < total; i++) {
      if (signal?.aborted) {
        return {
          segments: updatedSegments.concat(segments.slice(i)),
          summary: {
            total,
            scanned,
            maleCount,
            femaleCount,
            uncertainCount,
            skippedManualCount,
            changedVoiceCount,
            cancelled: true,
          },
        };
      }

      const seg = segments[i];
      if (isSegmentManualGender(seg)) {
        const applied = applyPitchScanResultToSegment(seg, null);
        updatedSegments.push(applied.segment);
        skippedManualCount += 1;
        scanned += 1;
        const g = String(applied.segment.gender || applied.segment.voiceGender || "").toLowerCase();
        if (g === "male") maleCount += 1;
        else if (g === "female") femaleCount += 1;
      } else {
        const range = resolveSegmentTimeRange(seg);
        const analysis = range
          ? analyzeSegmentPitchPcm(pcmData, sampleRate, range.startSec, range.endSec)
          : classifyPitchGender(null, 0, 0);
        const applied = applyPitchScanResultToSegment(seg, analysis);
        updatedSegments.push(applied.segment);
        scanned += 1;
        if (applied.voiceChanged) changedVoiceCount += 1;
        const resolvedGender = String(applied.segment.gender || "").toLowerCase();
        if (resolvedGender === "male") maleCount += 1;
        else if (resolvedGender === "female") femaleCount += 1;
        else uncertainCount += 1;
      }

      const pct = Math.min(99, Math.max(10, Math.round(10 + ((i + 1) / total) * 89)));
      report({
        stage: "scanning",
        current: i + 1,
        total,
        percent: pct,
        segmentId: seg?.id ?? i + 1,
        message: `កំពុងវាស់ Pitch F0 (${i + 1}/${total})...`,
      });

      // Yield periodically so Stop / SSE progress stay responsive on long episodes
      if ((i + 1) % 4 === 0 || i === total - 1) {
        await yieldImmediate();
      }
    }

    report({
      stage: "completed",
      current: total,
      total,
      percent: 100,
      message: `ស្កេនរួចរាល់: ប្រុស ${maleCount} · ស្រី ${femaleCount} · សង្ស័យ ${uncertainCount}`,
    });

    return {
      audioSource,
      segments: updatedSegments,
      summary: {
        total,
        scanned,
        maleCount,
        femaleCount,
        uncertainCount,
        skippedManualCount,
        changedVoiceCount,
        changedCount: changedVoiceCount,
        unchangedCount: Math.max(0, scanned - changedVoiceCount),
        audioSource,
        cancelled: false,
      },
    };
  } finally {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch (_) {}
  }
}

module.exports = {
  VOICE_BY_GENDER,
  SCAN_DEFAULTS,
  trimSegmentWindow,
  computeMedian,
  estimateYinFrameF0,
  classifyPitchGender,
  analyzeSegmentPitchPcm,
  isSegmentManualGender,
  resolveSegmentTimeRange,
  resolveSegmentContextGenderHint,
  applyPitchScanResultToSegment,
  extractOriginalAudioPcm,
  scanEpisodeSpeakerGender,
};
