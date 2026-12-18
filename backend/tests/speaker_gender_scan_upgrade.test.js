const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const express = require("express");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");

const {
  classifyPitchGender,
  resolveSegmentContextGenderHint,
  applyPitchScanResultToSegment,
} = require("../services/speakerGenderScanService");
const {
  registerSpeakerGenderScanRoutes,
  resolveEpisodeScanMediaSource,
  mergeScannedSegmentsSafely,
} = require("../routes/audio/speakerGenderScanRoutes");
const { readEpisodeMetadataAsync, saveSeriesMetadataAsync } = require("../services/episodeService");

const FFMPEG_BIN = ffmpegInstaller.path;

function makeToneWav(outPath, freqHz, durationSec = 2.0) {
  const res = spawnSync(
    FFMPEG_BIN,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freqHz}:sample_rate=16000:duration=${durationSec}`,
      "-c:a",
      "pcm_s16le",
      outPath,
    ],
    { windowsHide: true, encoding: "utf8" }
  );
  assert.equal(res.status, 0, `FFmpeg tone wav failed: ${res.stderr}`);
}

function makeConcatToneWav(outPath, freqs, durationEachSec = 2.0) {
  const dir = path.dirname(outPath);
  const clips = freqs.map((f, idx) => {
    const clip = path.join(dir, `clip_${idx}_${f}.wav`);
    makeToneWav(clip, f, durationEachSec);
    return clip;
  });
  const inputs = [];
  clips.forEach((c) => {
    inputs.push("-i", c);
  });
  const filterInputs = clips.map((_, idx) => `[${idx}:a]`).join("");
  const res = spawnSync(
    FFMPEG_BIN,
    [
      "-y",
      ...inputs,
      "-filter_complex",
      `${filterInputs}concat=n=${clips.length}:v=0:a=1[out]`,
      "-map",
      "[out]",
      "-ar",
      "16000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      outPath,
    ],
    { windowsHide: true, encoding: "utf8" }
  );
  assert.equal(res.status, 0, `FFmpeg concat failed: ${res.stderr}`);
}

test("1. FFmpeg decode spawn applies below-normal priority and -threads 2", () => {
  const serviceSrc = fs.readFileSync(
    path.join(__dirname, "../services/speakerGenderScanService.js"),
    "utf8"
  );
  assert.match(serviceSrc, /applyBelowNormalPriority/);
  assert.match(serviceSrc, /applyBelowNormalPriority\(child\)/);
  assert.match(serviceSrc, /"-threads",\s*"2"/);
});

test("2. Hybrid Audio + Visual/Context Tie-Breaker trusts high-confidence audio (<155 / >180 Hz) and tie-breaks 155-180 Hz / unvoiced", () => {
  // High-confidence male (< 155 Hz) overrides conflicting visualGender/voice/speaker/pronounPair
  const hiMale = applyPitchScanResultToSegment(
    {
      id: 1,
      visualGender: "female",
      gender: "female",
      voiceId: "km-KH-SreymomNeural",
      speaker: "តួស្រី",
      pronounPair: "អូន/បង",
      audioUrl: "/uploads/seg1.mp3",
      ttsStatus: "ready",
    },
    classifyPitchGender(125, 60, 80)
  );
  assert.equal(hiMale.segment.gender, "male");
  assert.equal(hiMale.segment.voiceId, "km-KH-PisethNeural");
  assert.equal(hiMale.voiceChanged, true);
  assert.equal(hiMale.tieBreakerUsed, false);
  assert.equal(hiMale.segment.audioOutdated, true);
  assert.equal(hiMale.segment.ttsStatus, "outdated");

  // High-confidence female (> 180 Hz) overrides conflicting male context
  const hiFemale = applyPitchScanResultToSegment(
    {
      id: 2,
      visualGender: "male",
      voiceId: "km-KH-PisethNeural",
      speaker: "តួប្រុស",
      pronounPair: "បង/អូន",
    },
    classifyPitchGender(225, 60, 80)
  );
  assert.equal(hiFemale.segment.gender, "female");
  assert.equal(hiFemale.segment.voiceId, "km-KH-SreymomNeural");
  assert.equal(hiFemale.voiceChanged, true);
  assert.equal(hiFemale.tieBreakerUsed, false);

  // Ambiguous band (155-180 Hz) with visualGender -> preserves visualGender without flipping voice
  const ambVisual = applyPitchScanResultToSegment(
    {
      id: 3,
      visualGender: "female",
      voiceId: "km-KH-SreymomNeural",
      audioUrl: "/uploads/seg3.mp3",
      ttsStatus: "ready",
      audioOutdated: false,
    },
    classifyPitchGender(157, 60, 80) // 155-180 Hz ambiguous band!
  );
  assert.equal(ambVisual.segment.gender, "female");
  assert.equal(ambVisual.segment.voiceId, "km-KH-SreymomNeural");
  assert.equal(ambVisual.tieBreakerUsed, true);
  assert.equal(ambVisual.voiceChanged, false);
  assert.equal(ambVisual.segment.ttsStatus, "ready");
  assert.equal(ambVisual.segment.audioOutdated, false);

  // Ambiguous band (178 Hz) with speaker hint (ប្រុស) -> male
  const ambSpeaker = applyPitchScanResultToSegment(
    { id: 4, speaker: "តួប្រុសទី១" },
    classifyPitchGender(178, 60, 80)
  );
  assert.equal(ambSpeaker.segment.gender, "male");
  assert.equal(ambSpeaker.segment.voiceId, "km-KH-PisethNeural");
  assert.equal(ambSpeaker.tieBreakerUsed, true);
  assert.equal(ambSpeaker.segment.hybridTieBreakerSource, "speaker");

  // Ambiguous band (166 Hz) with pronounPair (អូន/បង) -> female
  const ambPronounFemale = applyPitchScanResultToSegment(
    { id: 5, pronounPair: "អូន/បង" },
    classifyPitchGender(166, 60, 80)
  );
  assert.equal(ambPronounFemale.segment.gender, "female");
  assert.equal(ambPronounFemale.segment.voiceId, "km-KH-SreymomNeural");
  assert.equal(ambPronounFemale.segment.hybridTieBreakerSource, "pronounPair");

  // Unvoiced / silent with existing voice -> preserves existing voice cleanly (no noisy guess)
  const unvoicedWithVoice = applyPitchScanResultToSegment(
    { id: 6, voiceId: "km-KH-PisethNeural", audioUrl: "/uploads/seg6.mp3", ttsStatus: "ready", audioOutdated: false },
    classifyPitchGender(null, 0, 80)
  );
  assert.equal(unvoicedWithVoice.segment.gender, "male");
  assert.equal(unvoicedWithVoice.segment.voiceId, "km-KH-PisethNeural");
  assert.equal(unvoicedWithVoice.voiceChanged, false);
  assert.equal(unvoicedWithVoice.tieBreakerUsed, true);
  assert.equal(unvoicedWithVoice.segment.ttsStatus, "ready");
  assert.equal(unvoicedWithVoice.segment.audioOutdated, false);

  // Ambiguous with NO context hints -> stays uncertain
  const ambNoHint = applyPitchScanResultToSegment(
    { id: 7, textKh: "សួស្ដី" },
    classifyPitchGender(167, 60, 80)
  );
  assert.equal(ambNoHint.segment.gender, "uncertain");
  assert.equal(ambNoHint.segment.voiceId, undefined);
  assert.equal(resolveSegmentContextGenderHint({ id: 7, textKh: "សួស្ដី" }), null);
});

test("3. Auto-prefers Step 4 vocals.wav stem when readable, else falls back to original_video", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gender_scan_vocals_pref_"));
  const projectsDir = path.join(tempRoot, "projects");
  const seriesId = "series_vocals_test";
  const episodeId = "ep_1";
  const epVideoDir = path.join(projectsDir, seriesId, "episodes", episodeId, "video");
  const sepDir = path.join(projectsDir, seriesId, "episodes", episodeId, "separation_cache");
  fs.mkdirSync(epVideoDir, { recursive: true });
  fs.mkdirSync(sepDir, { recursive: true });

  const origVideo = path.join(epVideoDir, "ep_1_source.wav");
  const bgmStem = path.join(sepDir, "no_vocals.wav");
  const vocalsStem = path.join(sepDir, "vocals.wav");
  fs.writeFileSync(origVideo, Buffer.alloc(1024, 1));
  fs.writeFileSync(bgmStem, Buffer.alloc(1024, 2));

  try {
    // Without vocals.wav -> falls back to original_video
    const resFallback = resolveEpisodeScanMediaSource({
      episode: {
        sourceVideoPath: origVideo,
        separationPreset: "turbo",
        separationArtifacts: {
          turbo: { cleanBgmPath: bgmStem },
        },
      },
      cleanSeries: seriesId,
      cleanEpisode: episodeId,
      projectsDir,
    });
    assert.equal(resFallback.audioSource, "original_video");
    assert.equal(resFallback.mediaPath, path.resolve(origVideo));

    // With readable vocals.wav alongside cleanBgmPath -> auto-prefers vocals_stem
    fs.writeFileSync(vocalsStem, Buffer.alloc(2048, 3));
    const resVocals = resolveEpisodeScanMediaSource({
      episode: {
        sourceVideoPath: origVideo,
        separationPreset: "turbo",
        separationArtifacts: {
          turbo: { cleanBgmPath: bgmStem },
        },
      },
      cleanSeries: seriesId,
      cleanEpisode: episodeId,
      projectsDir,
    });
    assert.equal(resVocals.audioSource, "vocals_stem");
    assert.equal(resVocals.mediaPath, path.resolve(vocalsStem));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("4. Smart Diff Persistence & Canonical API (POST /api/audio/scan-speaker-gender) for Batch & Studio", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gender_scan_upgrade_api_"));
  const projectsDir = path.join(tempRoot, "projects");
  const seriesId = "series_batch_upgrade";
  const episodeId = "ep_1";
  const epVideoDir = path.join(projectsDir, seriesId, "episodes", episodeId, "video");
  const sepDir = path.join(projectsDir, seriesId, "episodes", episodeId, "separation_cache");
  fs.mkdirSync(epVideoDir, { recursive: true });
  fs.mkdirSync(sepDir, { recursive: true });

  // Original video has WRONG tones (both male 120 Hz), while Step 4 vocals.wav has TRUE tones (seg1=120Hz male, seg2=235Hz female)!
  const origVideo = path.join(epVideoDir, "ep_1_source.wav");
  const bgmStem = path.join(sepDir, "no_vocals.wav");
  const vocalsStem = path.join(sepDir, "vocals.wav");
  makeConcatToneWav(origVideo, [120, 120], 2.0);
  fs.writeFileSync(bgmStem, Buffer.alloc(1024, 1));
  makeConcatToneWav(vocalsStem, [120, 235], 2.0);

  await saveSeriesMetadataAsync(
    {
      id: seriesId,
      title: "Batch Upgrade Test",
      episodes: [
        {
          id: episodeId,
          episodeNumber: 1,
          sourceVideoPath: origVideo,
          separationPreset: "studio",
          separationArtifacts: {
            studio: { cleanBgmPath: bgmStem },
          },
          audioGenerated: true,
          audioOutdated: false,
          fullAudioUrl: "/uploads/full_ep1.mp3",
          scriptData: {
            updatedAt: 1000,
            segments: [
              // Seg 1 is ALREADY male (Piseth) -> unchanged! Must keep audioUrl & ttsStatus="ready" & audioOutdated=false
              {
                id: "s1",
                startSec: 0.0,
                endSec: 2.0,
                gender: "male",
                voiceId: "km-KH-PisethNeural",
                voice: "km-KH-PisethNeural",
                audioUrl: "/uploads/s1.mp3",
                ttsStatus: "ready",
                audioOutdated: false,
                audioGenerated: true,
              },
              // Seg 2 is currently male (Piseth) but vocals.wav is 235 Hz female -> CHANGED to Sreymom!
              {
                id: "s2",
                startSec: 2.0,
                endSec: 4.0,
                gender: "male",
                voiceId: "km-KH-PisethNeural",
                voice: "km-KH-PisethNeural",
                audioUrl: "/uploads/s2.mp3",
                ttsStatus: "ready",
                audioOutdated: false,
                audioGenerated: true,
              },
            ],
          },
        },
      ],
    },
    { projectsDir }
  );

  const app = express();
  app.use(express.json());
  const apiRouter = express.Router();
  registerSpeakerGenderScanRoutes(apiRouter, { projectsDir });
  app.use("/api", apiRouter);

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Run 1: Batch-style call to canonical endpoint omitting segments & videoUrl
    const res1 = await fetch(`${baseUrl}/api/audio/scan-speaker-gender`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seriesId, episodeId }),
    });
    assert.equal(res1.status, 200);
    const data1 = await res1.json();

    assert.equal(data1.success, true);
    assert.equal(data1.audioSource, "vocals_stem", "Must auto-use Step 4 vocals.wav");
    assert.equal(data1.scannedCount, 2);
    assert.equal(data1.maleCount, 1);
    assert.equal(data1.femaleCount, 1);
    assert.equal(data1.changedCount, 1);
    assert.equal(data1.unchangedCount, 1);
    assert.equal(data1.audioOutdated, true);

    // Smart Diff check on segments:
    const [seg1, seg2] = data1.segments;
    assert.equal(seg1.voiceId, "km-KH-PisethNeural");
    assert.equal(seg1.audioUrl, "/uploads/s1.mp3");
    assert.equal(seg1.ttsStatus, "ready", "Unchanged segment must keep ttsStatus=ready");
    assert.equal(seg1.audioOutdated, false, "Unchanged segment must keep audioOutdated=false");

    assert.equal(seg2.voiceId, "km-KH-SreymomNeural");
    assert.equal(seg2.ttsStatus, "outdated", "Changed segment must become ttsStatus=outdated");
    assert.equal(seg2.audioOutdated, true, "Changed segment must become audioOutdated=true");

    // Simulate user regenerating TTS so episode is clean again
    const epAfter1 = await readEpisodeMetadataAsync(seriesId, episodeId, { projectsDir, skipDiskHydration: true });
    assert.equal(epAfter1.audioOutdated, true);
    assert.equal(epAfter1.fullAudioUrl, null);

    // Reset episode to clean generated state with the NOW-correct voices (s1=Piseth, s2=Sreymom)
    epAfter1.audioOutdated = false;
    epAfter1.isAudioOutdated = false;
    epAfter1.fullAudioUrl = "/uploads/full_ep1_v2.mp3";
    epAfter1.scriptData.segments[1].ttsStatus = "ready";
    epAfter1.scriptData.segments[1].audioOutdated = false;
    epAfter1.scriptData.segments[1].audioGenerated = true;
    await saveSeriesMetadataAsync({ id: seriesId, title: "Batch Upgrade Test", episodes: [epAfter1] }, { projectsDir });

    // Run 2: Re-scan when NOTHING changes -> changedCount === 0, episode MUST NOT become audioOutdated!
    const res2 = await fetch(`${baseUrl}/api/audio/speaker-gender-scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seriesId, episodeId }),
    });
    assert.equal(res2.status, 200);
    const data2 = await res2.json();
    assert.equal(data2.success, true);
    assert.equal(data2.audioSource, "vocals_stem");
    assert.equal(data2.changedCount, 0);
    assert.equal(data2.unchangedCount, 2);
    assert.equal(data2.audioOutdated, false, "When changedCount === 0, episode must NOT be marked audioOutdated");

    const epAfter2 = await readEpisodeMetadataAsync(seriesId, episodeId, { projectsDir, skipDiskHydration: true });
    assert.equal(epAfter2.audioOutdated, false);
    assert.equal(epAfter2.fullAudioUrl, "/uploads/full_ep1_v2.mp3", "fullAudioUrl must remain intact when changedCount === 0");
    assert.equal(epAfter2.scriptData.segments[0].ttsStatus, "ready");
    assert.equal(epAfter2.scriptData.segments[1].ttsStatus, "ready");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("5. mergeScannedSegmentsSafely preserves unchanged segment audio fields even if scanned payload carries stale flags", () => {
  const diskSegments = [
    {
      id: "a",
      voiceId: "km-KH-PisethNeural",
      audioUrl: "/uploads/a.mp3",
      ttsStatus: "ready",
      audioOutdated: false,
      audioGenerated: true,
    },
    {
      id: "b",
      voiceId: "km-KH-PisethNeural",
      audioUrl: "/uploads/b.mp3",
      ttsStatus: "ready",
      audioOutdated: false,
      audioGenerated: true,
    },
  ];
  const scannedSegments = [
    {
      id: "a",
      gender: "male",
      voiceId: "km-KH-PisethNeural",
      voice: "km-KH-PisethNeural",
      audioOutdated: true, // stale flag should be ignored since voice didn't change!
      ttsStatus: "outdated",
    },
    {
      id: "b",
      gender: "female",
      voiceId: "km-KH-SreymomNeural",
      voice: "km-KH-SreymomNeural",
    },
  ];

  const merged = mergeScannedSegmentsSafely(diskSegments, scannedSegments, { audioSource: "vocals_stem" });
  assert.equal(merged.summary.changedVoiceCount, 1);
  assert.equal(merged.summary.changedCount, 1);
  assert.equal(merged.summary.unchangedCount, 1);
  assert.equal(merged.segments[0].ttsStatus, "ready");
  assert.equal(merged.segments[0].audioOutdated, false);
  assert.equal(merged.segments[0].audioGenerated, true);
  assert.equal(merged.segments[1].ttsStatus, "outdated");
  assert.equal(merged.segments[1].audioOutdated, true);
  assert.equal(merged.segments[1].audioGenerated, false);
});
