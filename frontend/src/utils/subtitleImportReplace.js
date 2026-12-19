/**
 * Pure helpers for explicit SRT/CSV upload-replace state normalization,
 * selective voice invalidation, and honest match/unmatched reporting.
 */

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

/**
 * Resolve the canonical Khmer text for a segment across all legacy/canonical aliases.
 * Prioritizes `khmerText` / `khmer` / `khmerTranslatedText` / `textKh` consistently.
 * @param {object|null|undefined} seg
 * @returns {string}
 */
export function resolveCanonicalKhmerText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return firstNonEmptyString(
    seg.khmerText,
    seg.khmer,
    seg.khmerTranslatedText,
    seg.textKh,
    seg.khmer_dialogue
  );
}

/**
 * Synchronize all Khmer text aliases on a segment so stale `khmerTranslatedText`
 * or `textKh` from earlier saves can never shadow replaced text in any UI component.
 * @param {object} seg
 * @param {string} [explicitKhmerText] - When provided (including empty string), overwrites all aliases.
 * @returns {object}
 */
export function normalizeReplacedSegment(seg, explicitKhmerText = undefined) {
  if (!seg || typeof seg !== 'object') return seg;
  const resolved = explicitKhmerText !== undefined
    ? String(explicitKhmerText ?? '').trim()
    : resolveCanonicalKhmerText(seg);
  return {
    ...seg,
    khmer: resolved,
    khmerText: resolved,
    khmerTranslatedText: resolved,
    textKh: resolved,
    khmer_dialogue: resolved,
    compactReviewedText: null,
    originalKhmerText: null,
  };
}

function normalizeGenderToken(val) {
  const token = String(val || '').trim().toLowerCase();
  if (token === 'female' || token === 'f' || token === 'girl' || token === 'woman') return 'female';
  if (token === 'male' || token === 'm' || token === 'boy' || token === 'man') return 'male';
  return '';
}

function getSegmentVoiceKey(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(seg.voiceId || seg.khmerVoiceId || seg.voice || '').trim();
}

function getSegmentGenderKey(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return normalizeGenderToken(seg.voiceGender || seg.speakerGender || seg.gender);
}

function findPreviousSegment(prevSegments, incomingSeg, index) {
  if (!Array.isArray(prevSegments) || prevSegments.length === 0) return null;
  if (incomingSeg && incomingSeg._uid) {
    const byUid = prevSegments.find((s) => s && s._uid === incomingSeg._uid);
    if (byUid) return byUid;
  }
  if (incomingSeg && incomingSeg.id !== undefined && incomingSeg.id !== null) {
    const byId = prevSegments.find((s) => s && String(s.id) === String(incomingSeg.id));
    if (byId) return byId;
  }
  if (incomingSeg && incomingSeg.segmentId !== undefined && incomingSeg.segmentId !== null) {
    const bySegId = prevSegments.find((s) => s && String(s.segmentId) === String(incomingSeg.segmentId));
    if (bySegId) return bySegId;
  }
  return prevSegments[index] || null;
}

/**
 * Apply an explicit SRT/CSV import replacement to UI segment state:
 * - Clears/replaces all Khmer text aliases for every matched clip so old text cannot survive.
 * - Invalidates old generated voice ONLY for clips whose Khmer text or voice/gender changed.
 * - Preserves existing generated voice for clips whose Khmer text and voice did not change.
 *
 * @param {Array<object>} prevSegments
 * @param {Array<object>} incomingSegments
 * @returns {{
 *   segments: Array<object>,
 *   matchedCount: number,
 *   replacedCount: number,
 *   voiceChangedCount: number,
 *   audioInvalidatedCount: number,
 *   hasAnyAudioInvalidated: boolean,
 * }}
 */
