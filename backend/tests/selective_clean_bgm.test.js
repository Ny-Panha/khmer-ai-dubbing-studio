const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");

const {
  normalizeCleanBgmMode,
  extractSelectiveDialogueIntervals,
  mergeAndPadSelectiveIntervals,
  compileSelectiveFrameRanges,
  mixSelectiveInt16Buffers,
  buildWavHeaderBuffer,
  inspectCachedFullStem,
  resolveFullNoVocalsStemPath,
  synthesizeSelectiveCleanBgm,
} = require("../services/selectiveCleanBgmService");
const { resolveAudioMixPolicy } = require("../services/ffmpeg/ffmpegAudioMixAndDucking");

const ROOT_DIR = path.resolve(__dirname, "../..");

function createSyntheticToneWav(filePath, { durationSec = 3.0, sampleRate = 44100, channels = 2, amplitude = 16000, freqHz = 440 } = {}) {
  const totalFrames = Math.round(durationSec * sampleRate);
  const dataBytes = totalFrames * channels * 2;
  const header = buildWavHeaderBuffer({ dataByteLength: dataBytes, sampleRate, channels });
  const pcm = Buffer.alloc(dataBytes);
  for (let f = 0; f < totalFrames; f += 1) {
    const val = amplitude === 0
      ? 0
      : Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * f) / sampleRate));
    for (let ch = 0; ch < channels; ch += 1) {
      pcm.writeInt16LE(val, (f * channels + ch) * 2);
    }
  }
  fs.writeFileSync(filePath, Buffer.concat([header, pcm]));
}

