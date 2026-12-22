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
