const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  FFMPEG_PATH,
  isStaleReplacedAudioFileMetadata,
  resolveEffectiveSegmentAudioOffset,
  buildSegmentMixFilterChain,
  createSynchronizedNarrationAudio,
  renderDubbedVideoWithDucking,
} = require("../services/ffmpegService");
const { mergeUpdatedSingleSegment } = require("../routes/audio/ttsSingleSegmentHandler");
const { generateSingleSegmentAudio } = require("../services/ttsService");

function hasFfmpegBinary() {
  try {
    execFileSync(FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch (_) {
    return false;
  }
}

function createToneMp3(outPath, freqHz, durationSec) {
  execFileSync(
    FFMPEG_PATH || "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freqHz}:duration=${durationSec}:sample_rate=44100`,
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      outPath,
    ],
    { stdio: "pipe" }
  );
}

function createTwoPartToneMp3(outPath, freqA, durA, freqB, durB) {
  execFileSync(
    FFMPEG_PATH || "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freqA}:duration=${durA}:sample_rate=44100`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freqB}:duration=${durB}:sample_rate=44100`,
      "-filter_complex",
      "[0:a][1:a]concat=n=2:v=0:a=1[out]",
      "-map",
      "[out]",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      outPath,
    ],
    { stdio: "pipe" }
  );
}

function createSilentVideoMp4(outPath, durationSec) {
  execFileSync(
    FFMPEG_PATH || "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=160x90:r=10:d=${durationSec}`,
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=44100:cl=stereo:d=${durationSec}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-t",
      String(durationSec),
      "-c:a",
      "aac",
      outPath,
    ],
    { stdio: "pipe" }
  );
}

function decodeToMonoPcm44100(mediaPath) {
  return execFileSync(
    FFMPEG_PATH || "ffmpeg",
    ["-v", "error", "-i", mediaPath, "-ac", "1", "-ar", "44100", "-f", "s16le", "pipe:1"],
    { maxBuffer: 32 * 1024 * 1024 }
  );
}

function analyzePcmWindow(pcmBuf, sampleRate, startSec, endSec) {
  const totalSamples = Math.floor(pcmBuf.length / 2);
  const startIdx = Math.max(0, Math.min(totalSamples, Math.floor(startSec * sampleRate)));
  const endIdx = Math.max(startIdx, Math.min(totalSamples, Math.floor(endSec * sampleRate)));
  const count = endIdx - startIdx;
  if (count < 10) return { rms: 0, freqHz: 0 };

  let sumSq = 0;
  let crossings = 0;
  let prev = pcmBuf.readInt16LE(startIdx * 2);
  for (let i = startIdx + 1; i < endIdx; i++) {
    const cur = pcmBuf.readInt16LE(i * 2);
    const norm = cur / 32768;
    sumSq += norm * norm;
    if ((prev < 0 && cur >= 0) || (prev >= 0 && cur < 0)) {
      crossings += 1;
    }
    prev = cur;
  }
  const rms = Math.sqrt(sumSq / count);
  const durSec = count / sampleRate;
  const freqHz = crossings / 2 / durSec;
  return { rms, freqHz };
}

