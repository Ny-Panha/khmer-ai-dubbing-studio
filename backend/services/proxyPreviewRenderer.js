const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { registerProcess } = require('../utils/processRegistry');
const {
  FFMPEG_PATH, getMediaInfo, buildDynamicDuckingFilter, buildFightSfxAudioFilter,
  resolveAudioMixPolicy, createSynchronizedNarrationAudio, resolveSegmentStartSec,
} = require('./ffmpegService');
const { isAdClip, resolveAdMediaPath } = require('./ffmpeg/ffmpegVideoAdsHelper');
const { ensureCachedStemSfxRescued } = require('./audioSeparationService');
const { isPureNonSpeechSegment } = require('../utils/nonSpeechVocalsOverlay');
const {
  SELECTIVE_CLEAN_BGM_FILENAME,
  isPureNonSpeechForBgm,
  extractProtectedNonSpeechIntervals,
  readSelectiveSfxPreserveIntervals,
  ensureSelectiveCleanBgmUpToDate,
} = require('./selectiveCleanBgmService');

// Sample the same first-covering-clip rule as timeline scrubbing. A clip named
// Gap contains actual source footage. Only uncovered timeline space is black.
function planRanges(clips, sourceDuration) {
  if (!clips.length) return [{ start: 0, end: sourceDuration, source: 0 }];
  const ranges = [];
  const sorted = [...clips].filter(c => c && Number(c.end) > Number(c.start)).sort((a, b) => Number(a.start) - Number(b.start));
  const appendRange = (start, end, source, isAd = false) => {
    const safeStart = Math.round(Math.max(0, Number(start) || 0) * 1e6) / 1e6;
    const safeEnd = Math.round(Math.min(sourceDuration, Math.max(safeStart, Number(end) || 0)) * 1e6) / 1e6;
    if (safeEnd <= safeStart) return;
    const prev = ranges.at(-1);
    const prevIsSource = prev && prev.source !== null && prev.source !== undefined;
    const nextIsSource = source !== null && source !== undefined;
    const contiguous = prev && !prev.isAd && !isAd &&
      Math.abs(prev.end - safeStart) < 0.001 &&
      ((prevIsSource && nextIsSource &&
        Math.abs(prev.source + (safeStart - prev.start) - source) < 0.0001) ||
       (!prevIsSource && !nextIsSource));
    if (contiguous) {
      prev.end = safeEnd;
      return prev;
    } else {
      const range = isAd ? { start: safeStart, end: safeEnd, source, isAd: true } : { start: safeStart, end: safeEnd, source };
      ranges.push(range);
      return range;
    }
  };
  let cursor = 0;
  for (const c of sorted) {
    if (isAdClip(c)) {
      const dur = Number(c.end) - Number(c.start);
      const start = Number(c.start);
      const end = Math.min(sourceDuration, start + dur);
      if (start > cursor) appendRange(cursor, start, null);
      const adRange = appendRange(start, end, Math.max(0, Number(c.sourceStart) || 0), true);
      if (adRange) {
        adRange.adPath = resolveAdMediaPath(c);
        adRange.adVolume = Number.isFinite(Number(c.adVolume)) ? Number(c.adVolume) : 1.0;
        adRange.isMuted = Boolean(c.isMuted);
        adRange.dur = end - start;
      }
      cursor = Math.max(cursor, end);
      continue;
    }
    const clipStart = Math.round(Math.max(0, Number(c.start) || 0) * 1e6) / 1e6;
    const clipEnd = Math.round(Math.max(clipStart, Number(c.end) || clipStart) * 1e6) / 1e6;
    if (clipStart > cursor) appendRange(cursor, clipStart, null);
    const effectiveStart = Math.max(cursor, clipStart);
    if (clipEnd <= effectiveStart) continue;
    const trimDelta = effectiveStart - clipStart;
    const source = (c.sourceStart ?? c.start) + trimDelta;
    const available = Math.min(c.sourceEnd ?? sourceDuration, sourceDuration) - source;
    const end = Math.min(clipEnd, effectiveStart + Math.max(0, available));
    if (end > effectiveStart) appendRange(effectiveStart, end, source);
    if (end < clipEnd) appendRange(end, clipEnd, null);
    cursor = Math.max(cursor, clipEnd);
  }
  // Leave timeline after the final edited clip unexpanded; the final mux
  // timeline is authoritative and gaps are only inserted between visible clips.
  return ranges.length > 0 ? ranges : [{ start: 0, end: sourceDuration, source: 0 }];
}