function measureWavWindowRms(wavPath, startSec, endSec, { sampleRate = 44100, channels = 2 } = {}) {
  const buf = fs.readFileSync(wavPath);
  const dataOffset = 44;
  const startFrame = Math.max(0, Math.round(startSec * sampleRate));
  const endFrame = Math.min(Math.floor((buf.length - dataOffset) / (channels * 2)), Math.round(endSec * sampleRate));
  let sumSq = 0;
  let count = 0;
  for (let f = startFrame; f < endFrame; f += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const sample = buf.readInt16LE(dataOffset + (f * channels + ch) * 2);
      sumSq += sample * sample;
      count += 1;
    }
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

function decodePcm(filePath, { sampleRate = 44100, channels = 2 } = {}) {
  const result = spawnSync(ffmpegInstaller.path, [
    "-v", "error",
    "-i", filePath,
    "-f", "s16le",
    "-acodec", "pcm_s16le",
    "-ar", String(sampleRate),
    "-ac", String(channels),
    "pipe:1",
  ], { encoding: null });
  assert.equal(result.status, 0, String(result.stderr || ""));
  return result.stdout;
}

test("1. extractSelectiveDialogueIntervals keeps CSV spoken bounds and preserves laughter/skipTts/muted SFX", () => {
  const segments = [
    // Normal Chinese+Khmer CSV clip where Chinese is longer (1.23..8.65) than Khmer TTS (1.23..4.10)
    {
      id: 1,
      sourceStartSec: 1.23,
      sourceEndSec: 8.65,
      audioStartSec: 1.23,
      audioEndSec: 4.104,
      textZh: "这腿也太像漫画女主角了",
      textKh: "ជើងនេះដូចតួឯកស្រីក្នុងរឿងគំនូរជីវចលម៉្លេះ",
    },
    // Khmer-only CSV segment (no Chinese text column)
    {
      id: 2,
      startSec: 12.0,
      endSec: 14.5,
      textKh: "តោះទៅផ្ទះវិញទៅ",
    },
    // Universal laughter -> MUST be excluded so original actor laugh stays 100% intact
    {
      id: 3,
      startSec: 16.0,
      endSec: 17.5,
      textZh: "哈哈哈哈",
      textKh: "ហាហាហា",
    },
    // Explicit skipTts / skipped_non_speech -> MUST be excluded
    {
      id: 4,
      startSec: 20.0,
      endSec: 21.0,
      textZh: "嗯",
      skipTts: true,
      ttsStatus: "skipped_non_speech",
    },
    // Muted segment -> MUST be excluded
    {
      id: 5,
      startSec: 25.0,
      endSec: 27.0,
      textZh: "你好",
      textKh: "សួស្តី",
      muted: true,
    },
  ];

  const intervals = extractSelectiveDialogueIntervals(segments);
  assert.equal(intervals.length, 2);
  assert.deepEqual(intervals[0], { start: 1.23, end: 8.65 });
  assert.deepEqual(intervals[1], { start: 12.0, end: 14.5 });

  assert.equal(normalizeCleanBgmMode("smart"), "smart");
  assert.equal(normalizeCleanBgmMode("selective"), "smart");
  assert.equal(normalizeCleanBgmMode("full"), "full");
  assert.equal(normalizeCleanBgmMode(undefined), "smart");
});

test("Smart Clean BGM keeps the original mix when every cue is keepOriginal", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "selective-original-only-"));
  const originalPath = path.join(tempDir, "original.wav");
  const noVocalsPath = path.join(tempDir, "no_vocals.wav");
  const outputPath = path.join(tempDir, "selective_clean_bgm.wav");
  try {
    createSyntheticToneWav(originalPath, { durationSec: 1, amplitude: 12000 });
    createSyntheticToneWav(noVocalsPath, { durationSec: 1, amplitude: 0 });
    const result = await synthesizeSelectiveCleanBgm({
      originalAudioPath: originalPath,
      noVocalsPath,
      outputPath,
      speechIntervals: extractSelectiveDialogueIntervals([
        { startSec: 0.1, endSec: 0.9, originalChineseText: "Ooo", skipTts: true, keepOriginal: true },
      ]),
    });

    assert.deepEqual(decodePcm(result.outputPath), decodePcm(originalPath));
    assert.equal(result.mode, "smart");
    assert.equal(result.selectiveApplied, true);
    assert.equal(result.fallbackToFull, false);
    assert.equal(result.intervalCount, 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("2. mixSelectiveInt16Buffers keeps 100% original outside intervals, 100% no_vocals inside, and smooth 40ms raised-cosine crossfades", () => {
  const sampleRate = 10000; // 10kHz for crisp exact-frame math
  const channels = 2;
  const totalFrames = 30000; // 3.0s
  const bytesPerFrame = channels * 2;
  const origBuf = Buffer.alloc(totalFrames * bytesPerFrame);
  const nvBuf = Buffer.alloc(totalFrames * bytesPerFrame);
  const outBuf = Buffer.alloc(totalFrames * bytesPerFrame);

  for (let f = 0; f < totalFrames; f += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      origBuf.writeInt16LE(20000, (f * channels + ch) * 2);
      nvBuf.writeInt16LE(2000, (f * channels + ch) * 2);
    }
  }

  // Spoken dialogue interval [1.0s, 1.8s], 0ms padding, 40ms crossfade -> fade-in [0.98s..1.02s], fade-out [1.78s..1.82s]
  const merged = mergeAndPadSelectiveIntervals([{ start: 1.0, end: 1.8 }], {
    padBeforeMs: 0,
    padAfterMs: 0,
    mergeGapMs: 120,
  });
  const compiled = compileSelectiveFrameRanges(merged, { sampleRate, crossfadeMs: 40 });
  mixSelectiveInt16Buffers(origBuf, nvBuf, outBuf, {
    frameOffset: 0,
    frameCount: totalFrames,
    channels,
    compiledRanges: compiled,
    rangeCursor: 0,
  });

  const sampleAt = (sec) => outBuf.readInt16LE(Math.round(sec * sampleRate) * bytesPerFrame);

  // Outside interval (e.g. SFX at 0.50s & singing at 2.50s) -> 100% bit-exact Original (20000)
  assert.equal(sampleAt(0.5), 20000);
  assert.equal(sampleAt(2.5), 20000);

  // Midpoint of 40ms fade-in (1.00s) -> ~50% blend (11000)
  assert.ok(Math.abs(sampleAt(1.0) - 11000) <= 50, `Expected ~11000 at fade-in midpoint, got ${sampleAt(1.0)}`);

  // Inside spoken Chinese dialogue (1.40s) -> 100% Demucs no_vocals (2000)
  assert.equal(sampleAt(1.4), 2000);

  // Midpoint of 40ms fade-out (1.80s) -> ~50% blend (11000)
  assert.ok(Math.abs(sampleAt(1.8) - 11000) <= 50, `Expected ~11000 at fade-out midpoint, got ${sampleAt(1.8)}`);
});

test("3. synthesizeSelectiveCleanBgm creates selective_clean_bgm.wav cleanly via FFmpeg pipes, caches by interval hash, and falls back when empty", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kads_selective_bgm_"));
  try {
    const origWav = path.join(tmpDir, "original.wav");
    const nvWav = path.join(tmpDir, "no_vocals.wav");
    const outWav = path.join(tmpDir, "selective_clean_bgm.wav");

    createSyntheticToneWav(origWav, { durationSec: 3.0, amplitude: 20000, freqHz: 440 });
    createSyntheticToneWav(nvWav, { durationSec: 3.0, amplitude: 0, freqHz: 440 });

    // Synthesize Smart selective BGM cutting ONLY [1.0s, 1.8s]
    const res1 = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origWav,
      noVocalsPath: nvWav,
      outputPath: outWav,
      speechIntervals: [{ start: 1.0, end: 1.8 }],
      crossfadeMs: 40,
      padBeforeMs: 40,
      padAfterMs: 60,
    });

    assert.equal(res1.mode, "smart");
    assert.equal(res1.selectiveApplied, true);
    assert.equal(res1.isCached, false);
    assert.equal(res1.intervalCount, 1);
    assert.equal(fs.existsSync(outWav), true);

    const origRms = measureWavWindowRms(origWav, 0.2, 0.7);
    const outBeforeRms = measureWavWindowRms(outWav, 0.2, 0.7); // Outside (SFX/music) -> 100% Original
    const outInsideRms = measureWavWindowRms(outWav, 1.15, 1.65); // Inside Chinese dialogue -> Demucs no_vocals (0)
    const outAfterRms = measureWavWindowRms(outWav, 2.2, 2.8); // Outside (singing) -> 100% Original

    assert.ok(outBeforeRms / origRms > 0.98, `Pre-speech SFX/music must stay 100% original (ratio=${(outBeforeRms / origRms).toFixed(3)})`);
    assert.ok(outInsideRms / origRms < 0.02, `Spoken Chinese window must use Demucs no_vocals (ratio=${(outInsideRms / origRms).toFixed(3)})`);
    assert.ok(outAfterRms / origRms > 0.98, `Post-speech singing must stay 100% original (ratio=${(outAfterRms / origRms).toFixed(3)})`);

    // Second call with identical CSV intervals -> instant cache hit
    const resCached = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origWav,
      noVocalsPath: nvWav,
      outputPath: outWav,
      speechIntervals: [{ start: 1.0, end: 1.8 }],
    });
    assert.equal(resCached.isCached, true);

    // Changing CSV intervals -> busts hash and regenerates
    const resUpdated = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origWav,
      noVocalsPath: nvWav,
      outputPath: outWav,
      speechIntervals: [{ start: 0.4, end: 0.9 }],
    });
    assert.equal(resUpdated.isCached, false);
    assert.ok(measureWavWindowRms(outWav, 1.2, 1.6) / origRms > 0.98, "Previously cut region must now be 100% original");
    assert.ok(measureWavWindowRms(outWav, 0.5, 0.8) / origRms < 0.02, "New spoken region must now use Demucs no_vocals");

    // Empty Smart intervals -> retain original mix instead of replacing it with full Demucs
    const resFallback = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origWav,
      noVocalsPath: nvWav,
      outputPath: outWav,
      speechIntervals: [],
    });
    assert.equal(resFallback.fallbackToFull, false);
    assert.equal(resFallback.outputPath, outWav);
    assert.deepEqual(decodePcm(outWav), decodePcm(origWav));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. Frontend Step 4 UI toggle, readiness helpers, and Preview/Export parity wiring stay aligned", async () => {
  const helpersUrl = pathToFileURL(path.join(ROOT_DIR, "frontend/src/components/dashboard/geminiRouteHelpers.js")).href;
  const { checkEpisodeHasDemucsReady, resolveEpisodeBgmForPreset } = await import(helpersUrl);

  const legacyFullEp = {
    id: "ep_1",
    separationPreset: "turbo",
    bgmAudioUrl: "/uploads/projects/s1/cache/demucs/abc/no_vocals.wav",
    isDemucsDone: true,
    hasDemucs: true,
  };
  const smartEp = {
    id: "ep_2",
    separationPreset: "turbo",
    cleanBgmMode: "smart",
    bgmAudioUrl: "/uploads/projects/s1/cache/demucs/def/selective_clean_bgm.wav?t=123",
    separationArtifacts: {
      turbo: {
        bgmAudioUrl: "/uploads/projects/s1/cache/demucs/def/selective_clean_bgm.wav?t=123",
        cleanBgmPath: "E:/uploads/projects/s1/cache/demucs/def/selective_clean_bgm.wav",
        cleanBgmMode: "smart",
      },
    },
    isDemucsDone: true,
    hasDemucs: true,
  };

  // Backwards-compatible default (no mode specified)
  assert.equal(checkEpisodeHasDemucsReady(legacyFullEp, null, null, "turbo"), true);
  assert.equal(checkEpisodeHasDemucsReady(smartEp, null, null, "turbo"), true);

  // Mode-aware readiness lets Step 4 upgrade legacy Full -> Smart in 1 click
  assert.equal(checkEpisodeHasDemucsReady(legacyFullEp, null, null, "turbo", "smart"), false);
  assert.equal(checkEpisodeHasDemucsReady(legacyFullEp, null, null, "turbo", "full"), true);
  assert.equal(checkEpisodeHasDemucsReady(smartEp, null, null, "turbo", "smart"), true);
  assert.equal(checkEpisodeHasDemucsReady(smartEp, null, null, "turbo", "full"), false);
  assert.equal(resolveEpisodeBgmForPreset(smartEp, "turbo").cleanBgmMode, "smart");

  const focusBarSrc = fs.readFileSync(
    path.join(ROOT_DIR, "frontend/src/components/dashboard/BatchStageFocusBar.jsx"),
    "utf8"
  );
  const cardsBarSrc = fs.readFileSync(
    path.join(ROOT_DIR, "frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx"),
    "utf8"
  );
  const routesSrc = fs.readFileSync(
    path.join(ROOT_DIR, "backend/routes/audio/audioSeparationRoutes.js"),
    "utf8"
  );

  assert.ok(focusBarSrc.includes("🎯 កាត់តែសំឡេងនិយាយចិន (Smart)"));
  assert.ok(focusBarSrc.includes("🔇 កាត់ទាំងអស់ (Full)"));
  assert.ok(cardsBarSrc.includes("🎯 កាត់តែសំឡេងនិយាយចិន (Smart)"));
  assert.ok(cardsBarSrc.includes("🔇 កាត់ទាំងអស់ (Full)"));
  assert.ok(routesSrc.includes("synthesizeSelectiveCleanBgm"));
  assert.ok(routesSrc.includes("SELECTIVE_CLEAN_BGM_FILENAME"));
});

