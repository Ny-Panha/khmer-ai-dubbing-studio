const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const {
  SELECTIVE_CLEAN_BGM_VERSION,
  normalizeCleanBgmMode,
  isPureNonSpeechForBgm,
  extractProtectedNonSpeechIntervals,
  extractSelectiveDialogueIntervals,
  mergeAndPadSelectiveIntervals,
  compileSelectiveFrameRanges,
  mixSelectiveInt16Buffers,
  buildWavHeaderBuffer,
  inspectCachedFullStem,
  resolveFullNoVocalsStemPath,
  isSelectiveCacheUpToDate,
  synthesizeSelectiveCleanBgm,
  detectSpeechIntervalSfxFromFrames,
  readSelectiveMeta,
  readSelectiveSfxPreserveIntervals,
  ensureSelectiveCleanBgmUpToDate,
} = require("../services/selectiveCleanBgmService");
const {
  resolveAudioMixPolicy,
  resolveSpeechIntervals,
  buildDynamicDuckingFilter,
} = require("../services/ffmpeg/ffmpegAudioMixAndDucking");
const {
  getEpisodeSubtitleSpeechIntervals,
  getEpisodeSelectiveIntervalData,
} = require("../routes/audio/audioSeparationHelpers");
const { uploadsDir } = require("../utils/pathUtils");
const translationQuality = require("../utils/translationQuality");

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

  // Spoken dialogue interval [1.0s, 1.8s], 0ms padding, 40ms crossfade -> fade-in [1.00s..1.04s], fade-out [1.76s..1.80s]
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

  // Midpoint of 40ms fade-in (1.02s) -> ~50% blend (11000)
  assert.ok(Math.abs(sampleAt(1.02) - 11000) <= 50, `Expected ~11000 at fade-in midpoint, got ${sampleAt(1.02)}`);

  // Inside spoken Chinese dialogue (1.40s) -> 100% Demucs no_vocals (2000)
  assert.equal(sampleAt(1.4), 2000);

  // Midpoint of 40ms fade-out (1.78s) -> ~50% blend (11000)
  assert.ok(Math.abs(sampleAt(1.78) - 11000) <= 50, `Expected ~11000 at fade-out midpoint, got ${sampleAt(1.78)}`);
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

    // Empty intervals -> safe fallback to Full Demucs no_vocals.wav
    const resFallback = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origWav,
      noVocalsPath: nvWav,
      outputPath: outWav,
      speechIntervals: [],
    });
    assert.equal(resFallback.fallbackToFull, true);
    assert.equal(resFallback.outputPath, nvWav);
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

test("8. isPureNonSpeechForBgm honors explicit keepOriginal/skipTts even on userAdded segments while keeping Yeah/Yes/No/Okay spoken", () => {
  assert.equal(isPureNonSpeechForBgm({ textZh: "Yeah", textKh: "បាទ" }), false);
  assert.equal(isPureNonSpeechForBgm({ textZh: "Yes", textKh: "បាទ" }), false);
  assert.equal(isPureNonSpeechForBgm({ textZh: "No", textKh: "ទេ" }), false);
  assert.equal(isPureNonSpeechForBgm({ textZh: "Okay", textKh: "អូខេ" }), false);
  assert.equal(isPureNonSpeechForBgm({ textZh: "Yeah", textKh: "បាទ", keepOriginal: true }), true);
  assert.equal(isPureNonSpeechForBgm({ textZh: "你好", textKh: "សួស្តី", keepOriginal: true, userAdded: true }), true);
  assert.equal(isPureNonSpeechForBgm({ textZh: "你好", textKh: "សួស្តី", skipTTS: true, manualTextOverridden: true }), true);
  assert.equal(isPureNonSpeechForBgm({ textZh: "嗯", ttsStatus: "skipped_non_speech" }), true);
  assert.equal(isPureNonSpeechForBgm({ textZh: "哈哈哈哈", textKh: "សំឡេងសើច", userAdded: true }), true);
  assert.equal(isPureNonSpeechForBgm({ textZh: "你好世界", textKh: "សួស្តីពិភពលោក" }), false);
});

