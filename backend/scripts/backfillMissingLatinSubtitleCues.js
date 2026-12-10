'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseSrtContent } = require('../utils/subtitleParser');
const { buildEpisodeManifest } = require('../services/episode/episodeSummary');
const { atomicWriteJsonSync } = require('../services/episode/episodeJsonStore');

function parseArgs(argv) {
  const options = { apply: false, projectDir: '', srtDir: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--project-dir' || arg === '--srt-dir') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options[arg === '--project-dir' ? 'projectDir' : 'srtDir'] = value;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function printUsage() {
  console.log([
    'Usage:',
    '  node backend/scripts/backfillMissingLatinSubtitleCues.js --project-dir <project-dir> --srt-dir <srt-dir>',
    '  node backend/scripts/backfillMissingLatinSubtitleCues.js --project-dir <project-dir> --srt-dir <srt-dir> --apply',
    '',
    'Dry-run is the default. --apply inserts missing Latin/Pinyin name cues with audio pending.',
  ].join('\n'));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function toSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return NaN;
  const normalized = value.trim().replace(',', '.');
  if (!normalized) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(normalized)) return Number(normalized);
  const parts = normalized.split(':').map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return NaN;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return NaN;
}

function formatTimestamp(seconds) {
  const totalMs = Math.max(0, Math.round(Number(seconds) * 1000));
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const wholeSeconds = Math.floor((totalMs % 60000) / 1000);
  const milliseconds = totalMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}.${String(milliseconds).padStart(3, '0')}`;
}

function segmentText(segment) {
  return String(
    segment?.khmerText ??
    segment?.khmerTranslatedText ??
    segment?.khmer ??
    segment?.text ??
    segment?.originalChineseText ??
    ''
  ).trim();
}

function normalizeText(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function isLatinNameCue(text) {
  const cleaned = String(text || '').trim().replace(/[.!?…]+$/u, '').trim();
  if (!cleaned || !/^[A-Za-z\u00C0-\u024F'’.-]+(?:\s+[A-Za-z\u00C0-\u024F'’.-]+){0,3}$/.test(cleaned)) {
    return false;
  }
  const words = cleaned.split(/\s+/);
  if (words.some((word) => !/^[A-Z][a-z\u00C0-\u024F'’.-]*$/.test(word))) return false;
  return words.length > 1 || cleaned.length >= 3;
}

function isCoveredByExistingSegment(cue, segments) {
  const cueStart = toSeconds(cue.startSec ?? cue.startTime ?? cue.start);
  const cueEnd = toSeconds(cue.endSec ?? cue.endTime ?? cue.end);
  const cueText = normalizeText(segmentText(cue));
  return segments.some((segment) => {
    const segmentStart = toSeconds(segment.startSec ?? segment.startTime ?? segment.start);
    const segmentEnd = toSeconds(segment.endSec ?? segment.endTime ?? segment.end);
    const existingText = normalizeText(segmentText(segment));
    const overlap = Number.isFinite(segmentStart) && Number.isFinite(segmentEnd) &&
      Number.isFinite(cueStart) && Number.isFinite(cueEnd)
      ? Math.min(segmentEnd, cueEnd) - Math.max(segmentStart, cueStart)
      : -Infinity;
    const startsNearCue = Number.isFinite(segmentStart) && Number.isFinite(cueStart) &&
      Math.abs(segmentStart - cueStart) <= 0.4;
    return (cueText && existingText === cueText) || overlap >= 0.25 || startsNearCue;
  });
}

function createUniqueId(episodeId, cue, usedIds) {
  const sourceText = segmentText(cue);
  const seed = `${episodeId}\u0000${cue.startSec}\u0000${cue.endSec}\u0000${sourceText}`;
  const baseId = `srt_name_${sha256(seed).slice(0, 20)}`;
  let candidate = baseId;
  let suffix = 1;
  while (usedIds.has(candidate)) {
    candidate = `${baseId}_${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function collectUsedIds(segments) {
  const ids = new Set();
  for (const segment of segments) {
    for (const value of [segment.id, segment.segmentId, segment._uid]) {
      if (value !== undefined && value !== null && String(value)) ids.add(String(value));
    }
  }
  return ids;
}

function sortSegmentsChronologically(existingSegments, additions) {
  const originalCount = existingSegments.length;
  return [
    ...existingSegments.map((segment, index) => ({ segment, index })),
    ...additions.map((segment, index) => ({ segment, index: originalCount + index })),
  ]
    .sort((a, b) => {
      const byStart = toSeconds(a.segment.startSec) - toSeconds(b.segment.startSec);
      return byStart || a.index - b.index;
    })
    .map(({ segment }) => segment);
}

function planEpisode(projectDir, srtDir, episode) {
  const episodeNumber = Number(episode.episodeNumber);
  if (!Number.isInteger(episodeNumber) || episodeNumber < 1 || !episode.id) {
    throw new Error(`Invalid episode metadata: ${JSON.stringify({ id: episode.id, episodeNumber: episode.episodeNumber })}`);
  }
  const srtPath = path.join(srtDir, `EP${String(episodeNumber).padStart(2, '0')}.km.srt`);
  const sidecarPath = path.join(projectDir, 'episodes', String(episode.id), 'episode-data.json');
  if (!fs.existsSync(srtPath)) throw new Error(`Missing SRT for EP${episodeNumber}: ${srtPath}`);
  if (!fs.existsSync(sidecarPath)) throw new Error(`Missing episode data for EP${episodeNumber}: ${sidecarPath}`);

  const srtText = fs.readFileSync(srtPath, 'utf8');
  const parsed = parseSrtContent(srtText, undefined, {
    importMode: 'auto',
    subtitleLanguage: 'auto',
  });
  if (!parsed.success) throw new Error(`SRT parse failed for EP${episodeNumber}: ${(parsed.warnings || []).join('; ')}`);
  if (parsed.warnings?.length) {
    throw new Error(`SRT has parser warnings for EP${episodeNumber}: ${parsed.warnings.join('; ')}`);
  }

  const sidecarText = fs.readFileSync(sidecarPath, 'utf8');
  const sidecar = JSON.parse(sidecarText);
  if (!sidecar.scriptData || !Array.isArray(sidecar.scriptData.segments)) {
    throw new Error(`EP${episodeNumber} has no authoritative scriptData.segments array`);
  }
  const existingSegments = sidecar.scriptData.segments;
  const candidates = parsed.segments.filter((cue) => isLatinNameCue(segmentText(cue)));
  const missing = candidates.filter((cue) => !isCoveredByExistingSegment(cue, existingSegments));
  const usedIds = collectUsedIds(existingSegments);
  const additions = missing.map((cue) => {
    const id = createUniqueId(episode.id, cue, usedIds);
    return {
      ...cue,
      id,
      segmentId: id,
      _uid: id,
      source: 'external_srt',
      text: segmentText(cue),
      khmerTranslatedText: segmentText(cue),
      khmerText: segmentText(cue),
      khmer: segmentText(cue),
      translationStatus: 'translated',
      textStatus: 'ready',
      status: 'pending',
      audioFile: null,
      audioPath: null,
      audioUrl: null,
      ttsStatus: 'pending',
      audioOutdated: false,
    };
  });

  return {
    episode,
    episodeNumber,
    sidecarPath,
    sidecar,
    sidecarHash: sha256(sidecarText),
    originalSegments: existingSegments,
    originalSegmentsJson: JSON.stringify(existingSegments),
    additions,
  };
}

function planManifestSummary(plan) {
  const segments = sortSegmentsChronologically(plan.originalSegments, plan.additions);
  const sidecar = {
    ...plan.sidecar,
    scriptData: {
      ...plan.sidecar.scriptData,
      segments,
      totalSegments: segments.length,
    },
  };
  const fullEpisode = {
    ...plan.episode,
    ...sidecar,
    id: plan.episode.id,
    episodeNumber: plan.episode.episodeNumber,
    isSummary: false,
  };
  const computed = buildEpisodeManifest(fullEpisode);
  plan.nextManifestEpisode = { ...plan.episode, ...computed };
  plan.summaryKeys = Object.keys(computed);
  plan.summaryChanged = plan.summaryKeys.some(
    (key) => JSON.stringify(plan.episode[key]) !== JSON.stringify(plan.nextManifestEpisode[key])
  );
  plan.summaryStats = computed.summaryStats || {};
}

function createBackup(filePath, timestamp) {
  const backupPath = `${filePath}.bak-${timestamp}`;
  fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
  return backupPath;
}

function applyPlan(plan, backupPath) {
  const originalCount = plan.originalSegments.length;
  const addedIds = new Set(plan.additions.map((segment) => String(segment.id)));
  const nextSegments = sortSegmentsChronologically(plan.originalSegments, plan.additions);
  const retainedSegments = nextSegments.filter((segment) => !addedIds.has(String(segment.id)));
  if (JSON.stringify(retainedSegments) !== plan.originalSegmentsJson) {
    throw new Error(`Existing segments changed while planning EP${plan.episodeNumber}`);
  }
  plan.sidecar.scriptData.segments = nextSegments;
  plan.sidecar.scriptData.totalSegments = nextSegments.length;

  if (sha256(fs.readFileSync(plan.sidecarPath, 'utf8')) !== plan.sidecarHash) {
    throw new Error(`EP${plan.episodeNumber} changed since dry-run planning; refusing to overwrite`);
  }
  atomicWriteJsonSync(plan.sidecarPath, plan.sidecar);

  const saved = JSON.parse(fs.readFileSync(plan.sidecarPath, 'utf8'));
  const savedSegments = saved.scriptData?.segments;
  if (!Array.isArray(savedSegments)) throw new Error(`Saved EP${plan.episodeNumber} is missing scriptData.segments`);
  const savedRetained = savedSegments.filter((segment) => !addedIds.has(String(segment.id)));
  if (JSON.stringify(savedRetained) !== plan.originalSegmentsJson) {
    throw new Error(`Post-write verification found changed existing segments in EP${plan.episodeNumber}`);
  }
  for (const id of addedIds) {
    const added = savedSegments.find((segment) => String(segment.id) === id);
    if (!added || added.source !== 'external_srt' || added.audioUrl !== null || added.ttsStatus !== 'pending') {
      throw new Error(`Post-write verification failed for new segment ${id}`);
    }
  }
  return backupPath;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  if (!options.projectDir || !options.srtDir) {
    printUsage();
    throw new Error('Both --project-dir and --srt-dir are required');
  }

  const projectDir = path.resolve(options.projectDir);
  const srtDir = path.resolve(options.srtDir);
  const manifestPath = path.join(projectDir, 'series.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`Missing series manifest: ${manifestPath}`);
  if (!fs.statSync(srtDir).isDirectory()) throw new Error(`SRT path is not a directory: ${srtDir}`);

  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);
  if (!Array.isArray(manifest.episodes) || manifest.episodes.length === 0) {
    throw new Error('Series manifest contains no episodes');
  }
  if (String(manifest.id || '') !== path.basename(projectDir)) {
    throw new Error('Series id does not match the project directory name');
  }

  const episodeNumbers = new Set();
  const plans = manifest.episodes
    .slice()
    .sort((a, b) => Number(a.episodeNumber) - Number(b.episodeNumber))
    .map((episode) => {
      const number = Number(episode.episodeNumber);
      if (episodeNumbers.has(number)) throw new Error(`Duplicate episode number: ${number}`);
      episodeNumbers.add(number);
      return planEpisode(projectDir, srtDir, episode);
    });

  const totalAdded = plans.reduce((sum, plan) => sum + plan.additions.length, 0);
  for (const plan of plans) planManifestSummary(plan);
  for (const plan of plans) {
    console.log(`EP${String(plan.episodeNumber).padStart(2, '0')}: ${plan.originalSegments.length} existing segments; ${plan.additions.length} missing name cue(s)`);
    for (const segment of plan.additions) {
      console.log(`  + ${formatTimestamp(segment.startSec)}–${formatTimestamp(segment.endSec)}  ${segmentText(segment)}  audio=pending`);
    }
    const stats = plan.summaryStats;
    const ttsStatus = Number(stats.ar) === 1 ? 'ready' : (Number(stats.vm) > 0 ? 'pending' : 'review');
    console.log(`  summary: segmentCount=${stats.n || 0}, missingAudioCount=${stats.vm || 0}, ttsStatus=${ttsStatus}${plan.summaryChanged ? ' (sync needed)' : ' (in sync)'}`);
  }
  console.log(`Total: ${plans.length} episode(s), ${totalAdded} cue(s) to add.${options.apply ? '' : ' Dry-run only; no files changed.'}`);

  if (!options.apply) return;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const affectedPlans = plans.filter((item) => item.additions.length > 0);
  const summaryChanged = plans.some((plan) => plan.summaryChanged);
  if (sha256(fs.readFileSync(manifestPath, 'utf8')) !== sha256(manifestText)) {
    throw new Error('Series manifest changed since planning; refusing to continue');
  }
  for (const plan of plans) {
    if (sha256(fs.readFileSync(plan.sidecarPath, 'utf8')) !== plan.sidecarHash) {
      throw new Error(`EP${plan.episodeNumber} changed since planning; refusing to continue`);
    }
  }
  const manifestBackup = createBackup(manifestPath, timestamp);
  console.log(`Series manifest backup: ${manifestBackup}`);
  const backups = new Map(affectedPlans.map((plan) => [
    plan.sidecarPath,
    createBackup(plan.sidecarPath, timestamp),
  ]));
  for (const plan of affectedPlans) {
    const backupPath = applyPlan(plan, backups.get(plan.sidecarPath));
    console.log(`EP${String(plan.episodeNumber).padStart(2, '0')}: backup ${backupPath}; inserted ${plan.additions.length} cue(s), audio remains pending`);
  }

  if (summaryChanged) {
    const nextManifest = {
      ...manifest,
      episodes: plans.map((plan) => plan.nextManifestEpisode),
    };
    atomicWriteJsonSync(manifestPath, nextManifest);
  } else {
    const now = new Date();
    fs.utimesSync(manifestPath, now, now);
  }

  const savedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const plan of plans) {
    const savedEpisode = savedManifest.episodes.find((episode) => String(episode.id) === String(plan.episode.id));
    if (!savedEpisode || plan.summaryKeys.some(
      (key) => JSON.stringify(savedEpisode[key]) !== JSON.stringify(plan.nextManifestEpisode[key])
    )) {
      throw new Error(`Manifest summary verification failed for EP${plan.episodeNumber}`);
    }
    const stats = savedEpisode.summaryStats || {};
    const ttsStatus = Number(stats.ar) === 1 ? 'ready' : (Number(stats.vm) > 0 ? 'pending' : 'review');
    console.log(`Summary EP${String(plan.episodeNumber).padStart(2, '0')}: segmentCount=${stats.n || 0}, missingAudioCount=${stats.vm || 0}, ttsStatus=${ttsStatus}`);
  }
  console.log(`Manifest summaries ${summaryChanged ? 'updated' : 'already match sidecars'}; modification time refreshed for backend cache invalidation.`);
}

main();