test("5. Bug 1: Smart selective mode plays 100% original outside speech in Preview & Export while Full mode keeps 1.4x ducking", async () => {
  const audioSyncUrl = pathToFileURL(path.join(ROOT_DIR, "frontend/src/utils/audioSyncUtils.js")).href;
  const { computeLiveVideoAudioPlan } = await import(audioSyncUrl);

  // Preview Smart mode at 15% default: speaking ducks to 0.15, song/SFX gap plays at 1.0 (100% original!)
  const previewSmartSpeak15 = computeLiveVideoAudioPlan({
    time: 5.0, duckVal: 0.15, isSpeaking: true, hasSpeakingIntervals: true,
    isDemucsActive: true, cleanBgmMode: "smart",
  });
  const previewSmartGap15 = computeLiveVideoAudioPlan({
    time: 18.0, duckVal: 0.15, isSpeaking: false, hasSpeakingIntervals: true,
    isDemucsActive: true, cleanBgmMode: "smart",
  });
  assert.equal(previewSmartSpeak15.bgGain, 0.15);
  assert.equal(previewSmartGap15.bgGain, 1.0);
  assert.equal(previewSmartGap15.isSelectiveSmart, true);

  // Preview Smart mode at BGM 100%: song/SFX gap plays at 1.0 (NOT overdriven 1.4)
  const previewSmartGap100 = computeLiveVideoAudioPlan({
    time: 18.0, duckVal: 1.0, isSpeaking: false, hasSpeakingIntervals: true,
    isDemucsActive: true, cleanBgmMode: "smart",
  });
  assert.equal(previewSmartGap100.bgGain, 1.0);

  // Preview Smart mode at 0% muted: stays muted
  const previewSmartMuted = computeLiveVideoAudioPlan({
    time: 18.0, duckVal: 0, isSpeaking: false, hasSpeakingIntervals: true,
    isDemucsActive: true, cleanBgmMode: "smart",
  });
  assert.equal(previewSmartMuted.bgMuted, true);
  assert.equal(previewSmartMuted.bgGain, 0);

  // Preview Full mode keeps existing duckVal / duckVal*1.4 behavior
  const previewFullGap15 = computeLiveVideoAudioPlan({
    time: 18.0, duckVal: 0.15, isSpeaking: false, hasSpeakingIntervals: true,
    isDemucsActive: true, cleanBgmMode: "full",
  });
  assert.equal(Number(previewFullGap15.bgGain.toFixed(3)), 0.21);

  // Backend resolveAudioMixPolicy parity with Live Preview
  const exportSmart15 = resolveAudioMixPolicy({
    bgVolume: 0.15, separationPreset: "turbo", cleanBgmMode: "smart", isSeparatedStem: true,
  });
  assert.equal(exportSmart15.isSelectiveSmart, true);
  assert.equal(exportSmart15.effectiveBgDuck, 0.15);
  assert.equal(exportSmart15.effectiveBgNormal, 1.0);

  const exportSmart100 = resolveAudioMixPolicy({
    bgVolume: 1.0, separationPreset: "turbo", cleanBgmMode: "smart", isSeparatedStem: true,
  });
  assert.equal(exportSmart100.effectiveBgDuck, 1.0);
  assert.equal(exportSmart100.effectiveBgNormal, 1.0);

  const exportFull15 = resolveAudioMixPolicy({
    bgVolume: 0.15, separationPreset: "turbo", cleanBgmMode: "full", isSeparatedStem: true,
  });
  assert.equal(exportFull15.isSelectiveSmart, false);
  assert.equal(exportFull15.effectiveBgDuck, 0.15);
  assert.equal(exportFull15.effectiveBgNormal, 0.21);

  // Download/export mode can request the slider value exactly in speech and gaps.
  const exportExactFull15 = resolveAudioMixPolicy({
    bgVolume: 0.15,
    cleanBgmMode: "full",
    isSeparatedStem: true,
    exactBgVolume: true,
  });
  assert.equal(exportExactFull15.effectiveBgDuck, 0.15);
  assert.equal(exportExactFull15.effectiveBgNormal, 0.15);

  // Smart mode does not double-mix vocals or flip <video> on non-speech windows
  const smartNonSpeech = computeLiveVideoAudioPlan({
    time: 25.5, duckVal: 0.4, isSpeaking: false, hasSpeakingIntervals: true,
    isDemucsActive: true, isNonSpeechAudioWindow: true, cleanBgmMode: "smart",
  });
  assert.equal(smartNonSpeech.keepOriginalNonSpeech, false);
  assert.equal(smartNonSpeech.videoMuted, true);
  assert.equal(smartNonSpeech.bgMuted, false);
  assert.equal(smartNonSpeech.bgGain, 1.0);
});