export function applyExplicitImportReplacementToSegments(prevSegments = [], incomingSegments = []) {
  const prevList = Array.isArray(prevSegments) ? prevSegments : [];
  const nextList = Array.isArray(incomingSegments) ? incomingSegments : [];

  let matchedCount = 0;
  let replacedCount = 0;
  let voiceChangedCount = 0;
  let audioInvalidatedCount = 0;

  const segments = nextList.map((rawIncoming, idx) => {
    const incoming = normalizeReplacedSegment(rawIncoming);
    const prev = findPreviousSegment(prevList, incoming, idx);
    if (!prev) {
      const hasNewKhmer = Boolean(incoming.khmerText);
      if (hasNewKhmer) replacedCount += 1;
      const needsAudio = Boolean(incoming.audioOutdated || (hasNewKhmer && !incoming.audioUrl && !incoming.audioPath && !incoming.audioFile));
      if (needsAudio) audioInvalidatedCount += 1;
      return incoming;
    }

    matchedCount += 1;
    const prevKhmer = resolveCanonicalKhmerText(prev);
    const nextKhmer = incoming.khmerText;
    const textChanged = nextKhmer !== prevKhmer;
    const prevVoice = getSegmentVoiceKey(prev);
    const nextVoice = getSegmentVoiceKey(incoming);
    const prevGender = getSegmentGenderKey(prev);
    const nextGender = getSegmentGenderKey(incoming);
    const voiceChanged = Boolean(
      (nextVoice && prevVoice && nextVoice !== prevVoice) ||
      (nextGender && prevGender && nextGender !== prevGender)
    );

    if (textChanged) replacedCount += 1;
    if (voiceChanged) voiceChangedCount += 1;

    const backendMarkedInvalidated = Boolean(
      incoming.audioOutdated === true ||
      incoming.audioGenerated === false ||
      incoming.ttsStatus === 'outdated' ||
      incoming.ttsStatus === 'pending'
    );

    if (textChanged || voiceChanged || backendMarkedInvalidated) {
      audioInvalidatedCount += 1;
      return {
        ...incoming,
        audioUrl: null,
        audioPath: null,
        audioFile: null,
        audioFileName: null,
        rawAudioPath: null,
        rawAudioFile: null,
        textHash: null,
        audioSignature: null,
        voiceAudioVariants: null,
        deliveryVariants: null,
        audioGenerated: false,
        audioOutdated: true,
        ttsStatus: incoming.ttsStatus === 'outdated' ? 'outdated' : (textChanged ? 'outdated' : (incoming.ttsStatus || 'pending')),
      };
    }

    // Unchanged clip: preserve existing generated voice if incoming omitted it
    const preservedAudioUrl = incoming.audioUrl || prev.audioUrl || null;
    const preservedAudioPath = incoming.audioPath || prev.audioPath || null;
    const preservedAudioFile = incoming.audioFile || prev.audioFile || null;
    const hasPreservedAudio = Boolean(preservedAudioUrl || preservedAudioPath || preservedAudioFile);

    return {
      ...incoming,
      ...(hasPreservedAudio ? {
        audioUrl: preservedAudioUrl,
        audioPath: preservedAudioPath,
        audioFile: preservedAudioFile,
        audioGenerated: prev.audioGenerated !== false,
        audioOutdated: false,
      } : {}),
    };
  });

  return {
    segments,
    matchedCount,
    replacedCount,
    voiceChangedCount,
    audioInvalidatedCount,
    hasAnyAudioInvalidated: audioInvalidatedCount > 0,
  };
}

/**
 * Normalize unmatched episode entries returned by backend SRT/CSV import endpoints.
 * @param {Array<object>} rawUnmatched
 * @returns {Array<{ episodeId: string, episodeNumber: number|null, title: string, reason: string }>}
 */
export function normalizeUnmatchedEpisodes(rawUnmatched = []) {
  if (!Array.isArray(rawUnmatched)) return [];
  return rawUnmatched
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const epNum = Number(item.episodeNumber);
      return {
        episodeId: String(item.episodeId ?? item.id ?? ''),
        episodeNumber: Number.isInteger(epNum) && epNum > 0 ? epNum : null,
        title: String(item.title || (Number.isInteger(epNum) && epNum > 0 ? `EP${epNum}` : (item.episodeId || 'Unknown'))),
        reasonCode: String(item.reasonCode || ''),
        reason: String(item.reason || item.message || 'មិនមានទិន្នន័យត្រូវគ្នាក្នុង File ដែលបាន Upload').trim(),
      };
    });
}

/**
 * Normalize API response from `/api/dubbing/import-subtitles`, `/api/dubbing/import-full-srt-split`,
 * or `/api/dubbing/import-gender-csv` into a unified, honest UI summary report.
 * @param {object} res
 * @param {number} [fallbackTotalEpisodes=0]
 * @returns {object}
 */