test("9. Zero-gap adjacent laughs and narrow laugh-between-speech stay 100% bit-exact original (0 sample loss)", async () => {
  // ep_4 #14: speech [40.0..43.6], laugh [43.6..45.0], speech [45.0..48.0]
  // plus narrow laugh [60.0..60.08] (80ms < mergeGapMs=120ms) between speech [58.0..60.0] and [60.08..62.0]
  const protectedIntervals = [
    { start: 43.6, end: 45.0 },
    { start: 60.0, end: 60.08 },
    { start: 71.4, end: 72.4 },
  ];
  const merged = mergeAndPadSelectiveIntervals(
    [
      { start: 40.0, end: 43.6 },
      { start: 45.0, end: 48.0 },
      { start: 58.0, end: 60.0 },
      { start: 60.08, end: 62.0 },
      { start: 69.0, end: 71.4 },
      { start: 72.4, end: 75.0 },
    ],
    {
      padBeforeMs: 40,
      padAfterMs: 60,
      mergeGapMs: 120,
      crossfadeMs: 40,
      protectedIntervals,
    }
  );
  // Must stay 6 separate speech intervals — never bridged across any laugh!
  assert.equal(merged.length, 6, `Expected 6 unbridged intervals, got ${JSON.stringify(merged)}`);
  assert.ok(merged[0].end <= 43.58 + 1e-6, `Speech 1 must stop halfFade before 43.6s, got ${merged[0].end}`);
  assert.ok(merged[1].start >= 45.02 - 1e-6, `Speech 2 must start halfFade after 45.0s, got ${merged[1].start}`);
  assert.ok(merged[2].end <= 59.98 + 1e-6, `Speech 3 must stop halfFade before 60.0s, got ${merged[2].end}`);
  assert.ok(merged[3].start >= 60.10 - 1e-6, `Speech 4 must start halfFade after 60.08s, got ${merged[3].start}`);
  assert.ok(merged[4].end <= 71.38 + 1e-6, `Speech 5 must stop halfFade before 71.4s, got ${merged[4].end}`);
  assert.ok(merged[5].start >= 72.42 - 1e-6, `Speech 6 must start halfFade after 72.4s, got ${merged[5].start}`);

  // Also verify 3-arg signature (rawIntervals, totalDurationSec, opts)
  const merged3Arg = mergeAndPadSelectiveIntervals(
    [{ start: 0.2, end: 1.0 }, { start: 1.8, end: 5.0 }],
    3.0,
    { padBeforeMs: 40, padAfterMs: 60, mergeGapMs: 120, crossfadeMs: 40, protectedIntervals: [{ start: 1.0, end: 1.8 }] }
  );
  assert.equal(merged3Arg.length, 2);
  assert.ok(merged3Arg[0].end <= 0.98 + 1e-6);
  assert.ok(merged3Arg[1].start >= 1.82 - 1e-6);
  assert.equal(merged3Arg[1].end, 3.0);

  // Sample-exact buffer verification at 44100 Hz with odd 41ms crossfade
  const sampleRate = 44100;
  const channels = 2;
  const totalFrames = sampleRate * 4;
  const bytesPerFrame = channels * 2;
  const origBuf = Buffer.alloc(totalFrames * bytesPerFrame);
  const nvBuf = Buffer.alloc(totalFrames * bytesPerFrame);
  const outBuf = Buffer.alloc(totalFrames * bytesPerFrame);
  for (let f = 0; f < totalFrames; f += 1) {
    const o = Math.round(18000 * Math.sin((2 * Math.PI * 523 * f) / sampleRate));
    for (let ch = 0; ch < channels; ch += 1) {
      origBuf.writeInt16LE(o, (f * channels + ch) * 2);
      nvBuf.writeInt16LE(0, (f * channels + ch) * 2);
    }
  }
  const prot = [{ start: 1.0, end: 1.8 }];
  const adjMerged = mergeAndPadSelectiveIntervals(
    [{ start: 0.2, end: 1.0 }, { start: 1.8, end: 2.8 }],
    { padBeforeMs: 40, padAfterMs: 60, mergeGapMs: 120, crossfadeMs: 41, protectedIntervals: prot }
  );
  const compiled = compileSelectiveFrameRanges(adjMerged, { sampleRate, crossfadeMs: 41, protectedIntervals: prot });
  mixSelectiveInt16Buffers(origBuf, nvBuf, outBuf, {
    frameOffset: 0, frameCount: totalFrames, channels, compiledRanges: compiled, rangeCursor: 0,
  });
  let diffSamples = 0;
  const pStartFrame = Math.floor(1.0 * sampleRate);
  const pEndFrame = Math.ceil(1.8 * sampleRate);
  for (let f = pStartFrame; f < pEndFrame; f += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const off = (f * channels + ch) * 2;
      if (outBuf.readInt16LE(off) !== origBuf.readInt16LE(off)) diffSamples += 1;
    }
  }
  assert.equal(diffSamples, 0, "Protected zero-gap laugh window must have 0 altered samples");

  // Full WAV synthesis verification
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kads_laugh_protect_"));
  try {
    const origWav = path.join(tmpDir, "original.wav");
    const nvWav = path.join(tmpDir, "no_vocals_full.wav");
    const outWav = path.join(tmpDir, "selective_clean_bgm.wav");
    createSyntheticToneWav(origWav, { durationSec: 3.0, amplitude: 16000, freqHz: 440 });
    createSyntheticToneWav(nvWav, { durationSec: 3.0, amplitude: 0, freqHz: 440 });

    const res = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origWav,
      noVocalsPath: nvWav,
      outputPath: outWav,
      speechIntervals: [{ start: 0.2, end: 1.0 }, { start: 1.8, end: 2.6 }],
      protectedIntervals: [{ start: 1.0, end: 1.8 }],
    });
    assert.equal(res.mode, "smart");
    assert.equal(res.selectiveApplied, true);
    assert.equal(res.protectedIntervalCount, 1);
    assert.equal(res.protectedDurationSec, 0.8);

    const origBytes = fs.readFileSync(origWav);
    const outBytes = fs.readFileSync(outWav);
    const byteStart = 44 + Math.floor(1.0 * 44100) * 4;
    const byteEnd = 44 + Math.ceil(1.8 * 44100) * 4;
    assert.equal(outBytes.subarray(byteStart, byteEnd).equals(origBytes.subarray(byteStart, byteEnd)), true, "Synthesized WAV laugh bytes must be bit-identical to original");
    assert.equal(isSelectiveCacheUpToDate(tmpDir, origWav, nvWav, [{ start: 0.2, end: 1.0 }, { start: 1.8, end: 2.6 }], { protectedIntervals: [{ start: 1.0, end: 1.8 }] }), true);
    assert.equal(isSelectiveCacheUpToDate(tmpDir, origWav, nvWav, [{ start: 0.2, end: 1.0 }, { start: 1.8, end: 2.6 }], { protectedIntervals: [] }), false);

    // All-laugh episode keeps 100% original audio (does NOT fall back to Full no_vocals.wav!)
    const allLaughOut = path.join(tmpDir, "all_laugh.wav");
    const allLaughRes = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origWav,
      noVocalsPath: nvWav,
      outputPath: allLaughOut,
      speechIntervals: [],
      protectedIntervals: [{ start: 0.5, end: 2.0 }],
    });
    assert.equal(allLaughRes.mode, "smart");
    assert.equal(allLaughRes.fallbackToFull, false);
    assert.equal(allLaughRes.selectiveApplied, true);
    assert.ok(measureWavWindowRms(allLaughOut, 0.5, 2.0) / measureWavWindowRms(origWav, 0.5, 2.0) > 0.999);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("10. Mixed-cue partial laugh protection splits leading/trailing laughs without mutating caller segments", () => {
  assert.equal(typeof translationQuality.detectMixedVocalizationCue, "function");
  assert.equal(typeof translationQuality.splitMixedVocalizationCue, "function");
  const inputSegs = [
    { id: 1, sourceStartSec: 10.0, sourceEndSec: 13.0, textZh: "哈哈哈哈这小白脸竟然想学做山匪", textKh: "តួឯកនេះចង់រៀនធ្វើចោរភ្នំមែនទេ" },
    { id: 2, sourceStartSec: 15.0, sourceEndSec: 18.0, textZh: "我就是想起一些好笑的事了嘿嘿嘿", textKh: "ខ្ញុំនឹកឃើញរឿងកំប្លែងខ្លះ" },
    { id: 3, sourceStartSec: 20.0, sourceEndSec: 21.0, textZh: "咳咳，我没事", textKh: "ខ្ញុំអត់អីទេ" },
    { id: 4, sourceStartSec: 25.0, sourceEndSec: 26.5, textZh: "哈哈哈哈", textKh: "សំឡេងសើច" },
  ];
  const snapshot = JSON.stringify(inputSegs);
  const extracted = extractProtectedNonSpeechIntervals(inputSegs);
  assert.equal(JSON.stringify(inputSegs), snapshot, "extractProtectedNonSpeechIntervals must never mutate caller segments");
  assert.equal(extracted.mixedCueCount, 3);
  assert.equal(extracted.mixedSplitCount + extracted.mixedUnSplitCount, 3);
  assert.ok(extracted.mixedSplitCount >= 2, `Expected at least 2 splittable mixed cues, got ${JSON.stringify(extracted)}`);
  // Pure laugh cue #4 (25.0..26.5) MUST be protected
  assert.ok(extracted.protectedIntervals.some((iv) => iv.start === 25.0 && iv.end === 26.5));
  // Leading laugh cue #1 must have a protected span starting at 10.0 and dialogue starting after it
  assert.ok(extracted.protectedIntervals.some((iv) => iv.start === 10.0 && iv.end > 10.3));
  const seg1Diag = extracted.dialogueSegmentsInfo.find((d) => d.mixed && d.split && d.kind === "leading");
  assert.ok(seg1Diag && seg1Diag.start > 10.3 && seg1Diag.end === 13.0);
  // Trailing laugh cue #2 must leave zero phantom ducking sliver after its protected tail
  const duckFromMixed = buildDynamicDuckingFilter([inputSegs[1]], 0.15, 1.0, [], { cleanBgmMode: "smart" });
  const tailMatches = duckFromMixed.match(/gte\(t,/g) || [];
  assert.equal(tailMatches.length, 1, `Expected single dialogue duck window without trailing phantom sliver, got ${duckFromMixed}`);
});

test("11. Preview/Proxy/Export parity: ducking, stale subtitleIntervals bypass, and selective filename inference", async () => {
  const mixedSegs = [
    { id: 1, startSeconds: 40.0, endSeconds: 43.6, textZh: "你好", textKh: "សួស្តី" },
    { id: 2, startSeconds: 43.6, endSeconds: 45.0, textZh: "哈哈哈哈", textKh: "សំឡេងសើច" },
    { id: 3, startSeconds: 45.0, endSeconds: 48.0, textZh: "走吧", textKh: "តោះទៅ" },
  ];
  const speechOnly = resolveSpeechIntervals(mixedSegs, 0.12, 0.25);
  assert.equal(speechOnly.length, 2, "resolveSpeechIntervals must never bridge across pure laugh cue");
  assert.ok(speechOnly[0].end <= 43.6);
  assert.ok(speechOnly[1].start >= 45.0);

  // Exact parity between Frontend Smart buildSpeakingIntervals and Backend Smart resolveSpeechIntervals / buildDynamicDuckingFilter
  const speechIntervalsUrl = pathToFileURL(path.join(ROOT_DIR, "frontend/src/utils/speechIntervals.js")).href;
  const { buildSpeakingIntervals } = await import(speechIntervalsUrl);
  const feSmartIntervals = buildSpeakingIntervals(mixedSegs, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });
  const beSmartIntervals = resolveSpeechIntervals(mixedSegs, 0.04, 0.12, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
  });
  assert.deepEqual(beSmartIntervals, feSmartIntervals, "BE and FE Smart speaking intervals must match identically");

  const duckExpr = buildDynamicDuckingFilter(mixedSegs, 0.15, 1.0, [], { cleanBgmMode: "smart" });
  // Exact source boundaries, including the protected gap
  assert.ok(duckExpr.includes("gte(t,40)*lt(t,43.6)"), `Unexpected duck start/end in ${duckExpr}`);
  assert.ok(duckExpr.includes("gte(t,45)*lt(t,48)"), `Unexpected duck resume in ${duckExpr}`);
  // Millisecond protected boundary (e.g. mixed-cue vocalSpan ending at 45.533) must NOT round down to 45.53
  const msDuckExpr = buildDynamicDuckingFilter(
    [{ id: 15, startSeconds: 45.0, endSeconds: 48.2, textZh: "嘿嘿果然失忆的傻子最诚实", textKh: "មនុស្សភ្លេចភ្លាំងស្មោះត្រង់មែន" }],
    0.15,
    1.0,
    [],
    { cleanBgmMode: "smart", protectedIntervals: [{ start: 45.0, end: 45.533 }] }
  );
  assert.ok(msDuckExpr.includes("gte(t,45.533)*lt(t,48.2)"), `Expected 1ms-exact guarded window 45.533..48.2, got ${msDuckExpr}`);

  // Route helper ignores stale subtitleIntervals when scriptData.segments exists
  const testSeriesId = `selective_stale_test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const testSeriesDir = path.join(uploadsDir, "projects", testSeriesId);
  try {
    const epDir = path.join(testSeriesDir, "episodes", "ep_1");
    fs.mkdirSync(epDir, { recursive: true });
    fs.writeFileSync(
      path.join(epDir, "episode-data.json"),
      JSON.stringify({
        id: "ep_1",
        subtitleIntervals: [{ start: 40.0, end: 48.0 }], // STALE — covers the laugh!
        scriptData: { segments: mixedSegs },
      })
    );
    const intervals = getEpisodeSubtitleSpeechIntervals(testSeriesId, "ep_1");
    const data = getEpisodeSelectiveIntervalData(testSeriesId, "ep_1");
    assert.equal(intervals.length, 2);
    assert.deepEqual(data.protectedIntervals, [{ start: 43.6, end: 45.0 }]);
  } finally {
    fs.rmSync(testSeriesDir, { recursive: true, force: true });
  }

  // Static wiring checks on proxy, ffmpegService, batchExport, videoRoutes, and routes
  const proxySrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/proxyPreviewRenderer.js"), "utf8");
  const ffmpegSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/ffmpegService.js"), "utf8");
  const batchSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/batchExportService.js"), "utf8");
  const videoSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/routes/videoRoutes.js"), "utf8");
  const sepRoutesSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/routes/audio/audioSeparationRoutes.js"), "utf8");

  assert.ok(proxySrc.includes("isPureNonSpeechSegment") && proxySrc.includes("extractProtectedNonSpeechIntervals"));
  assert.ok(proxySrc.includes("audioEndSec") && proxySrc.includes("finalAudioDuration"));
  assert.ok(ffmpegSrc.includes("fallbackSpokenSegments") && ffmpegSrc.includes("synthesizeSelectiveCleanBgm"));
  assert.ok(batchSrc.includes("path.basename(String(epPlan.separatedBgAudioPath || '')).toLowerCase() === 'selective_clean_bgm.wav'"));
  assert.ok(videoSrc.includes('path.basename(String(resolvedEpBgmPath || "")).toLowerCase() === "selective_clean_bgm.wav"'));
  assert.ok(sepRoutesSrc.includes("smartNeedsSynthesis") && sepRoutesSrc.includes("mixedCueCount"));
});

test("Smart preserves the 40ms EP6 gap even when narration ends early", async () => {
  const { buildSpeakingIntervals, findIntervalAtTime } = await import("../../frontend/src/utils/speechIntervals.js");
  const segments = [
    { startSeconds: 0.14, endSeconds: 2.19, finalAudioDuration: 1.469, textZh: "你好" },
    { startSeconds: 2.23, endSeconds: 3.91, textZh: "再见" },
  ];
  const preview = buildSpeakingIntervals(segments, {
    padBeforeSeconds: 0, padAfterSeconds: 0, mergeGapSeconds: 0,
    preferSourceTiming: true, protectNonSpeech: true,
  });
  const ranges = mergeAndPadSelectiveIntervals(extractSelectiveDialogueIntervals(segments));
  assert.deepEqual(ranges, preview);
  assert.equal(findIntervalAtTime(preview, 2.19), false);
  assert.equal(findIntervalAtTime(preview, 2.23), true);
  const frames = compileSelectiveFrameRanges(ranges, { sampleRate: 44100, crossfadeMs: 40 });
  assert.equal(frames[0].fadeOutEnd, 96579);
  assert.equal(frames[1].fadeInStart, 98343);
  const filter = buildDynamicDuckingFilter(segments, 0.15, 1, [], { cleanBgmMode: "smart" });
  assert.ok(filter.includes("gte(t,0.14)*lt(t,2.19)+gte(t,2.23)*lt(t,3.91)"));
});

test("12. Smart v4 preserves unspoken fight SFX 100% original and unducks simultaneous fight bursts inside speech with Preview=Proxy=Export parity", async () => {
  const { buildSpeakingIntervals } = await import("../../frontend/src/utils/speechIntervals.js");

  // A. Pure frame detector: steady loud OST stays ducked; unspoken hit & fight spike are preserved
  const frameSec = 0.02;
  const nFrames = 200; // 4.0s
  const steadyNv = new Float32Array(nFrames).fill(-26);
  const steadyPk = new Float32Array(nFrames).fill(-22);
  const steadyVoc = new Float32Array(nFrames).fill(-16);
  const steadyRes = detectSpeechIntervalSfxFromFrames({
    nvRmsDb: steadyNv,
    nvPeakDb: steadyPk,
    vocRmsDb: steadyVoc,
    speechIntervals: [{ start: 0.4, end: 3.6 }],
    frameSec,
  });
  assert.equal(steadyRes.unspokenSfxIntervals.length, 0, "Steady constant OST with speech must not be flagged as unspoken SFX");
  assert.equal(steadyRes.fightSfxIntervals.length, 0, "Steady constant OST must remain ducked under speech");

  // B. End-to-end WAV synthesis: unspoken hit inside speech = 100% bit-exact original; simultaneous fight impact = unducked no_vocals; pure speech stays cut & ducked
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "selective_fight_v4_"));
  try {
    const sampleRate = 44100;
    const channels = 2;
    const durationSec = 4.0;
    const totalFrames = Math.round(durationSec * sampleRate);
    const origPcm = Buffer.alloc(totalFrames * channels * 2);
    const nvPcm = Buffer.alloc(totalFrames * channels * 2);
    const vocPcm = Buffer.alloc(totalFrames * channels * 2);
    const clamp16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));

    // Deterministic pseudo-random generator for broadband impact burst
    let seed = 1337;
    const nextNoise = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };

    for (let i = 0; i < totalFrames; i += 1) {
      const t = i / sampleRate;
      const inSpeech = t >= 0.5 && t <= 3.5;
      const inFightBurst = t >= 1.5 && t <= 2.0;
      const inUnspokenHit = t >= 2.7 && t <= 3.1;

      const speechSig = (inSpeech && !inUnspokenHit)
        ? 0.28 * Math.sin(2 * Math.PI * 320 * t)
        : 0.0001 * Math.sin(2 * Math.PI * 320 * t);

      let sfxSig = 0.0005 * Math.sin(2 * Math.PI * 120 * t);
      if (inFightBurst) {
        // Sharp percussive impact + sub-bass thump simultaneous with speech
        sfxSig = 0.25 * Math.sin(2 * Math.PI * 75 * t) + 0.18 * nextNoise();
      } else if (inUnspokenHit) {
        // Unspoken hit inside speech interval (distinct original signature)
        sfxSig = 0.35 * Math.sin(2 * Math.PI * 190 * t) + 0.12 * Math.sin(2 * Math.PI * 910 * t);
      } else if (!inSpeech) {
        sfxSig = 0.20 * Math.sin(2 * Math.PI * 220 * t);
      }

      const nvVal = clamp16(sfxSig);
      const vocVal = clamp16(speechSig);
      const origVal = clamp16(Math.max(-0.98, Math.min(0.98, sfxSig + speechSig)));

      const off = i * 4;
      origPcm.writeInt16LE(origVal, off);
      origPcm.writeInt16LE(origVal, off + 2);
      nvPcm.writeInt16LE(nvVal, off);
      nvPcm.writeInt16LE(nvVal, off + 2);
      vocPcm.writeInt16LE(vocVal, off);
      vocPcm.writeInt16LE(vocVal, off + 2);
    }

    const header = buildWavHeaderBuffer({ dataByteLength: origPcm.length, sampleRate, channels });
    const origPath = path.join(tmpDir, "orig.wav");
    const nvPath = path.join(tmpDir, "no_vocals_full.wav");
    const vocPath = path.join(tmpDir, "vocals.wav");
    const outPath = path.join(tmpDir, "selective_clean_bgm.wav");
    fs.writeFileSync(origPath, Buffer.concat([header, origPcm]));
    fs.writeFileSync(nvPath, Buffer.concat([header, nvPcm]));
    fs.writeFileSync(vocPath, Buffer.concat([header, vocPcm]));

    const segments = [
      { id: 1, startSec: 0.5, endSec: 3.5, sourceStartSec: 0.5, sourceEndSec: 3.5, textZh: "废话因为老子是狗界最强哈士奇", textKh: "និយាយច្រើនម៉េស" },
    ];
    const synth = await synthesizeSelectiveCleanBgm({
      originalAudioPath: origPath,
      noVocalsPath: nvPath,
      vocalsPath: vocPath,
      outputPath: outPath,
      speechIntervals: [{ start: 0.5, end: 3.5 }],
      protectedIntervals: [],
    });

    assert.equal(synth.selectiveApplied, true);
    assert.ok(synth.unspokenSfxCount >= 1, `Expected unspokenSfxCount >= 1, got ${synth.unspokenSfxCount}`);
    assert.ok(synth.fightSfxCount >= 1, `Expected fightSfxCount >= 1, got ${synth.fightSfxCount}`);
    assert.ok(synth.sfxPreserveIntervals.length >= 2, `Expected >= 2 sfxPreserveIntervals, got ${JSON.stringify(synth.sfxPreserveIntervals)}`);

    const outRaw = fs.readFileSync(outPath).subarray(44);
    // 1) Inside unspoken hit (2.78..3.02s): 100% bit-exact original (0 sample loss)
    let maxUnspokenDiff = 0;
    for (let f = Math.floor(2.78 * sampleRate); f < Math.floor(3.02 * sampleRate); f += 1) {
      const diff = Math.abs(outRaw.readInt16LE(f * 4) - origPcm.readInt16LE(f * 4));
      if (diff > maxUnspokenDiff) maxUnspokenDiff = diff;
    }
    assert.equal(maxUnspokenDiff, 0, `Unspoken fight SFX inside speech must be 100% bit-exact original (maxDiff=${maxUnspokenDiff})`);

    // 2) Inside simultaneous fight burst (1.60..1.90s): Chinese speech stripped (matches no_vocals_full), NOT muted
    let maxFightNvDiff = 0;
    let fightSq = 0;
    let fightCount = 0;
    for (let f = Math.floor(1.60 * sampleRate); f < Math.floor(1.90 * sampleRate); f += 1) {
      const outS = outRaw.readInt16LE(f * 4);
      const nvS = nvPcm.readInt16LE(f * 4);
      const diff = Math.abs(outS - nvS);
      if (diff > maxFightNvDiff) maxFightNvDiff = diff;
      fightSq += (outS / 32768) ** 2;
      fightCount += 1;
    }
    const fightRmsDb = 20 * Math.log10(Math.sqrt(fightSq / fightCount) + 1e-12);
    assert.equal(maxFightNvDiff, 0, `Simultaneous fight burst must keep pure no_vocals_full (speech closed), maxDiff=${maxFightNvDiff}`);
    assert.ok(fightRmsDb > -20, `Simultaneous fight burst RMS must stay strong (got ${fightRmsDb.toFixed(1)} dB)`);

    // 3) Pure speech interior (0.80..1.30s): Chinese speech closed (matches quiet no_vocals floor)
    let speechSq = 0;
    let speechCount = 0;
    for (let f = Math.floor(0.80 * sampleRate); f < Math.floor(1.30 * sampleRate); f += 1) {
      speechSq += (outRaw.readInt16LE(f * 4) / 32768) ** 2;
      speechCount += 1;
    }
    const pureSpeechRmsDb = 20 * Math.log10(Math.sqrt(speechSq / speechCount) + 1e-12);
    assert.ok(pureSpeechRmsDb < -55, `Pure speech stem must stay deeply suppressed (got ${pureSpeechRmsDb.toFixed(1)} dB)`);

    // 4) Preview === Export interval parity using readSelectiveSfxPreserveIntervals
    const metaSfx = readSelectiveSfxPreserveIntervals(outPath);
    assert.equal(metaSfx.length, synth.sfxPreserveIntervals.length);
    const feIntervals = buildSpeakingIntervals(segments, {
      padBeforeSeconds: 0,
      padAfterSeconds: 0,
      mergeGapSeconds: 0,
      protectNonSpeech: true,
      preferSourceTiming: true,
      extraProtectedIntervals: metaSfx,
    });
    const beFilter = buildDynamicDuckingFilter(segments, 0.25, 1.0, [], {
      cleanBgmMode: "smart",
      protectedIntervals: metaSfx,
    });
    const beParsed = [];
    const rx = /gte\(t,([0-9.]+)\)\*lt\(t,([0-9.]+)\)/g;
    let match;
    while ((match = rx.exec(beFilter)) !== null) {
      beParsed.push({ start: Number(match[1]), end: Number(match[2]) });
    }
    assert.deepEqual(
      feIntervals.map((iv) => ({ start: Number(iv.start.toFixed(3)), end: Number(iv.end.toFixed(3)) })),
      beParsed,
      "Live Preview speaking intervals and Export/Proxy ducking intervals must match identically"
    );
    // Fight burst (1.75s) and unspoken hit (2.90s) must be UNDUCKED (outside speaking intervals), while pure speech (1.0s) stays ducked
    assert.equal(feIntervals.some((iv) => 1.75 >= iv.start && 1.75 < iv.end), false, "Simultaneous fight burst must be unducked");
    assert.equal(feIntervals.some((iv) => 2.90 >= iv.start && 2.90 < iv.end), false, "Unspoken hit must be unducked");
    assert.equal(feIntervals.some((iv) => 1.00 >= iv.start && 1.00 < iv.end), true, "Pure speech must remain ducked");

    // 5) Static wiring checks across Preview, Proxy, Export, and Status routes
    const proxyRendererSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/proxyPreviewRenderer.js"), "utf8");
    const proxyServiceSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/proxyPreviewService.js"), "utf8");
    const ffmpegServiceSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/ffmpegService.js"), "utf8");
    const sepRoutesSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/routes/audio/audioSeparationRoutes.js"), "utf8");
    const playerSyncSrc = fs.readFileSync(path.join(ROOT_DIR, "frontend/src/components/player/usePlayerAudioSync.js"), "utf8");
    assert.ok(proxyRendererSrc.includes("readSelectiveSfxPreserveIntervals"));
    assert.ok(proxyServiceSrc.includes("selective_clean_bgm.meta.json"));
    assert.ok(ffmpegServiceSrc.includes("readSelectiveSfxPreserveIntervals"));
    assert.ok(sepRoutesSrc.includes("sfxPreserveIntervals"));
    assert.ok(playerSyncSrc.includes("extraProtectedIntervals"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("13. Smart v5 catches soft footsteps & gunshots via energy+flux, compensates stem loss safely without vocal leak, and auto-upgrades stale v3 without Demucs", async () => {
  const { buildSpeakingIntervals } = await import("../../frontend/src/utils/speechIntervals.js");

  // A. Soft transient footstep/gunshot over steady -26 dB OST must trigger via spectral flux while steady OST stays ducked
  const frameSec = 0.02;
  const nFrames = 200; // 4.0s
  const nvRms = new Float32Array(nFrames).fill(-26);
  const nvPk = new Float32Array(nFrames).fill(-22);
  const vocRms = new Float32Array(nFrames).fill(-15);
  const origRms = new Float32Array(nFrames).fill(-14);
  const fluxDb = new Float32Array(nFrames).fill(-65);
  const normFlux = new Float32Array(nFrames).fill(0.05);
  const spCoh = new Float32Array(nFrames).fill(0.02);
  // Inject soft footstep/gunshot transient at 1.60..1.72s (frames 80..85)
  for (let i = 80; i <= 85; i += 1) {
    nvRms[i] = -23.0;
    nvPk[i] = -14.0;
    fluxDb[i] = -46.0;
    normFlux[i] = 0.52;
  }
  // Inject phase-locked vocal bleed at 2.60..2.76s (frames 130..137) — MUST be rejected!
  for (let i = 130; i <= 137; i += 1) {
    nvRms[i] = -28.0;
    nvPk[i] = -20.0;
    vocRms[i] = -12.0;
    fluxDb[i] = -48.0;
    normFlux[i] = 0.45;
    spCoh[i] = 0.55;
  }
  const fluxRes = detectSpeechIntervalSfxFromFrames({
    nvRmsDb: nvRms,
    nvPeakDb: nvPk,
    vocRmsDb: vocRms,
    origRmsDb: origRms,
    nvFluxDb: fluxDb,
    nvNormFlux: normFlux,
    nvVocSpCoh: spCoh,
    speechIntervals: [{ start: 0.4, end: 3.6 }],
    frameSec,
  });
  assert.ok(
    fluxRes.fightSfxIntervals.some((iv) => iv.start <= 1.64 && iv.end >= 1.68),
    `Expected soft footstep/gunshot over steady OST to be preserved, got ${JSON.stringify(fluxRes.fightSfxIntervals)}`
  );
  assert.equal(
    fluxRes.fightSfxIntervals.some((iv) => iv.start <= 2.68 && iv.end >= 2.68),
    false,
    `Phase-locked vocal bleed must be rejected from sfxPreserveIntervals, got ${JSON.stringify(fluxRes.fightSfxIntervals)}`
  );
  // Steady OST at 0.80s must remain ducked
  assert.equal(
    fluxRes.fightSfxIntervals.some((iv) => iv.start <= 0.80 && iv.end >= 0.80),
    false,
    "Steady OST without transients must remain ducked"
  );

  // B. End-to-end WAV synthesis: attenuated soft footsteps (-40 dB) and gunshot (-33 dB) during speech get preserved + compensated toward orig,
  // pure speech stays closed, and stale v3 selective_clean_bgm.wav auto-upgrades to v5 WITHOUT rerunning Demucs!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "selective_v5_sfx_"));
  try {
    const sampleRate = 44100;
    const channels = 2;
    const durationSec = 5.0;
    const totalFrames = Math.round(durationSec * sampleRate);
    const origPcm = Buffer.alloc(totalFrames * channels * 2);
    const nvPcm = Buffer.alloc(totalFrames * channels * 2);
    const vocPcm = Buffer.alloc(totalFrames * channels * 2);
    const clamp16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));

    let seed = 4242;
    const nextNoise = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };

    for (let i = 0; i < totalFrames; i += 1) {
      const t = i / sampleRate;
      const inSpeech = t >= 0.4 && t <= 4.6;
      const inSoftFootstep = t >= 1.40 && t <= 1.56;
      const inGunshot = t >= 2.60 && t <= 2.74;
      const inVocalBleed = t >= 3.60 && t <= 3.80;

      const speechSig = inSpeech ? 0.25 * Math.sin(2 * Math.PI * 410 * t) : 0;
      let nvSig = 0.0004 * Math.sin(2 * Math.PI * 110 * t); // -68 dB floor
      let origExtraSfx = nvSig;

      if (inSoftFootstep) {
        // Soft footstep attenuated by separator (-39 dB in nv, -22 dB in orig)
        const baseStep = 0.016 * Math.sin(2 * Math.PI * 95 * t) + 0.012 * nextNoise();
        nvSig = baseStep;
        origExtraSfx = baseStep * 6.0;
      } else if (inGunshot) {
        // Sharp gunshot attenuated by separator (-32 dB in nv, -14 dB in orig)
        const baseShot = 0.032 * nextNoise() + 0.025 * Math.sin(2 * Math.PI * 130 * t);
        nvSig = baseShot;
        origExtraSfx = baseShot * 6.0;
      } else if (inVocalBleed) {
        // Phase-locked vocal residual at -32 dB in nv (MUST NOT be preserved or boosted!)
        nvSig = 0.035 * Math.sin(2 * Math.PI * 410 * t);
        origExtraSfx = 0;
      } else if (!inSpeech) {
        nvSig = 0.15 * Math.sin(2 * Math.PI * 240 * t);
        origExtraSfx = nvSig;
      }

      const origVal = clamp16(Math.max(-0.98, Math.min(0.98, speechSig + origExtraSfx)));
      const nvVal = clamp16(nvSig);
      const vocVal = clamp16(speechSig);
      const off = i * 4;
      origPcm.writeInt16LE(origVal, off);
      origPcm.writeInt16LE(origVal, off + 2);
      nvPcm.writeInt16LE(nvVal, off);
      nvPcm.writeInt16LE(nvVal, off + 2);
      vocPcm.writeInt16LE(vocVal, off);
      vocPcm.writeInt16LE(vocVal, off + 2);
    }

    const header = buildWavHeaderBuffer({ dataByteLength: origPcm.length, sampleRate, channels });
    const origPath = path.join(tmpDir, "orig.wav");
    const nvPath = path.join(tmpDir, "no_vocals_full.wav");
    const vocPath = path.join(tmpDir, "vocals.wav");
    const selPath = path.join(tmpDir, "selective_clean_bgm.wav");
    const metaPath = path.join(tmpDir, "selective_clean_bgm.meta.json");
    fs.writeFileSync(origPath, Buffer.concat([header, origPcm]));
    fs.writeFileSync(nvPath, Buffer.concat([header, nvPcm]));
    fs.writeFileSync(vocPath, Buffer.concat([header, vocPcm]));

    // Seed a STALE v3 selective file + meta on disk (simulating existing episode before upgrade)
    fs.writeFileSync(selPath, Buffer.concat([header, Buffer.alloc(origPcm.length)]));
    fs.writeFileSync(metaPath, JSON.stringify({
      version: "v3_inward_fades",
      mode: "smart",
      sourceStemKind: "no_vocals_full",
      intervalsHash: "stale_v3_hash",
    }));

    const segments = [
      { id: 1, startSec: 0.4, endSec: 4.6, sourceStartSec: 0.4, sourceEndSec: 4.6, textZh: "测试脚步和枪声", textKh: "តេស្តសំឡេងដើរ និងបាញ់" },
    ];

    const upgraded = await ensureSelectiveCleanBgmUpToDate({
      originalAudioPath: origPath,
      bgmAudioPath: selPath,
      segments,
      cleanBgmMode: "smart",
    });
    assert.equal(upgraded.refreshed, true, "Stale v3 selective file must auto-regenerate without Demucs");
    assert.equal(upgraded.upToDate, true);
    const newMeta = readSelectiveMeta(metaPath);
    assert.equal(newMeta.version, SELECTIVE_CLEAN_BGM_VERSION);
    assert.ok(newMeta.maxSfxCompGainDb > 3.0, `Expected stem compensation gain > 3 dB, got ${newMeta.maxSfxCompGainDb}`);

    // Second call must hit cache immediately (refreshed = false)
    const cachedCall = await ensureSelectiveCleanBgmUpToDate({
      originalAudioPath: origPath,
      bgmAudioPath: selPath,
      segments,
      cleanBgmMode: "smart",
    });
    assert.equal(cachedCall.refreshed, false);
    assert.equal(cachedCall.upToDate, true);

    // Verify soft footstep & gunshot are preserved AND level-compensated while pure speech & vocal bleed stay unboosted
    const sfxIvs = readSelectiveSfxPreserveIntervals(selPath);
    assert.ok(sfxIvs.some((iv) => iv.start <= 1.48 && iv.end >= 1.48), `Soft footstep (1.48s) must be in sfxPreserveIntervals: ${JSON.stringify(sfxIvs)}`);
    assert.ok(sfxIvs.some((iv) => iv.start <= 2.67 && iv.end >= 2.67), `Gunshot (2.67s) must be in sfxPreserveIntervals: ${JSON.stringify(sfxIvs)}`);
    assert.equal(sfxIvs.some((iv) => iv.start <= 3.70 && iv.end >= 3.70), false, `Phase-locked vocal bleed (3.70s) must NOT be in sfxPreserveIntervals: ${JSON.stringify(sfxIvs)}`);

    const windowDb = (buf, t0, t1) => {
      let sq = 0;
      let cnt = 0;
      for (let f = Math.floor(t0 * sampleRate); f < Math.floor(t1 * sampleRate); f += 1) {
        const s = buf.readInt16LE(f * 4) / 32768;
        sq += s * s;
        cnt += 1;
      }
      return 20 * Math.log10(Math.sqrt(sq / Math.max(1, cnt)) + 1e-12);
    };
    const outRaw = fs.readFileSync(selPath).subarray(44);
    const footNvDb = windowDb(nvPcm, 1.42, 1.54);
    const footV5Db = windowDb(outRaw, 1.42, 1.54);
    const shotNvDb = windowDb(nvPcm, 2.62, 2.72);
    const shotV5Db = windowDb(outRaw, 2.62, 2.72);
    const speechV5Db = windowDb(outRaw, 0.70, 1.10);
    const bleedNvDb = windowDb(nvPcm, 3.64, 3.76);
    const bleedV5Db = windowDb(outRaw, 3.64, 3.76);

    assert.ok(footV5Db > footNvDb + 3.0, `Soft footstep must be compensated above raw stem (${footNvDb.toFixed(1)} -> ${footV5Db.toFixed(1)} dB)`);
    assert.ok(shotV5Db > shotNvDb + 3.0, `Gunshot must be compensated above raw stem (${shotNvDb.toFixed(1)} -> ${shotV5Db.toFixed(1)} dB)`);
    assert.ok(speechV5Db < -60, `Pure Chinese speech window must stay closed (${speechV5Db.toFixed(1)} dB)`);
    assert.ok(Math.abs(bleedV5Db - bleedNvDb) < 0.5, `Phase-locked vocal bleed must receive 0 dB compensation (${bleedNvDb.toFixed(1)} -> ${bleedV5Db.toFixed(1)} dB)`);

    // Preview === Proxy === Export parity + auto-upgrade wiring checks
    const feIntervals = buildSpeakingIntervals(segments, {
      padBeforeSeconds: 0,
      padAfterSeconds: 0,
      mergeGapSeconds: 0,
      protectNonSpeech: true,
      preferSourceTiming: true,
      extraProtectedIntervals: sfxIvs,
    });
    assert.equal(feIntervals.some((iv) => 1.48 >= iv.start && iv.end >= 1.48), false, "Soft footstep must be unducked in preview");
    assert.equal(feIntervals.some((iv) => 2.67 >= iv.start && iv.end >= 2.67), false, "Gunshot must be unducked in preview");
    assert.equal(feIntervals.some((iv) => 0.90 >= iv.start && iv.end >= 0.90), true, "Pure speech must stay ducked in preview");

    const proxyServiceSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/proxyPreviewService.js"), "utf8");
    const proxyRendererSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/proxyPreviewRenderer.js"), "utf8");
    const ffmpegServiceSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/services/ffmpegService.js"), "utf8");
    const sepRoutesSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/routes/audio/audioSeparationRoutes.js"), "utf8");
    const mediaStreamSrc = fs.readFileSync(path.join(ROOT_DIR, "backend/middleware/mediaStream.js"), "utf8");
    const playerSyncSrc = fs.readFileSync(path.join(ROOT_DIR, "frontend/src/components/player/usePlayerAudioSync.js"), "utf8");
    assert.ok(proxyServiceSrc.includes("ensureSelectiveCleanBgmUpToDate") && proxyServiceSrc.includes("SELECTIVE_CLEAN_BGM_VERSION"));
    assert.ok(proxyRendererSrc.includes("ensureSelectiveCleanBgmUpToDate"));
    assert.ok(ffmpegServiceSrc.includes("ensureSelectiveCleanBgmUpToDate"));
    assert.ok(sepRoutesSrc.includes("selectiveVersion") && sepRoutesSrc.includes("selectiveUpdatedAt"));
    assert.ok(mediaStreamSrc.includes("isSelectiveWav"));
    assert.ok(playerSyncSrc.includes("selectiveUpdatedAt") && playerSyncSrc.includes("extractUrlTimestampParam"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