test("6. Bug 2 & 3: Smart completion rejects progress-only full no_vocals.wav and usePlayerAudioSync replaces stale URL from status", async () => {
  const runnersSrc = fs.readFileSync(
    path.join(ROOT_DIR, "frontend/src/features/dubbing-runner/singleEpisodeRunners.js"),
    "utf8"
  );
  const playerSyncSrc = fs.readFileSync(
    path.join(ROOT_DIR, "frontend/src/components/player/usePlayerAudioSync.js"),
    "utf8"
  );

  // Bug 2 static contract
  assert.ok(runnersSrc.includes("export function isSelectiveCompletionVerified"));
  assert.ok(runnersSrc.includes("selective_clean_bgm.wav"));
  assert.ok(runnersSrc.includes("cleanBgmMode: diskStatus.cleanBgmMode ?? null"));
  assert.ok(runnersSrc.includes("selectiveApplied: Boolean(diskStatus.selectiveApplied)"));

  // Bug 3 static contract
  assert.ok(playerSyncSrc.includes("cleanBgmMode = null"));
  assert.ok(playerSyncSrc.includes("scopedLocalCleanBgObj?.url || scopedBgmAudioUrl"));
  assert.ok(playerSyncSrc.includes("appendCacheBusterToUrl(data.noVocalsUrl)"));
  assert.ok(playerSyncSrc.includes("...(cleanBgmMode ? { cleanBgmMode } : {})"));
  assert.ok(playerSyncSrc.includes("cleanBgmMode: activeCleanBgmMode"));
});