export function normalizeImportReportSummary(res = {}, fallbackTotalEpisodes = 0) {
  const safeRes = res && typeof res === 'object' ? res : {};
  const results = Array.isArray(safeRes.results) ? safeRes.results : [];
  const matchedEpisodes = Number(
    safeRes.matchedEpisodesCount ??
    safeRes.updatedCount ??
    (results.length > 0 ? results.length : (Array.isArray(safeRes.segments) && safeRes.segments.length > 0 ? 1 : 0))
  ) || 0;
  const totalEpisodes = Number(
    safeRes.totalEpisodes ??
    fallbackTotalEpisodes ??
    matchedEpisodes
  ) || matchedEpisodes;

  const unmatchedEpisodes = normalizeUnmatchedEpisodes(
    safeRes.unmatchedEpisodes || safeRes.skippedEpisodes || []
  );
  const unmatchedEpisodesCount = Math.max(
    unmatchedEpisodes.length,
    Number(safeRes.unmatchedCount ?? safeRes.skippedCount ?? Math.max(0, totalEpisodes - matchedEpisodes)) || 0
  );

  const summedReplacedFromResults = results.reduce(
    (sum, r) => sum + (Number(r?.replacedCount ?? r?.khmerReplacedCount ?? 0) || 0),
    0
  );
  const summedMatchedFromResults = results.reduce(
    (sum, r) => sum + (Number(r?.matchedCount ?? r?.segmentCount ?? 0) || 0),
    0
  );
  const summedInvalidatedFromResults = results.reduce(
    (sum, r) => sum + (Number(r?.audioInvalidatedCount ?? r?.voiceChangedCount ?? 0) || 0),
    0
  );

  const matchedClips = Number(
    safeRes.totalMatchedCues ??
    safeRes.matchedCount ??
    safeRes.count ??
    (summedMatchedFromResults || (Array.isArray(safeRes.segments) ? safeRes.segments.length : 0))
  ) || 0;

  const replacedClips = Number(
    safeRes.totalReplacedClips ??
    safeRes.replacedCount ??
    safeRes.khmerReplacedCount ??
    safeRes.textReplacedCount ??
    summedReplacedFromResults
  ) || 0;

  const voiceChangedClips = Number(
    safeRes.totalVoiceChanged ??
    safeRes.voiceChangedCount ??
    0
  ) || 0;

  const audioInvalidatedClips = Number(
    safeRes.audioInvalidatedCount ??
    safeRes.totalAudioInvalidated ??
    summedInvalidatedFromResults
  ) || 0;

  const genderSummary = safeRes.genderCsvSummary || safeRes.genderTagSummary || {};

  return {
    matchedEpisodes,
    totalEpisodes,
    unmatchedEpisodesCount,
    unmatchedEpisodes,
    matchedClips,
    replacedClips,
    voiceChangedClips,
    audioInvalidatedClips,
    femaleCount: Number(genderSummary.femaleCount ?? safeRes.femaleCount ?? 0) || 0,
    maleCount: Number(genderSummary.maleCount ?? safeRes.maleCount ?? 0) || 0,
    lowConfidenceCount: Number(genderSummary.lowConfidenceCount ?? safeRes.lowConfidenceCount ?? 0) || 0,
    mixedCount: Number(genderSummary.mixedCount ?? 0) || 0,
    pronounHintCount: Number(genderSummary.pronounHintCount ?? 0) || 0,
    updatedAt: Number(safeRes.updatedAt || safeRes.lastImportAt || 0) || 0,
    lastImportAt: Number(safeRes.lastImportAt || safeRes.updatedAt || 0) || 0,
    warnings: Array.isArray(safeRes.warnings) ? safeRes.warnings : [],
    message: String(safeRes.message || '').trim(),
  };
}

/**
 * Group unmatched episodes by reason for compact, honest UI reporting
 * (never a silent partial match like 24/150 with no explanation).
 * @param {Array<{ episodeId: string, episodeNumber: number|null, title: string, reason: string }>} unmatchedEpisodes
 * @returns {Array<{ reason: string, count: number, sampleLabels: string[] }>}
 */
