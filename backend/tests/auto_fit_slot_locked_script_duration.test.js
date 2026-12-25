const test = require("node:test");
const assert = require("node:assert/strict");
const { computeTwoStageAutoFitPlacement, AUTOFIT_MAX_SPEED } = require("../utils/autoFitPlacement");
const { computeSlotLockedFit } = require("../utils/autoFitWindow");
const {
  findTooLongAutoFitItems,
  shortenTooLongAutoFitSegments,
} = require("../routes/audio/audioAutoFitHandler");

// EP #1-#11 style script: start/end are truth, voices are LONGER than their slots.
function buildEpisode() {
  const segs = [];
  let t = 1.0;
  for (let i = 0; i < 11; i++) {
    const dur = 2.0;
    const boy = i === 3 || i === 8; // #4 / #9
    segs.push({
      id: i + 1,
      startSec: t,
      endSec: Math.round((t + dur) * 1000) / 1000,
      audioUrl: `/uploads/x/seg_${i + 1}.mp3`,
      khmerText: "ខ្ញុំមិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេ",
      voiceId: boy ? "km-KH-PisethNeural" : "km-KH-SreymomNeural",
      gender: boy ? "male" : "female",
      speaker: boy ? "Boy" : "Girl",
    });
    t = Math.round((t + dur + 0.3) * 1000) / 1000;
  }
  return segs;
}

function probed(segs, baseDurs) {
  const m = new Map();
  segs.forEach((_, i) => m.set(i, { baseDur: baseDurs[i], fileSpeed: 1, fileDur: baseDurs[i] }));
  return m;
}

test("computeSlotLockedFit: speed = voice/script, capped 1.25x, flags too long", () => {
  const ok = computeSlotLockedFit({ slotStart: 5, slotEnd: 7, baseDur: 2.4 });
  assert.equal(ok.placedStart, 5);
  assert.equal(ok.speed, 1.2);
  assert.ok(ok.placedEnd <= 7 + 1e-6);
  assert.equal(ok.tooLong, false);

  const slow = computeSlotLockedFit({ slotStart: 5, slotEnd: 7, baseDur: 1.5 });
  assert.equal(slow.speed, 1.0);

  const long = computeSlotLockedFit({ slotStart: 5, slotEnd: 7, baseDur: 3.5 });
  assert.equal(long.speed, AUTOFIT_MAX_SPEED);
  assert.equal(long.tooLong, true);
  assert.equal(long.placedStart, 5);
});

test("Auto-Fit never shifts a clip out of its own script slot (no ripple, 0 overlap)", () => {
  const segs = buildEpisode();
  const bases = segs.map((_, i) => (i % 2 === 0 ? 2.4 : 2.45)); // all longer than 2.0s slot but fit at <=1.25x
  const res = computeTwoStageAutoFitPlacement(segs, { maxSpeed: 1.5, probedDurationsByIndex: probed(segs, bases) });
  assert.equal(res.remainingOverlapsCount, 0);
  assert.equal(res.rippledCount, 0);
  res.segments.forEach((s, i) => {
    assert.equal(s.audioStartSec, segs[i].startSec, `seg #${s.id} start must equal script start`);
    assert.ok(s.audioEndSec <= segs[i].endSec + 0.02, `seg #${s.id} must end inside its slot`);
    assert.ok(s.appliedSpeed <= 1.25 + 1e-9);
    assert.equal(s.audioOverrun, false);
    // voice identity untouched
    assert.equal(s.voiceId, segs[i].voiceId);
    assert.equal(s.gender, segs[i].gender);
  });
  assert.equal(res.segments[3].voiceId, "km-KH-PisethNeural");
  assert.equal(res.segments[8].voiceId, "km-KH-PisethNeural");
});

test("Too-long clip stays at its own start, is flagged yellow, others unaffected", () => {
  const segs = buildEpisode();
  const bases = segs.map(() => 2.0);
  bases[1] = 4.0; // needs 2.0x -> over cap
  const res = computeTwoStageAutoFitPlacement(segs, { probedDurationsByIndex: probed(segs, bases) });
  assert.deepEqual(res.tooLongIndices, [1]);
  assert.equal(res.segments[1].audioStartSec, segs[1].startSec);
  assert.equal(res.segments[1].appliedSpeed, 1.25);
  assert.equal(res.segments[1].audioOverrun, true);
  assert.equal(res.segments[1].autoFitStatus, "too_long");
  assert.equal(res.segments[2].audioStartSec, segs[2].startSec);
  assert.equal(res.segments[2].autoFitStatus, "fit");
});