test("1. mergeUpdatedSingleSegment resets stale audioOffset/trim fields and updates audioFileDurationSec", () => {
  const existingSplitRightHalf = {
    id: 12,
    _uid: "seg_1797727499185_b_yhg6",
    khmer: "សួស្តី",
    startSec: 28.78,
    endSec: 30.62,
    audioStartSec: 28.78,
    audioEndSec: 30.62,
    audioOffset: 1.11,
    audioFileDurationSec: 3.007,
    audioTrimmed: true,
    userTrimmed: true,
    audioTrimStartSec: 1.11,
    audioTrimEndSec: 2.95,
  };

  const freshlySynthesized = {
    id: 12,
    _uid: "seg_1797727499185_b_yhg6",
    khmer: "សួស្តី",
    audioUrl: "/uploads/projects/test/ep_2_seg_12_km-KH-PisethNeural_voice_50c3695b.mp3",
    audioDurationSec: 1.36,
    finalAudioDuration: 1.36,
    audioFileDurationSec: 1.36,
    audioStartSec: 28.78,
    audioEndSec: 30.14,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
    audioTrimStartSec: undefined,
    audioTrimEndSec: undefined,
    ttsStatus: "ready",
  };

  const merged = mergeUpdatedSingleSegment(existingSplitRightHalf, freshlySynthesized, {
    voiceId: "km-KH-PisethNeural",
  });

  assert.equal(merged.audioOffset, 0, "Merged segment must reset stale audioOffset to 0");
  assert.equal(merged.audioFileDurationSec, 1.36, "Merged segment must update audioFileDurationSec to new file duration");
  assert.equal(merged.audioTrimmed, false, "Merged segment must clear stale audioTrimmed");
  assert.equal(merged.userTrimmed, false, "Merged segment must clear stale userTrimmed");
  assert.equal(merged.audioTrimStartSec, undefined, "Merged segment must clear stale audioTrimStartSec");
  assert.equal(merged.audioTrimEndSec, undefined, "Merged segment must clear stale audioTrimEndSec");
  assert.equal(merged.audioStartSec, 28.78, "Timeline audioStartSec must remain preserved");
  assert.equal(merged.audioEndSec, 30.14, "Timeline audioEndSec must reflect new duration");

  // Also verify if updatedSegment omits audioOffset/audioFileDurationSec, it still never falls back to stale existingSeg.audioOffset
  const mergedOmitted = mergeUpdatedSingleSegment(
    existingSplitRightHalf,
    {
      id: 12,
      finalAudioDuration: 1.36,
      audioDurationSec: 1.36,
      audioTrimmed: false,
      userTrimmed: false,
      ttsStatus: "ready",
    },
    {}
  );
  assert.equal(mergedOmitted.audioOffset, 0, "Omitted audioOffset must default to 0, never inherit stale existingSeg.audioOffset");
  assert.equal(mergedOmitted.audioFileDurationSec, 1.36, "Omitted audioFileDurationSec must derive from finalAudioDuration");
  assert.equal(mergedOmitted.audioTrimStartSec, undefined);
  assert.equal(mergedOmitted.audioTrimEndSec, undefined);
});