export function summarizeUnmatchedReasons(unmatchedEpisodes = []) {
  const byReason = new Map();
  for (const item of normalizeUnmatchedEpisodes(unmatchedEpisodes)) {
    const key = item.reason;
    let bucket = byReason.get(key);
    if (!bucket) {
      bucket = { reason: key, count: 0, sampleLabels: [] };
      byReason.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.sampleLabels.length < 4) {
      bucket.sampleLabels.push(item.episodeNumber ? `EP${item.episodeNumber}` : item.title);
    }
  }
  return Array.from(byReason.values()).sort((a, b) => b.count - a.count);
}

/**
 * Resolve target episode IDs and `autoExpandFullCsv` flag for Batch `Upload .CSV`.
 * When the user selects a subset of episodes (e.g. EP58..EP150, leaving EP1..EP57 unchecked),
 * ALWAYS honor the exact selected subset and disable `autoExpandFullCsv` so unselected
 * episodes are never touched, even for multi-episode CSV files without a `part`/`episode` column.
 *
 * @param {Array<{ id: string }>} episodes
 * @param {Set<string>|Array<string>} selectedEpIds
 * @returns {{ episodeIds: Array<string>|null, autoExpandFullCsv: boolean }}
 */
export function resolveGenderCsvImportTarget(episodes = [], selectedEpIds = null) {
  const epList = Array.isArray(episodes) ? episodes : [];
  const selectedSet = selectedEpIds instanceof Set
    ? selectedEpIds
    : new Set(Array.isArray(selectedEpIds) ? selectedEpIds : []);

  const selectedList = epList
    .filter((ep) => ep && selectedSet.has(ep.id))
    .map((ep) => ep.id);

  if (selectedList.length > 0 && selectedList.length < epList.length) {
    return {
      episodeIds: selectedList,
      autoExpandFullCsv: false,
    };
  }

  return {
    episodeIds: null,
    autoExpandFullCsv: false,
  };
}

/**
 * Build an honest Khmer + English import summary banner message that reports
 * matched episodes, replaced clips, and any unmatched episodes with reasons.
 * @param {object} report - output of `normalizeImportReportSummary`
 * @param {'single_srt'|'full_srt'|'gender_csv'} [kind='gender_csv']
 * @param {string} [targetEpLabel='']
 * @returns {string}
 */
export function buildHonestImportBannerMessage(report, kind = 'gender_csv', targetEpLabel = '') {
  if (!report) return '';
  const parts = [];

  if (kind === 'single_srt') {
    const label = targetEpLabel ? ` (${targetEpLabel})` : '';
    const baseCount = report.replacedClips > 0
      ? `ជំនួស ${report.replacedClips}/${report.matchedClips || report.replacedClips} ឃ្លា`
      : `Import ${report.matchedClips} ឃ្លា`;
    parts.push(`Import Subtitle ជោគជ័យ${label}: ${baseCount}`);
  } else if (kind === 'full_srt') {
    parts.push(`Import Full .SRT: ត្រូវគ្នា ${report.matchedEpisodes}/${report.totalEpisodes} ភាគ`);
    if (report.replacedClips > 0) {
      parts.push(`ជំនួសអក្សរខ្មែរ ${report.replacedClips} ឃ្លា`);
    }
  } else {
    parts.push(`Import CSV: ត្រូវគ្នា ${report.matchedEpisodes}/${report.totalEpisodes} ភាគ`);
    if (report.replacedClips > 0) {
      parts.push(`ជំនួសអក្សរខ្មែរ ${report.replacedClips} ឃ្លា`);
    }
    if (report.femaleCount > 0 || report.maleCount > 0) {
      parts.push(`👩 ${report.femaleCount} · 👨 ${report.maleCount}`);
    }
  }

  if (report.audioInvalidatedClips > 0) {
    parts.push(`សំឡេងត្រូវ Regen ${report.audioInvalidatedClips} ឃ្លា`);
  }

  if (report.unmatchedEpisodesCount > 0) {
    const reasonGroups = summarizeUnmatchedReasons(report.unmatchedEpisodes);
    if (reasonGroups.length > 0) {
      const topReasons = reasonGroups
        .slice(0, 2)
        .map((g) => `${g.count} ភាគ (${g.reason})`)
        .join('; ');
      parts.push(`⚠️ មិនត្រូវគ្នា ${report.unmatchedEpisodesCount} ភាគ: ${topReasons}`);
    } else {
      parts.push(`⚠️ មិនត្រូវគ្នា ${report.unmatchedEpisodesCount} ភាគ`);
    }
  }

  return parts.join(' • ');
}