test("Shorten pass regenerates only too-long clips and restores voice identity", async () => {
  const segs = buildEpisode();
  const bases = segs.map(() => 2.0);
  bases[3] = 4.0; // boy clip too long
  const pm = probed(segs, bases);
  const items = segs.map((seg, i) => ({ idx: i, seg, slotStart: seg.startSec, slotDur: 2.0 }));
  const tooLong = findTooLongAutoFitItems(items, pm, 1.25);
  assert.deepEqual(tooLong.map((x) => x.idx), [3]);

  const seen = [];
  const shortenFn = async ({ segments }) => {
    const out = [...segments];
    segments.forEach((s, i) => {
      if (s.userOverridden) return;
      seen.push(i);
      // simulate TTS path wrongly switching to girl voice -> must be restored
      out[i] = { ...s, khmerText: "ខ្លី", autoShortenedFrom: s.khmerText, voiceId: "km-KH-SreymomNeural", gender: "female", audioPath: "/new.mp3" };
    });
    return { segments: out };
  };
  const work = segs.map((s) => ({ ...s }));
  const regenerated = await shortenTooLongAutoFitSegments(work, tooLong, pm, {
    shortenFn, aiClient: {}, audioDir: "x", cap: 1.25,
  });
  assert.deepEqual(seen, [3]);
  assert.deepEqual(regenerated, [3]);
  assert.equal(work[3].khmerText, "ខ្លី");
  assert.equal(work[3].voiceId, "km-KH-PisethNeural");
  assert.equal(work[3].gender, "male");
  assert.equal(work[3].startSec, segs[3].startSec);
  assert.equal(work[0].khmerText, segs[0].khmerText);
});

test("Shorten pass chunks >8 items, survives chunk timeout, skips manual overrides, and preserves regenerated file speed (no double-speed)", async () => {
  const segs = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    startSec: i * 3,
    endSec: i * 3 + 1.2,
    audioUrl: `/uploads/x/seg_${i + 1}.mp3`,
    khmerText: "ខ្ញុំមិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេ",
    voiceId: i === 4 ? "km-KH-SreymomNeural" : "km-KH-PisethNeural",
    voiceGender: i === 4 ? "female" : "male",
    gender: i === 4 ? "female" : "male",
    speakerGender: i === 4 ? "FEMALE" : "MALE",
    speaker: i === 4 ? "Girl" : "Boy",
    ...(i === 2 ? { manualTextOverridden: true } : {}),
    ...(i === 5 ? { userOverridden: true } : {}),
  }));
  const bases = segs.map(() => 3.0);
  const pm = probed(segs, bases);
  const items = segs.map((seg, i) => ({ idx: i, seg, slotStart: seg.startSec, slotEnd: seg.endSec, slotDur: 1.2 }));
  const tooLong = findTooLongAutoFitItems(items, pm, 1.25);

  const chunksSeen = [];
  let callNum = 0;
  const shortenFn = async ({ segments, ttsOptions }) => {
    callNum += 1;
    const active = segments.map((s, i) => (!s.userOverridden ? i : -1)).filter((i) => i >= 0);
    chunksSeen.push(active);
    assert.equal(ttsOptions.autoStretch, false);
    assert.equal(ttsOptions.compareBaseDur, true);
    assert.equal(ttsOptions.honorResolvedVoice, true);
    if (callNum === 1) throw new Error("Simulated chunk 1 Gemini timeout");
    const out = [...segments];
    for (const i of active) {
      out[i] = {
        ...segments[i],
        khmerText: "ខ្លី",
        autoShortenedFrom: segments[i].khmerText,
        audioFileSpeed: 1.18,
        appliedSpeed: 1.18,
        voiceId: "km-KH-PisethNeural",
        gender: "male",
        audioPath: `/uploads/x/new_${i}.mp3`,
      };
    }
    return { segments: out };
  };

  const work = segs.map((s) => ({ ...s }));
  const regenerated = await shortenTooLongAutoFitSegments(work, tooLong, pm, {
    shortenFn, aiClient: {}, audioDir: "x", cap: 1.25, chunkSize: 4,
  });

  // 8 eligible (indices 2 and 5 skipped for manual/user overrides) -> 2 chunks of 4; chunk 1 failed, chunk 2 succeeded
  assert.deepEqual(chunksSeen, [[0, 1, 3, 4], [6, 7, 8, 9]]);
  assert.deepEqual(regenerated, [6, 7, 8, 9]);
  assert.equal(work[2].khmerText, segs[2].khmerText);
  assert.equal(work[5].khmerText, segs[5].khmerText);
  assert.equal(work[6].audioFileSpeed, 1.18, "Must retain regenerated file speed to avoid double-speed stacking");
  assert.equal(work[6].appliedSpeed, 1.18);
  assert.equal(work[4].voiceId, "km-KH-SreymomNeural");
  assert.equal(work[4].voiceGender, "female");
});