test("2. generateSingleSegmentAudio with preserveTrim:true resets stale audioOffset and sets audioFileDurationSec on standalone MP3", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stale_offset_regen_"));
  try {
    const splitClip = {
      id: 12,
      episodeId: "ep_2",
      khmer: "តោះទៅមុខទៀត",
      voiceId: "km-KH-PisethNeural",
      startSec: 28.78,
      endSec: 30.62,
      audioStartSec: 28.78,
      audioEndSec: 30.62,
      audioOffset: 1.11,
      audioFileDurationSec: 3.007,
      audioTrimmed: true,
      userTrimmed: true,
      audioTrimStartSec: 1.11,
      audioTrimEndSec: 2.95,
      userShifted: true,
    };

    const res = await generateSingleSegmentAudio(splitClip, tmpDir, {
      episodeId: "ep_2",
      forceRegen: true,
      forceVoice: true,
      voiceSwitch: true,
      preserveTrim: true,
      voiceId: "km-KH-PisethNeural",
    });

    assert.equal(res.audioOffset, 0, "Fresh standalone MP3 must reset audioOffset to 0 even when preserveTrim:true");
    assert.equal(res.audioFileDurationSec, res.finalAudioDuration, "audioFileDurationSec must equal finalAudioDuration");
    assert.equal(res.audioTrimmed, false, "Stale audioTrimmed must be cleared");
    assert.equal(res.userTrimmed, false, "Stale userTrimmed must be cleared");
    assert.equal(res.audioTrimStartSec, undefined, "Stale audioTrimStartSec must be cleared");
    assert.equal(res.audioTrimEndSec, undefined, "Stale audioTrimEndSec must be cleared");
    assert.equal(res.audioStartSec, 28.78, "Timeline audioStartSec must not jump");
    assert.equal(res.audioEndSec, parseFloat((28.78 + res.finalAudioDuration).toFixed(2)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. Self-heal stale audioOffset (ep_2 #12 scenario) while 100% preserving legitimate split audioOffset", () => {
  // Exact ep_2 #12 scenario: replaced by 1.36s standalone MP3, stale audioOffset=1.11 & audioFileDurationSec=3.007
  const ep2Seg12 = {
    startSec: 28.78,
    audioStartSec: 28.78,
    audioEndSec: 30.62,
    durSec: 1.84,
    audioOffset: 1.11,
    audioFileDurationSec: 3.007,
    audioTrimmed: true,
    userTrimmed: true,
    _probedFileDur: 1.36,
  };

  assert.equal(isStaleReplacedAudioFileMetadata(ep2Seg12, 1.36), true);
  assert.equal(resolveEffectiveSegmentAudioOffset(ep2Seg12, 1.36), 0);

  const healedFilter = buildSegmentMixFilterChain(ep2Seg12, null, 28780);
  assert.match(
    healedFilter,
    /atrim=start=0:duration=1\.36/,
    `Expected stale ep_2 #12 to self-heal to atrim=start=0:duration=1.36, got: ${healedFilter}`
  );

  // Legitimate split right-half where audioFileDurationSec matches real probed duration (3.4s)
  const legitSplitRight = {
    startSec: 28.6,
    audioStartSec: 28.6,
    audioEndSec: 30.0,
    durSec: 1.4,
    audioOffset: 2.0,
    audioFileDurationSec: 3.4,
    audioTrimmed: true,
    userTrimmed: true,
    _probedFileDur: 3.4,
  };

  assert.equal(isStaleReplacedAudioFileMetadata(legitSplitRight, 3.4), false);
  assert.equal(resolveEffectiveSegmentAudioOffset(legitSplitRight, 3.4), 2.0);

  const legitFilter = buildSegmentMixFilterChain(legitSplitRight, null, 28600);
  assert.match(
    legitFilter,
    /atrim=start=2:duration=1\.4/,
    `Expected legitimate split right-half to keep atrim=start=2:duration=1.4, got: ${legitFilter}`
  );
});

test(
  "4. Real FFmpeg: single-segment + multi-segment overlapping #10 -> #11 -> #12 export self-heals stale #12 offset and preserves order",
  { skip: !hasFfmpegBinary() },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "overlap_10_11_12_export_"));
    try {
      const seg10Mp3 = path.join(tmpDir, "seg_10.mp3");
      const seg11Mp3 = path.join(tmpDir, "seg_11.mp3");
      const seg12Mp3 = path.join(tmpDir, "seg_12.mp3");
      const legitSplitMp3 = path.join(tmpDir, "legit_split.mp3");

      // #10: 300 Hz, 1.20s
      createToneMp3(seg10Mp3, 300, 1.2);
      // #11: 500 Hz, 1.668s (actual MP3 longer than 1.261s slot before #12 -> overlaps #12 boundary)
      createToneMp3(seg11Mp3, 500, 1.668);
      // #12: 800 Hz for first 1.10s + 1200 Hz for last 0.26s = 1.36s total (ep_2 #12 exact duration)
      // If stale audioOffset=1.11 were NOT healed, the 800 Hz first 1.10s would be completely skipped!
      createTwoPartToneMp3(seg12Mp3, 800, 1.1, 1200, 0.26);
      // Legitimate split source: 400 Hz for 1.5s + 950 Hz for 1.5s = 3.0s total
      createTwoPartToneMp3(legitSplitMp3, 400, 1.5, 950, 1.5);

      // 4A. Single-segment fast path self-heal for ep_2 #12
      const singleOutWav = path.join(tmpDir, "single_seg12.wav");
      await createSynchronizedNarrationAudio(
        [
          {
            id: 12,
            audioPath: seg12Mp3,
            startSec: 0.2,
            endSec: 2.04,
            audioStartSec: 0.2,
            audioEndSec: 2.04,
            audioOffset: 1.11,
            audioFileDurationSec: 3.007,
            audioTrimmed: true,
            userTrimmed: true,
          },
        ],
        singleOutWav
      );
      const singlePcm = decodeToMonoPcm44100(singleOutWav);
      // At 0.45..1.05s (which is 0.25..0.85s into #12), the 800 Hz first part MUST be loud and clear
      const singleFirstPart = analyzePcmWindow(singlePcm, 44100, 0.45, 1.05);
      assert.ok(
        singleFirstPart.rms > 0.05,
        `Single-segment #12 first part must be audible (self-healed offset=0), got rms=${singleFirstPart.rms.toFixed(4)}`
      );
      assert.ok(
        Math.abs(singleFirstPart.freqHz - 800) < 90,
        `Single-segment #12 first part should be ~800 Hz, got ${singleFirstPart.freqHz.toFixed(1)} Hz`
      );

      // 4B. Multi-segment overlapping #10 -> #11 -> #12 + legitimate split #13
      // Timeline:
      // #10: 0.20 -> 1.40 (1.20s, 300 Hz)
      // #11: 1.60 -> 2.861 (actual 1.668s, 500 Hz, overlaps #12 at 2.861 -> clamped at 2.861)
      // #12: 2.861 -> 4.701 (actual 1.36s, 800/1200 Hz, stale audioOffset=1.11 & audioFileDurationSec=3.007 -> self-healed to 2.861..4.221)
      // #13: 4.80 -> 6.30 (legitimate split right-half of 3.0s file: audioOffset=1.5, audioFileDurationSec=3.0 -> must play 950 Hz)
      const multiOutWav = path.join(tmpDir, "multi_10_11_12_13.wav");
      await createSynchronizedNarrationAudio(
        [
          {
            id: 10,
            audioPath: seg10Mp3,
            startSec: 0.2,
            endSec: 1.4,
            audioStartSec: 0.2,
            audioEndSec: 1.4,
            audioDurationSec: 1.2,
            audioFileDurationSec: 1.2,
            audioOffset: 0,
          },
          {
            id: 11,
            audioPath: seg11Mp3,
            startSec: 1.6,
            endSec: 2.861,
            audioStartSec: 1.6,
            audioEndSec: 2.861,
            audioOffset: 0,
            audioFileDurationSec: 3.007,
            audioTrimmed: true,
            userTrimmed: true,
          },
          {
            id: 12,
            audioPath: seg12Mp3,
            startSec: 2.861,
            endSec: 4.701,
            audioStartSec: 2.861,
            audioEndSec: 4.701,
            audioOffset: 1.11,
            audioFileDurationSec: 3.007,
            audioTrimmed: true,
            userTrimmed: true,
          },
          {
            id: 13,
            audioPath: legitSplitMp3,
            startSec: 4.8,
            endSec: 6.3,
            audioStartSec: 4.8,
            audioEndSec: 6.3,
            audioOffset: 1.5,
            audioFileDurationSec: 3.0,
            audioTrimmed: true,
            userTrimmed: true,
          },
        ],
        multiOutWav
      );

      const multiPcm = decodeToMonoPcm44100(multiOutWav);

      // Verify #10 plays at 0.40..1.10s (~300 Hz)
      const w10 = analyzePcmWindow(multiPcm, 44100, 0.4, 1.1);
      assert.ok(w10.rms > 0.05, `#10 must be audible, got rms=${w10.rms.toFixed(4)}`);
      assert.ok(Math.abs(w10.freqHz - 300) < 70, `#10 expected ~300 Hz, got ${w10.freqHz.toFixed(1)} Hz`);

      // Verify #11 plays at 1.80..2.60s (~500 Hz)
      const w11 = analyzePcmWindow(multiPcm, 44100, 1.8, 2.6);
      assert.ok(w11.rms > 0.05, `#11 must be audible, got rms=${w11.rms.toFixed(4)}`);
      assert.ok(Math.abs(w11.freqHz - 500) < 80, `#11 expected ~500 Hz, got ${w11.freqHz.toFixed(1)} Hz`);

      // Verify #12 plays from 2.861s onwards (first 1.10s = 800 Hz, NOT skipped/silent!)
      const w12Early = analyzePcmWindow(multiPcm, 44100, 3.05, 3.75);
      assert.ok(
        w12Early.rms > 0.05,
        `#12 early window (3.05..3.75s) must be audible after self-heal, got rms=${w12Early.rms.toFixed(4)}`
      );
      assert.ok(
        Math.abs(w12Early.freqHz - 800) < 90,
        `#12 early window expected ~800 Hz (no #11 doubling, no skipped prefix), got ${w12Early.freqHz.toFixed(1)} Hz`
      );

      // Verify #12 tail (3.98..4.15s -> 1.12..1.29s into #12 = 1200 Hz) is also present
      const w12Tail = analyzePcmWindow(multiPcm, 44100, 4.0, 4.16);
      assert.ok(w12Tail.rms > 0.05, `#12 tail must be audible, got rms=${w12Tail.rms.toFixed(4)}`);
      assert.ok(Math.abs(w12Tail.freqHz - 1200) < 120, `#12 tail expected ~1200 Hz, got ${w12Tail.freqHz.toFixed(1)} Hz`);

      // Verify legitimate split #13 at 5.0..6.0s keeps audioOffset=1.5 and plays ~950 Hz (NOT 400 Hz!)
      const w13 = analyzePcmWindow(multiPcm, 44100, 5.0, 6.0);
      assert.ok(w13.rms > 0.05, `#13 legitimate split must be audible, got rms=${w13.rms.toFixed(4)}`);
      assert.ok(
        Math.abs(w13.freqHz - 950) < 100,
        `#13 legitimate split must preserve audioOffset=1.5 (~950 Hz), got ${w13.freqHz.toFixed(1)} Hz`
      );

      // 4C. Verify renderDubbedVideoWithDucking fallback path (no masterAudioPath) also self-heals #12
      const srcVideo = path.join(tmpDir, "src.mp4");
      const outVideo = path.join(tmpDir, "out_fallback.mp4");
      createSilentVideoMp4(srcVideo, 5.0);

      await renderDubbedVideoWithDucking({
        videoPath: srcVideo,
        segments: [
          {
            id: 11,
            audioPath: seg11Mp3,
            startSec: 0.4,
            endSec: 1.66,
            audioStartSec: 0.4,
            audioEndSec: 1.66,
            audioOffset: 0,
            audioFileDurationSec: 3.007,
            audioTrimmed: true,
            userTrimmed: true,
          },
          {
            id: 12,
            audioPath: seg12Mp3,
            startSec: 1.66,
            endSec: 3.5,
            audioStartSec: 1.66,
            audioEndSec: 3.5,
            audioOffset: 1.11,
            audioFileDurationSec: 3.007,
            audioTrimmed: true,
            userTrimmed: true,
          },
        ],
        outputPath: outVideo,
        bgVolume: 0,
        khmerVolume: 1.0,
        soundMode: "replace",
      });

      const fallbackPcm = decodeToMonoPcm44100(outVideo);
      const fb11 = analyzePcmWindow(fallbackPcm, 44100, 0.6, 1.4);
      assert.ok(fb11.rms > 0.05, `Fallback render #11 must be audible, got rms=${fb11.rms.toFixed(4)}`);
      assert.ok(Math.abs(fb11.freqHz - 500) < 80, `Fallback render #11 expected ~500 Hz, got ${fb11.freqHz.toFixed(1)} Hz`);

      const fb12 = analyzePcmWindow(fallbackPcm, 44100, 1.85, 2.55);
      assert.ok(fb12.rms > 0.05, `Fallback render #12 must be audible after self-heal, got rms=${fb12.rms.toFixed(4)}`);
      assert.ok(Math.abs(fb12.freqHz - 800) < 90, `Fallback render #12 expected ~800 Hz, got ${fb12.freqHz.toFixed(1)} Hz`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