function encode(args, jobId) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG_PATH, ['-nostdin', '-hide_banner', '-loglevel', 'error',
      '-threads', '2', '-filter_threads', '1', '-filter_complex_threads', '1', '-y', ...args], { windowsHide: true });
    if (child.pid) {
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* OS may restrict priority changes. */ }
    }
    registerProcess(child, { type: 'proxy-preview', jobId });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-1800); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr || 'FFmpeg exited ' + code)));
  });
}

async function renderProxy(input, dir, jobId, onProgress = null, isCancelled = () => false) {
  const throwIfCancelled = () => {
    if (isCancelled()) {
      const error = new Error('Proxy render superseded');
      error.code = 'PROXY_SUPERSEDED';
      throw error;
    }
  };
  const { source, stem, clips, voices, settings } = input;
  const isCustomBgm = Boolean(settings?.enableCustomBgm && stem);
  const youtubeSafeAudio = Boolean(settings?.youtubeSafeAudio && !isCustomBgm);
  let effectiveStem = youtubeSafeAudio ? null : stem;
  const rawInferredSmart = Boolean(
    effectiveStem && !isCustomBgm && path.basename(String(effectiveStem)).toLowerCase() === SELECTIVE_CLEAN_BGM_FILENAME
  );
  const wantsSmartUpgrade = Boolean(
    effectiveStem &&
    !isCustomBgm &&
    !youtubeSafeAudio &&
    !settings?.fightSfxOnly &&
    String(settings?.separationPreset || '').toLowerCase() !== 'fight_sfx' &&
    (String(settings?.cleanBgmMode || '').trim().toLowerCase() === 'smart' || rawInferredSmart)
  );
  if (wantsSmartUpgrade) {
    const segsForUpgrade = Array.isArray(input.segments) && input.segments.length > 0
      ? input.segments
      : [
          ...(Array.isArray(voices) ? voices : []),
          ...(Array.isArray(input.silentSegments) ? input.silentSegments : []),
        ];
    try {
      const upgraded = await ensureSelectiveCleanBgmUpToDate({
        originalAudioPath: source,
        bgmAudioPath: effectiveStem,
        segments: segsForUpgrade,
        cleanBgmMode: 'smart',
      });
      if (upgraded?.path && fs.existsSync(upgraded.path)) {
        effectiveStem = upgraded.path;
      }
    } catch {
      // Non-fatal: continue with existing stem
    }
  }
  let stemDur = 0;
  if (isCustomBgm && effectiveStem) {
    try {
      const stemInfo = await getMediaInfo(effectiveStem);
      stemDur = Number(stemInfo?.format?.duration) || 0;
    } catch (_) {}
  }
  const info = await getMediaInfo(source);
  const ranges = planRanges(clips, Number(info.format.duration));
  const portrait = settings.aspectRatio === '9:16';
  const w = portrait || settings.aspectRatio === '1:1' ? 480 : 854, h = portrait ? 854 : 480;
  const fit = portrait && settings.verticalStyle === 'crop'
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;
  const parts = [];
  const totalRanges = ranges.length;
  for (let i = 0; i < totalRanges; i++) {
    const range = ranges[i];
    // Round absolute boundaries so rounding never accumulates across micro-clips.
    const seconds = (Math.round(range.end * 30) - Math.round(range.start * 30)) / 30;
    if (seconds <= 0) continue;
    const length = seconds.toFixed(6);
    const args = [];
    let audio = '0:a:0';
    let partAudioFilter = null;
    const silence = ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo'];
    if (range.isAd && range.adPath) {
      const adInfo = await getMediaInfo(range.adPath).catch(() => ({ streams: [] }));
      const adHasAudio = Boolean((adInfo.streams || []).some(s => s.codec_type === 'audio'));
      const adVol = range.isMuted ? 0 : Math.max(0, Math.min(2, Number(range.adVolume ?? 1)));
      args.push('-ss', range.source.toFixed(6), '-i', range.adPath);
      if (!adHasAudio || adVol <= 0.001) {
        args.push(...silence);
        audio = '1:a:0';
      } else {
        audio = '0:a:0';
      }
    } else if (range.source === null) {
      args.push('-f', 'lavfi', '-i', `color=black:s=${w}x${h}:r=30`, ...silence);
      audio = '1:a:0';
    } else {
      const seek = ['-ss', range.source.toFixed(6)];
      args.push(...seek, '-i', source);
      if (effectiveStem) {
        if (isCustomBgm) {
          const stemSeek = stemDur > 0 ? (range.source % stemDur) : 0;
          args.push('-stream_loop', '-1', '-ss', stemSeek.toFixed(6), '-i', effectiveStem);
          audio = '1:a:0';
        } else {
          args.push(...seek, '-i', effectiveStem);
          audio = '1:a:0';
        }
      }
      else if (!info.streams.some(s => s.codec_type === 'audio')) { args.push(...silence); audio = '1:a:0'; }
    }
    const name = 'part-' + parts.length + '.mkv';
    throwIfCancelled();
    await encode([...args, ...(partAudioFilter ? ['-filter_complex', partAudioFilter] : []),
      '-map', '0:v:0', '-map', audio, '-t', length,
      '-vf', fit + ',setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=1',
      ...(partAudioFilter ? [] : ['-af', 'apad']),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-g', '30', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', path.join(dir, name)], jobId);
    parts.push("file '" + name + "'\nduration " + length);
    if (typeof onProgress === 'function') {
      const percent = Math.min(85, Math.round(((i + 1) / totalRanges) * 85));
      onProgress({ phase: 'encoding', percent, part: i + 1, totalParts: totalRanges });
    }
  }
  await fs.promises.writeFile(path.join(dir, 'parts.txt'), parts.join('\n'));
  const args = ['-f', 'concat', '-i', path.join(dir, 'parts.txt')];
  const inferredProxyCleanBgmMode = (
    effectiveStem && !isCustomBgm && path.basename(String(effectiveStem)).toLowerCase() === SELECTIVE_CLEAN_BGM_FILENAME
  )
    ? 'smart'
    : 'full';
  const effectiveCleanBgmMode = (settings?.fightSfxOnly || String(settings?.separationPreset || '').toLowerCase() === 'fight_sfx')
    ? 'full'
    : (String(settings?.cleanBgmMode || inferredProxyCleanBgmMode).trim().toLowerCase() === 'smart' ? 'smart' : 'full');
  const mixPolicy = resolveAudioMixPolicy({
    bgVolume: settings.duckingVolume,
    khmerVolume: settings.khmerVolume ?? 1.3,
    youtubeSafeAudio,
    fightSfxOnly: Boolean(settings.fightSfxOnly),
    separationPreset: settings.separationPreset || 'turbo',
    cleanBgmMode: effectiveCleanBgmMode,
    isSeparatedStem: Boolean(effectiveStem && !isCustomBgm),
    isCustomBgm,
    videoClips: clips,
  });
  const level = mixPolicy.safeBgVol;
  const duck = mixPolicy.effectiveBgDuck;
  const normal = mixPolicy.effectiveBgNormal;
  if (mixPolicy.effectiveFightSfxOnly && effectiveStem && !isCustomBgm && !youtubeSafeAudio && level > 0.005) {
    await ensureCachedStemSfxRescued(effectiveStem, { sfxOnly: true });
  }
  const fightFilter = (mixPolicy.effectiveFightSfxOnly && level > 0.005)
    ? `${buildFightSfxAudioFilter()},`
    : '';
  const protectedSource = Array.isArray(input.segments) && input.segments.length > 0
    ? input.segments
    : [
        ...(Array.isArray(voices) ? voices : []),
        ...(Array.isArray(input.silentSegments) ? input.silentSegments : []),
      ];
  const { protectedIntervals } = extractProtectedNonSpeechIntervals(protectedSource);
  const sfxPreserveIntervals = (mixPolicy.isSelectiveSmart && effectiveStem && !isCustomBgm)
    ? readSelectiveSfxPreserveIntervals(effectiveStem)
    : [];
  const effectiveProtectedIntervals = sfxPreserveIntervals.length > 0
    ? [...protectedIntervals, ...sfxPreserveIntervals]
    : protectedIntervals;
  const duckSegments = (Array.isArray(voices) ? voices : [])
    .filter(v => v && !isPureNonSpeechSegment(v) && !isPureNonSpeechForBgm(v))
    .map(v => {
      const startSeconds = resolveSegmentStartSec(v);
      const explicitAudioEnd = Number(v.audioEndSec);
      const hasValidAudioEnd = Number.isFinite(explicitAudioEnd) && explicitAudioEnd > startSeconds;
      const fallbackDur = v.finalAudioDuration ?? v.audioDurationSec ?? v.audioDuration ?? v.duration ??
        (hasValidAudioEnd ? Number((explicitAudioEnd - startSeconds).toFixed(3)) : undefined);
      return {
        ...v,
        startSeconds,
        ...(hasValidAudioEnd ? { audioEndSec: explicitAudioEnd } : {}),
        ...(v.finalAudioDuration !== undefined ? { finalAudioDuration: v.finalAudioDuration } : {}),
        ...(fallbackDur !== undefined ? { audioDuration: fallbackDur } : {}),
      };
    });
  const bg = (youtubeSafeAudio || level <= 0.005)
    ? 'volume=0.0'
    : `${fightFilter}${buildDynamicDuckingFilter(mixPolicy.isSelectiveSmart ? protectedSource : duckSegments, duck, normal, mixPolicy.effectiveMutedClips, {
      cleanBgmMode: mixPolicy.cleanBgmMode,
      protectedIntervals: effectiveProtectedIntervals,
    })}`;
  let graph = '[0:a]' + bg + '[out]';
  if (voices.length) {
    if (typeof onProgress === 'function') {
      onProgress({ phase: 'narration', percent: 86 });
    }
    const narration = path.join(dir, 'voices.mp3');
    await createSynchronizedNarrationAudio(voices, narration);
    args.push('-i', narration);
    graph = '[0:a]' + bg + '[bg];[1:a]volume=' + mixPolicy.safeKhmerVol +
      '[voice];[bg][voice]amix=inputs=2:duration=first:normalize=0:dropout_transition=2147483647,alimiter=limit=0.95[out]';
  }
  if (typeof onProgress === 'function') {
    onProgress({ phase: 'muxing', percent: 90 });
  }
  const output = path.join(dir, 'preview.mp4');
  throwIfCancelled();
  await encode([...args, '-filter_complex', graph, '-map', '0:v:0', '-map', '[out]', '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', output], jobId);
  if (typeof onProgress === 'function') {
    onProgress({ phase: 'complete', percent: 100 });
  }
  const metadata = await getMediaInfo(output);
  return { duration: Number(metadata.format.duration), bytes: fs.statSync(output).size };
}

module.exports = { renderProxy, planRanges };