test("autoShortenOverflowingSegments honors autoStretch=false/compareBaseDur=true and rejects mismatched gender", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { autoShortenOverflowingSegments } = require("../services/pipeline/stages/stage9_generateSegmentTTS");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autofit_stage9_opts_"));
  try {
    const out1 = path.join(tmpDir, "s1.mp3");
    const out2 = path.join(tmpDir, "s2.mp3");
    fs.writeFileSync(out2, Buffer.alloc(600, 1)); // a cached variant, still referenced by another take
    const mockAi = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            segments: [
              { index: 1, segmentId: 1, khmerText: "ខ្ញុំមិនដឹងធ្វើម៉េចទេ" },
              { index: 2, segmentId: 2, khmerText: "ខ្ញុំមិនដឹងធ្វើម៉េចទេ" },
              { index: 3, segmentId: 3, khmerText: "មិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេ" },
            ],
          }),
        }),
      },
    };
    const seenOpts = [];
    const res = await autoShortenOverflowingSegments({
      audioDir: tmpDir,
      aiClient: mockAi,
      ttsOptions: { autoStretch: false, compareBaseDur: true, honorResolvedVoice: true },
      segments: [
        {
          id: 1, startSec: 0, endSec: 2.0, availableSlotDuration: 2.0,
          khmerText: "ខ្ញុំមិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេឥឡូវនេះ",
          voiceId: "km-KH-SreymomNeural", voiceGender: "female", gender: "female", speakerGender: "FEMALE",
          baseAudioDurationSec: 3.2, finalAudioDuration: 2.56, audioDurationSec: 2.56, ttsStatus: "ready",
        },
        {
          id: 2, startSec: 2.5, endSec: 4.5, availableSlotDuration: 2.0,
          khmerText: "ខ្ញុំមិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេឥឡូវនេះ",
          voiceId: "km-KH-PisethNeural", voiceGender: "male", gender: "male", speakerGender: "MALE",
          baseAudioDurationSec: 3.2, finalAudioDuration: 2.56, audioDurationSec: 2.56, ttsStatus: "ready",
        },
        {
          id: 3, startSec: 5, endSec: 7, availableSlotDuration: 2,
          khmerText: "ខ្ញុំមិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេឥឡូវនេះ",
          voiceId: "km-KH-SreymomNeural", finalAudioDuration: 3.2, ttsStatus: "ready",
        },
      ],
      generateSingleFn: async (seg, _dir, opts) => {
        seenOpts.push(opts);
        const target = seg.id === 1 ? out1 : out2;
        fs.writeFileSync(target, Buffer.alloc(600, 1));
        return {
          ...seg,
          audioPath: target,
          actualVoiceId: seg.id === 1 ? "km-KH-SreymomNeural" : "km-KH-SreymomNeural", // seg 2 mismatched!
          finalAudioDuration: 2.7, // > 2.56 (1.25x ref) but < 3.2 (baseAudioDurationSec)!
          audioDurationSec: 2.7,
        };
      },
    });

    assert.equal(seenOpts.length, 2, "Reject dropped pronouns before synthesis");
    assert.equal(seenOpts[0].autoStretch, false);
    assert.equal(seenOpts[0].honorResolvedVoice, true);
    assert.equal(res.shortenedCount, 1);
    assert.deepEqual(res.shortenedIds, [1]);
    assert.equal(res.segments[0].voiceId, "km-KH-SreymomNeural");
    assert.equal(res.segments[1].autoShortenedFrom, undefined, "Mismatched voiceId regen must be rejected");
    assert.equal(fs.existsSync(out2), true, "Rejecting a mismatched take must preserve the existing cached file");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("persistAutoFitSegmentsLocked persists autoFitStatus, overflowSec, and shortened clip fields without clobbering sibling text", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const pathUtils = require("../utils/pathUtils");
  const { readEpisodeMetadataAsync } = require("../services/episodeService");
  const { persistAutoFitSegmentsLocked } = require("../routes/audio/audioAutoFitPersistence");

  const seriesId = `series_test_autofit_persist_${Date.now()}`;
  const seriesDir = path.join(pathUtils.uploadsDir, "projects", seriesId);
  const epDir = path.join(seriesDir, "episodes", "ep_1");
  fs.mkdirSync(epDir, { recursive: true });
  try {
    const epData = {
      id: "ep_1",
      episodeNumber: 1,
      scriptData: {
        segments: [
          {
            id: 1, startSec: 0, endSec: 2,
            khmer: "អត្ថបទដើមវែង", khmerText: "អត្ថបទដើមវែង", khmerTranslatedText: "អត្ថបទដើមវែង",
            voiceId: "km-KH-PisethNeural", voiceGender: "male", gender: "male",
            rawAudioPath: "/uploads/old_raw.mp3", rawAudioFile: "old_raw.mp3",
            audioPath: "/uploads/old_1.mp3", audioFile: "old_1.mp3",
          },
          {
            id: 2, startSec: 2.2, endSec: 4.2,
            khmer: "កែដោយដៃថ្មី", khmerText: "កែដោយដៃថ្មី", khmerTranslatedText: "កែដោយដៃថ្មី",
            voiceId: "km-KH-SreymomNeural", voiceGender: "female", gender: "female",
            audioPath: "/uploads/seg_2.mp3", audioFile: "seg_2.mp3",
          },
        ],
      },
    };
    fs.writeFileSync(path.join(seriesDir, "series.json"), JSON.stringify({ id: seriesId, title: "Persist Test", episodes: [{ id: "ep_1", episodeNumber: 1 }] }), "utf8");
    fs.writeFileSync(path.join(epDir, "episode-data.json"), JSON.stringify(epData, null, 2), "utf8");

    await persistAutoFitSegmentsLocked(seriesId, "ep_1", [
      {
        id: 1, startSec: 0, endSec: 2, audioStartSec: 0, audioEndSec: 2.4,
        speed: 1.25, appliedSpeed: 1.25, audioFileSpeed: 1.0,
        audioOverrun: true, autoFitStatus: "too_long", overflowSec: 0.4,
        khmer: "ខ្លី", khmerText: "ខ្លី", khmerTranslatedText: "ខ្លី",
        autoShortenedFrom: "អត្ថបទដើមវែង",
        audioPath: "/uploads/new_1.mp3", audioFile: "new_1.mp3", audioFileName: "new_1.mp3", audioUrl: "/uploads/new_1.mp3",
        audioSignature: "sig_new_1", actualVoiceId: "km-KH-PisethNeural", rawVoiceId: "km-KH-PisethNeural",
        _wasAutoFitted: true,
      },
      {
        id: 2, startSec: 2.2, endSec: 4.2, audioStartSec: 2.2, audioEndSec: 4.0,
        speed: 1.0, appliedSpeed: 1.0, audioFileSpeed: 1.0,
        audioOverrun: false, autoFitStatus: "fit",
        khmer: "អត្ថបទចាស់", khmerText: "អត្ថបទចាស់", khmerTranslatedText: "អត្ថបទចាស់",
        _wasAutoFitted: true,
      },
    ], true);

    const saved = await readEpisodeMetadataAsync(seriesId, "ep_1", { skipDiskHydration: true });
    const s1 = saved.scriptData.segments[0];
    const s2 = saved.scriptData.segments[1];
    assert.equal(s1.autoFitStatus, "too_long");
    assert.equal(s1.overflowSec, 0.4);
    assert.equal(s1.audioOverrun, true);
    assert.equal(s1.khmerText, "ខ្លី");
    assert.equal(s1.autoShortenedFrom, "អត្ថបទដើមវែង");
    assert.equal(s1.audioPath, "/uploads/new_1.mp3");
    assert.equal(s1.rawAudioPath, undefined, "Stale rawAudioPath must be cleared after shorten");
    assert.equal(s1.rawAudioFile, undefined);
    assert.equal(s1.voiceId, "km-KH-PisethNeural");
    assert.equal(s2.autoFitStatus, "fit");
    assert.equal(s2.overflowSec, undefined);
    assert.equal(s2.khmerText, "កែដោយដៃថ្មី", "Non-shortened sibling text must not be overwritten");
    assert.equal(s2.voiceId, "km-KH-SreymomNeural");
  } finally {
    fs.rmSync(seriesDir, { recursive: true, force: true });
  }
});