test("7. Bug 4: Legacy cache without no_vocals_full.wav is flagged honestly and never labeled as no_vocals_full", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kads_legacy_stem_"));
  try {
    const legacyNv = path.join(tmpDir, "no_vocals.wav");
    createSyntheticToneWav(legacyNv, { durationSec: 0.5, amplitude: 8000 });
    fs.writeFileSync(
      path.join(tmpDir, "provenance.json"),
      JSON.stringify({ audioProcessingVersion: "v5_subtitle_hybrid_vocal_guard", cacheModelKey: "htdemucs_subtitle_hybrid_v3" })
    );

    const legacyInfo = inspectCachedFullStem(tmpDir, legacyNv);
    assert.equal(legacyInfo.hasPureFullStem, false);
    assert.equal(legacyInfo.isLegacyStem, true);
    assert.equal(legacyInfo.isLegacySubtitleHybrid, true);
    assert.equal(legacyInfo.stemKind, "legacy_no_vocals");
    assert.equal(legacyInfo.pureFullStemPath, null);
    assert.ok(legacyInfo.warning && legacyInfo.warning.includes("no_vocals_full.wav"));
    assert.equal(resolveFullNoVocalsStemPath(tmpDir), null, "Must NEVER return legacy no_vocals.wav as no_vocals_full");

    // Once genuine no_vocals_full.wav is created by Demucs, it is recognized cleanly
    const pureFull = path.join(tmpDir, "no_vocals_full.wav");
    createSyntheticToneWav(pureFull, { durationSec: 0.5, amplitude: 6000 });
    const pureInfo = inspectCachedFullStem(tmpDir, legacyNv);
    assert.equal(pureInfo.hasPureFullStem, true);
    assert.equal(pureInfo.isLegacyStem, false);
    assert.equal(pureInfo.stemKind, "no_vocals_full");
    assert.equal(pureInfo.pureFullStemPath, pureFull);
    assert.equal(resolveFullNoVocalsStemPath(tmpDir), pureFull);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