test("POST /api/audio/autofit-speed enforces 1.25x cap and surfaces honest reviewNeeded/tooLongCount/remainingOverlapsCount", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const http = require("node:http");
  const express = require("express");
  const audioRoutes = require("../routes/audioRoutes");
  const { uploadsDir } = require("../utils/pathUtils");
  const { readEpisodeMetadataAsync } = require("../services/episodeService");

  const makeWav = (durSec) => {
    const sr = 24000;
    const count = Math.floor(sr * durSec);
    const buf = Buffer.alloc(44 + count * 2);
    buf.write("RIFF", 0); buf.writeUInt32LE(36 + count * 2, 4); buf.write("WAVE", 8);
    buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write("data", 36); buf.writeUInt32LE(count * 2, 40);
    return buf;
  };

  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use("/api", audioRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const seriesId = `series_test_autofit_honest_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, "projects", seriesId);
  const epAudioDir = path.join(seriesDir, "episodes", "ep_1", "audio");
  fs.mkdirSync(epAudioDir, { recursive: true });
  t.after(() => {
    server.close();
    fs.rmSync(seriesDir, { recursive: true, force: true });
  });

  const p26 = path.join(epAudioDir, "seg_26.wav");
  const p27 = path.join(epAudioDir, "seg_27.wav");
  const p35 = path.join(epAudioDir, "seg_35.wav");
  const previousMaster = path.join(epAudioDir, "ep_1_narration_khmer.mp3");
  const previousBytes = Buffer.from("previous generation");
  fs.writeFileSync(previousMaster, previousBytes);
  fs.writeFileSync(p26, makeWav(1.5)); // fits 1.4s at 1.08x
  fs.writeFileSync(p27, makeWav(2.4)); // too long for 1.2s even at 1.25x (1.92s)
  fs.writeFileSync(p35, makeWav(1.0)); // fits 1.1s at 1.0x

  const seriesMeta = {
    id: seriesId,
    title: "Honest AutoFit",
    episodes: [{ id: "ep_1", episodeNumber: 1 }],
  };
  const epData = {
    id: "ep_1",
    episodeNumber: 1,
    fullAudioPath: previousMaster,
    fullAudioUrl: "/uploads/old-master.mp3",
    autoFitRuntime: { status: "review_needed", tooLongCount: 1, reviewCues: [{ id: 27, reasons: ["past_slot"] }] },
    scriptData: {
      segments: [
        { id: 26, startSec: 31.01, endSec: 32.41, audioPath: p26, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_26.wav`, khmerText: "ក", voiceId: "km-KH-PisethNeural", voiceGender: "male", gender: "male", manualTextOverridden: true },
        { id: 27, startSec: 32.5, endSec: 33.7, audioPath: p27, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_27.wav`, khmerText: "ខ", voiceId: "km-KH-PisethNeural", voiceGender: "male", gender: "male", manualTextOverridden: true },
        { id: 35, startSec: 34.0, endSec: 35.1, audioPath: p35, audioUrl: `/uploads/projects/${seriesId}/episodes/ep_1/audio/seg_35.wav`, khmerText: "គ", voiceId: "km-KH-SreymomNeural", voiceGender: "female", gender: "female", manualTextOverridden: true },
      ],
    },
  };
  fs.writeFileSync(path.join(seriesDir, "series.json"), JSON.stringify(seriesMeta, null, 2), "utf8");
  fs.writeFileSync(path.join(seriesDir, "episodes", "ep_1", "episode-data.json"), JSON.stringify(epData, null, 2), "utf8");

  const progressUrl = `http://127.0.0.1:${port}/api/audio/autofit-progress?seriesId=${seriesId}&episodeId=ep_1`;
  const initial = await (await fetch(progressUrl)).json();
  assert.equal(initial.status, "completed");
  assert.equal(initial.progress, 100);
  assert.equal(initial.reviewNeeded, true);
  assert.deepEqual(initial.reviewCues, epData.autoFitRuntime.reviewCues);
  assert.match(initial.message, /#27 past_slot/);
  const requestFit = () => fetch(`http://127.0.0.1:${port}/api/audio/autofit-speed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seriesId, episodeId: "ep_1", maxSpeed: 2.0, syncMasterBlocking: true, disableAiAutoShorten: true }),
  });
  const requests = await Promise.all([requestFit(), requestFit()]);
  assert.deepEqual(requests.map(response => response.status).sort(), [200, 409]);
  const res = requests.find(response => response.ok);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.reviewNeeded, true);
  assert.equal(data.fullAudioUrl, null);
  assert.equal(data.masterSyncPending, false);
  assert.deepEqual(data.reviewCues, [{ id: 27, reasons: ["past_slot"] }]);
  assert.equal(data.segments[1].slotPlacementBlocked, true);
  assert.equal(data.segments[2].slotPlacementBlocked, false, "A held candidate cannot displace the next voice");
  assert.deepEqual(fs.readFileSync(previousMaster), previousBytes);
  assert.equal(data.tooLongCount, 1);
  assert.equal(data.remainingOverlapsCount, 1);
  assert.ok(!data.logs.some((l) => /ដោយគ្មានការជាន់ពាក្យ/.test(l.message)), "Must not log fake zero-overlap message when reviewNeeded");
  assert.equal(data.segments[0].appliedSpeed <= 1.25, true);
  assert.equal(data.segments[1].appliedSpeed, 1.25);
  assert.equal(data.segments[1].audioStartSec, 32.5);
  assert.equal(data.segments[1].autoFitStatus, "too_long");
  assert.equal(data.segments[1].audioOverrun, true);
  assert.equal(data.segments[0].voiceId, "km-KH-PisethNeural");
  assert.equal(data.segments[1].voiceId, "km-KH-PisethNeural");
  assert.equal(data.segments[2].voiceId, "km-KH-SreymomNeural");

  const progRes = await fetch(`http://127.0.0.1:${port}/api/audio/autofit-progress?seriesId=${seriesId}&episodeId=ep_1`);
  const prog = await progRes.json();
  assert.equal(prog.reviewNeeded, true);
  assert.equal(prog.tooLongCount, 1);
  assert.equal(prog.remainingOverlapsCount, 1);

  const saved = await readEpisodeMetadataAsync(seriesId, "ep_1", { skipDiskHydration: true });
  assert.equal(saved.scriptData.segments[1].autoFitStatus, "too_long");
  assert.ok(saved.scriptData.segments[1].overflowSec > 0.6);
  assert.equal(saved.autoFitRuntime.reviewNeeded, true);
  assert.equal(saved.fullAudioUrl, null);
  assert.deepEqual(saved.autoFitRuntime.reviewCues, data.reviewCues);
  assert.equal(saved.autoFitRuntime.tooLongCount, 1);
});

test("autoShortenOverflowingSegments prioritizes fast flash-lite models, survives 503s, uses measured-rate char targets, and sticks to winning model", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const {
    autoShortenOverflowingSegments,
    findOverflowShortenCandidates,
  } = require("../services/pipeline/stages/stage9_generateSegmentTTS");

  // #30-style multi-clause cue: 50 chars in 2.80s spoke in 4.52s -> target should tighten below static 42 chars
  const ep30Like = {
    id: 30, startSec: 0, endSec: 2.8, availableSlotDuration: 2.8,
    khmerText: "ចាំសិន! ពួកឯងពីរនាក់ហ្នឹង នរណាជាអ្នកលួចថង់លុយនរណា?",
    baseAudioDurationSec: 4.52, finalAudioDuration: 3.62, audioDurationSec: 3.62, ttsStatus: "ready",
  };
  const cands = findOverflowShortenCandidates([ep30Like], { maxOverflowThresholdSec: 0.02 });
  assert.equal(cands.length, 1);
  assert.ok(cands[0].maxKhmerChars < 42, `Expected measured-rate maxKhmerChars < 42 for #30, got ${cands[0].maxKhmerChars}`);
  assert.ok(cands[0].maxKhmerChars >= Math.ceil(ep30Like.khmerText.length * 0.4));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autofit_lite_cascade_"));
  try {
    const modelsCalled = [];
    const outPath = path.join(tmpDir, "s30.mp3");
    const mockAi = {
      models: {
        generateContent: async ({ model }) => {
          modelsCalled.push(model);
          if (model === "gemini-3.1-flash-lite") {
            throw Object.assign(new Error("503 UNAVAILABLE"), { status: 503 });
          }
          return {
            text: JSON.stringify({
              segments: [{ index: 1, segmentId: 30, khmerText: "ចាំ! ពួកឯង អ្នកណាលួចថង់អ្នកណា?" }],
            }),
          };
        },
      },
    };
    const res = await autoShortenOverflowingSegments({
      audioDir: tmpDir,
      aiClient: mockAi,
      ttsOptions: { autoStretch: false, compareBaseDur: true, honorResolvedVoice: true },
      segments: [{ ...ep30Like, voiceId: "km-KH-PisethNeural", voiceGender: "male", gender: "male", speakerGender: "MALE" }],
      generateSingleFn: async (seg) => {
        fs.writeFileSync(outPath, Buffer.alloc(600, 1));
        return { ...seg, audioPath: outPath, actualVoiceId: "km-KH-PisethNeural", finalAudioDuration: 2.3, audioDurationSec: 2.3 };
      },
    });
    assert.deepEqual(modelsCalled, ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]);
    assert.equal(res.modelUsed, "gemini-3.5-flash-lite");
    assert.equal(res.shortenedCount, 1);
    assert.equal(res.segments[0].voiceId, "km-KH-PisethNeural");

    // Verify shortenTooLongAutoFitSegments passes winning modelName to subsequent chunks
    const seenModelNames = [];
    const segs = [
      { id: 1, startSec: 0, endSec: 1.2, khmerText: "ខ្ញុំមិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេ", voiceId: "km-KH-PisethNeural" },
      { id: 2, startSec: 2, endSec: 3.2, khmerText: "ខ្ញុំមិនដឹងថាត្រូវធ្វើយ៉ាងម៉េចទេ", voiceId: "km-KH-SreymomNeural" },
    ];
    const pm = probed(segs, [3.0, 3.0]);
    const items = segs.map((seg, i) => ({ idx: i, seg, slotStart: seg.startSec, slotEnd: seg.endSec, slotDur: 1.2 }));
    await shortenTooLongAutoFitSegments(segs, items, pm, {
      chunkSize: 1,
      aiClient: {},
      audioDir: tmpDir,
      shortenFn: async ({ segments, modelName }) => {
        seenModelNames.push(modelName);
        return { segments, shortenedCount: 0, shortenedIds: [], modelUsed: "gemini-3.1-flash-lite" };
      },
    });
    assert.deepEqual(seenModelNames, [null, "gemini-3.1-flash-lite"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test('small slot overruns are flagged and counted', async () => {
  const fit = computeSlotLockedFit({ slotStart: 0, slotEnd: 1, baseDur: 1.26 });
  assert.equal(fit.speed, 1.25);
  assert.equal(fit.tooLong, true);
  const segs = [{ id: 1, startSec: 0, endSec: 1, audioUrl: '/uploads/x/1.mp3', khmerText: 'a', voiceId: 'km-KH-PisethNeural' }, { id: 2, startSec: 1, endSec: 2, audioUrl: '/uploads/x/2.mp3', khmerText: 'b', voiceId: 'km-KH-SreymomNeural' }];
  const durations = probed(segs, [1.26, 0.5]);
  const items = segs.map((seg, idx) => ({ idx, seg, slotStart: seg.startSec, slotEnd: seg.endSec, slotDur: 1 }));
  assert.deepEqual(findTooLongAutoFitItems(items, durations).map((item) => item.idx), [0]);
  const result = computeTwoStageAutoFitPlacement(segs, { maxSpeed: 1.25, probedDurationsByIndex: durations });
  assert.equal(result.tooLongCount, 1);
  assert.equal(result.remainingOverlapsCount, 1);
  assert.equal(result.segments[0].voiceId, segs[0].voiceId);
  assert.equal(result.segments[1].voiceId, segs[1].voiceId);
  let options;
  await shortenTooLongAutoFitSegments(segs, findTooLongAutoFitItems(items, durations), durations, { aiClient: {}, audioDir: 'x', shortenFn: async (args) => { options = args; return { segments: args.segments }; } });
  assert.equal(options.maxOverflowThresholdSec, 0);
  assert.equal(options.segments[0].finalAudioDuration, 1.008);
  });

test("Generate Voice measures cached files, preserves subtitle text on reload, holds unsafe takes and cancels without saving", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const http = require("node:http");
  const express = require("express");
  const audioRoutes = require("../routes/audioRoutes");
  const { uploadsDir } = require("../utils/pathUtils");
  const { readEpisodeMetadataAsync } = require("../services/episodeService");

  const makeWav = (durSec) => {
    const sr = 24000;
    const count = Math.floor(sr * durSec);
    const buf = Buffer.alloc(44 + count * 2);
    buf.write("RIFF", 0); buf.writeUInt32LE(36 + count * 2, 4); buf.write("WAVE", 8);
    buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write("data", 36); buf.writeUInt32LE(count * 2, 40);
    return buf;
  };

  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use("/api", audioRoutes);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const seriesId = `series_generate_slots_${Date.now()}`;
  const seriesDir = path.join(uploadsDir, "projects", seriesId);
  const epAudioDir = path.join(seriesDir, "episodes", "ep_1", "audio");
  fs.mkdirSync(epAudioDir, { recursive: true });
  t.after(() => {
    server.close();
    fs.rmSync(seriesDir, { recursive: true, force: true });
  });

  const { writeAudioProvenance } = require("../services/ttsService");
  const { withSpokenTake } = require("../routes/audio/fitEpisodeVoiceSlots");
  const { activeBatchStages } = require("../routes/audio/audioHelpers");
  const { cancelEpisodeVoice } = require("../routes/audio/generateEpisodeVoice");
  const episodeId = "ep_1";
  const dataPath = path.join(seriesDir, "episodes", episodeId, "episode-data.json");
  fs.writeFileSync(path.join(seriesDir, "series.json"), JSON.stringify({ id: seriesId, episodes: [{ id: episodeId, episodeNumber: 1 }] }));
  const segments = [18, 19].map((id, i) => {
    const audioFile = "seg_" + id + ".wav";
    const audioPath = path.join(epAudioDir, audioFile);
    const voiceId = i ? "km-KH-PisethNeural" : "km-KH-SreymomNeural";
    const text = i ? "បាទ" : "ខ្ញុំទៅ";
    fs.writeFileSync(audioPath, makeWav(i ? 0.75 : 1.13));
    const meta = writeAudioProvenance(audioPath, { text, voiceId, appliedSpeed: 1 });
    const seg = { id, audioFile, audioPath, audioUrl: "/uploads/projects/" + seriesId + "/episodes/ep_1/audio/" + audioFile,
      voiceId, startSec: i, endSec: i + 1, audioStartSec: i + 0.1, trackRow: 1, audioDurationSec: 0.1,
      khmerText: text, textHash: meta.textHash, ttsStatus: "ready", manualTextOverridden: Boolean(i) };
    return i ? seg : withSpokenTake({ ...seg, khmerText: "ខ្ញុំទៅហើយ" }, seg);
  });
  fs.writeFileSync(dataPath, JSON.stringify({ id: episodeId, scriptData: { segments, updatedAt: 1 } }));
  const request = async () => {
    const res = await fetch("http://127.0.0.1:" + port + "/api/generate-audio", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seriesId, episodeId, segments, fitScriptSlots: true, disableAiAutoShorten: true }),
    });
    return { status: res.status, data: await res.json() };
  };
  const { data } = await request();
  assert.equal(data.success, true, data.error || data.summaryMessage);
  assert.ok(data.fullAudioUrl.includes("slotVerified=1"));
  assert.ok(fs.existsSync(data.fullAudioPath));
  assert.ok(data.segments[0].speed >= 1.12 && data.segments[0].speed <= 1.25);
  for (const [i, seg] of data.segments.entries()) {
    assert.equal(seg.audioStartSec, i);
    assert.ok(seg.audioEndSec <= i + 1);
    assert.equal(seg.trackRow, 0);
    assert.equal(seg.voiceId, segments[i].voiceId);
  }
  const reloaded = await readEpisodeMetadataAsync(seriesId, episodeId);
  assert.equal(reloaded.scriptData.segments[0].khmerText, "ខ្ញុំទៅហើយ");
  assert.equal(reloaded.scriptData.segments[0].autoFitSpokenText, "ខ្ញុំទៅ");
  assert.equal(reloaded.scriptData.segments[0].ttsStatus, "ready");
  assert.equal(reloaded.scriptData.autoFitted, true);
  const prior = fs.readFileSync(dataPath, "utf8");
  const running = request();
  const key = seriesId + ":" + episodeId;
  for (let i = 0; i < 200 && !activeBatchStages.has(key); i++) await new Promise(r => setTimeout(r, 5));
  cancelEpisodeVoice(key);
  assert.equal((await running).status, 499);
  assert.equal(fs.readFileSync(dataPath, "utf8"), prior);
  const long = segments[0];
  fs.writeFileSync(long.audioPath, makeWav(1.8));
  writeAudioProvenance(long.audioPath, { text: long.autoFitSpokenText, voiceId: long.voiceId });
  const review = (await request()).data;
  assert.equal(review.reviewNeeded, true);
  assert.equal(review.validCount, 1);
  assert.equal(review.fullAudioUrl, null);
  assert.equal(review.segments[0].slotPlacementBlocked, true);
  assert.equal(review.segments[1].slotPlacementBlocked, false);
  assert.equal(review.segments[1].audioStartSec, 1);
  assert.equal(review.segments[1].trackRow, 0);
  const held = await readEpisodeMetadataAsync(seriesId, episodeId);
  assert.equal(held.fullAudioUrl, null);
  assert.equal(held.audioGenerated, false);

  // Stage 9 must not trust the duration reported by synthesis or stretch the script in all-steps mode.
  const { generateSegmentTTS } = require("../services/pipeline/stages/stage9_generateSegmentTTS");
  const allSteps = await generateSegmentTTS({
    seriesId, episodeId, audioDir: epAudioDir, cacheDirOverride: path.join(seriesDir, "cache"),
    fitScriptSlots: true, forceRegen: true, autoShortenOverflow: false,
    segments: segments.map(({ id, voiceId, startSec, endSec, khmerText }) =>
      ({ id, voiceId, startSec, endSec, khmerText, duration: endSec - startSec, speakerStatus: "verified" })),
    generateSingleFn: async seg => {
      const audioFile = "stage9_" + seg.id + ".wav";
      const audioPath = path.join(epAudioDir, audioFile);
      fs.writeFileSync(audioPath, makeWav(seg.id === 18 ? 1.75 : 0.8));
      return { ...seg, audioPath, audioFile, audioDurationSec: 0.5, actualVoiceId: seg.voiceId };
    },
  });
  assert.equal(allSteps.ttsReport.isComplete, false);
  assert.deepEqual(allSteps.ttsReport.reviewCues.map(c => c.id), [18]);
  assert.equal(allSteps.segmentsWithAudio[0].endSec, 1);
  assert.equal(allSteps.segmentsWithAudio[1].audioStartSec, 1);
  assert.equal(allSteps.segmentsWithAudio[1].trackRow, 0);
});
