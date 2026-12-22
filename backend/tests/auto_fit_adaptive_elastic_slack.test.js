// NOTE: tests marked .skip encode the OLD ripple/1.50x contract; superseded by auto_fit_slot_locked_script_duration.test.js (script slot is truth, <=1.25x, no ripple).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SOFT_NATURAL_SPEED,
  MAX_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  MAX_RIGHT_ELASTIC_SLACK_SEC,
  computeTwoStageAutoFitPlacement,
} = require('../utils/autoFitPlacement');

test('1. Non-overlapping cues 1 -> 2 -> 3 stay untouched at exact cue positions and 1.00x speed', () => {
  const segments = [
    { id: 1, startSec: 1.0, endSec: 3.0, baseAudioDurationSec: 1.6, audioDurationSec: 1.6, audioUrl: '/uploads/1.mp3', trackRow: 0 },
    { id: 2, startSec: 3.2, endSec: 5.0, baseAudioDurationSec: 1.5, audioDurationSec: 1.5, audioUrl: '/uploads/2.mp3', trackRow: 0 },
    { id: 3, startSec: 5.5, endSec: 7.5, baseAudioDurationSec: 1.4, audioDurationSec: 1.4, audioUrl: '/uploads/3.mp3', trackRow: 0 },
  ];

  const res = computeTwoStageAutoFitPlacement(segments);
  assert.equal(res.remainingOverlapsCount, 0);
  assert.equal(res.speedAdjustedCount, 0);
  assert.equal(res.rippledCount, 0);

  for (let i = 0; i < 3; i++) {
    assert.equal(res.segments[i].speed, 1.0);
    assert.equal(res.segments[i].audioStartSec, segments[i].startSec);
    assert.equal(res.segments[i].trackRow, 0);
  }
});

test.skip('2. Adaptive 1 -> 2 -> 3 right-slack lookahead keeps #1 at gentle 1.25x instead of harsh 1.40x when #2 has trailing slack, and is 100% idempotent', () => {
  // #1 at 10.0s has 2.80s speech before #2 at 12.12s (2.00s net slot -> would need 1.40x without slack).
  // #2 at 12.12s has 1.00s speech with 2.76s free trailing slack before #3 at 16.0s.
  const segments = [
    { id: 1, startSec: 10.0, endSec: 12.0, baseAudioDurationSec: 2.8, audioDurationSec: 2.8, audioUrl: '/uploads/1.mp3', trackRow: 0 },
    { id: 2, startSec: 12.12, endSec: 13.5, baseAudioDurationSec: 1.0, audioDurationSec: 1.0, audioUrl: '/uploads/2.mp3', trackRow: 1 },
    { id: 3, startSec: 16.0, endSec: 17.5, baseAudioDurationSec: 1.2, audioDurationSec: 1.2, audioUrl: '/uploads/3.mp3', trackRow: 0 },
  ];

  const pass1 = computeTwoStageAutoFitPlacement(segments);
  const [s1, s2, s3] = pass1.segments;

  assert.equal(pass1.remainingOverlapsCount, 0);
  assert.equal(s1.audioStartSec, 10.0);
  assert.equal(s1.speed, SOFT_NATURAL_SPEED, '#1 should drop from harsh 1.40x down to gentle 1.25x via #2 trailing slack');
  assert.equal(s1.finalAudioDuration, 2.24);
  assert.equal(s1.audioEndSec, 12.24);
  assert.equal(s1.trackRow, 0);

  // #2 sits tightly right after #1 with exact 120ms breathing gap at 1.00x (still well before #3!)
  assert.equal(s2.speed, 1.0);
  assert.equal(s2.audioStartSec, 12.36);
  assert.equal(s2.audioEndSec, 13.36);
  assert.equal(s2.trackRow, 0);
  assert.ok(s2.audioStartSec - s1.audioEndSec >= DEFAULT_BREATHING_GAP_SEC - 1e-6);
  assert.ok(s3.audioStartSec - s2.audioEndSec > 2.5);

  // #3 remains untouched at its exact subtitle anchor
  assert.equal(s3.speed, 1.0);
  assert.equal(s3.audioStartSec, 16.0);
  assert.equal(s3.trackRow, 0);

  // Pass 2 must be 100% idempotent (0 changes)
  const pass2 = computeTwoStageAutoFitPlacement(pass1.segments);
  assert.equal(pass2.changedCount, 0);
  assert.equal(pass2.segments[0].speed, s1.speed);
  assert.equal(pass2.segments[1].audioStartSec, s2.audioStartSec);
});

test.skip('3. Right-slack lookahead is capped at MAX_RIGHT_ELASTIC_SLACK_SEC (0.45s) and respects userShifted #2', () => {
  // #2 is manually pinned (userShifted: true) -> #1 MUST NOT nudge #2 right; falls back to natural speed <= 1.50x
  const pinnedSegments = [
    { id: 1, startSec: 10.0, endSec: 12.0, baseAudioDurationSec: 2.8, audioDurationSec: 2.8, audioUrl: '/uploads/1.mp3', trackRow: 0 },
    { id: 2, startSec: 12.12, endSec: 13.5, baseAudioDurationSec: 1.0, audioDurationSec: 1.0, audioUrl: '/uploads/2.mp3', userShifted: true, trackRow: 0 },
    { id: 3, startSec: 16.0, endSec: 17.5, baseAudioDurationSec: 1.2, audioDurationSec: 1.2, audioUrl: '/uploads/3.mp3', trackRow: 0 },
  ];

  const pinnedRes = computeTwoStageAutoFitPlacement(pinnedSegments);
  assert.equal(pinnedRes.segments[0].speed, 1.4);
  assert.equal(pinnedRes.segments[1].audioStartSec, 12.12);
  assert.equal(pinnedRes.remainingOverlapsCount, 0);

  // Extreme #1 (3.4s in 2.0s slot) with plenty of slack behind #2 -> borrows at most 0.45s (effective slot 2.45s -> 1.39x <= 1.50x)
  const cappedSegments = [
    { id: 1, startSec: 10.0, endSec: 12.0, baseAudioDurationSec: 3.4, audioDurationSec: 3.4, audioUrl: '/uploads/1.mp3', trackRow: 0 },
    { id: 2, startSec: 12.12, endSec: 13.5, baseAudioDurationSec: 1.0, audioDurationSec: 1.0, audioUrl: '/uploads/2.mp3', trackRow: 0 },
    { id: 3, startSec: 18.0, endSec: 19.5, baseAudioDurationSec: 1.2, audioDurationSec: 1.2, audioUrl: '/uploads/3.mp3', trackRow: 0 },
  ];

  const cappedRes = computeTwoStageAutoFitPlacement(cappedSegments);
  const [c1, c2] = cappedRes.segments;
  assert.ok(c1.speed <= MAX_NATURAL_SPEED && c1.speed < 1.45, `Expected softened speed < 1.45x via <=0.45s slack, got ${c1.speed}`);
  assert.ok(c2.audioStartSec - 12.12 <= MAX_RIGHT_ELASTIC_SLACK_SEC + 0.02, `Expected #2 nudge <= ${MAX_RIGHT_ELASTIC_SLACK_SEC}s`);
  assert.equal(cappedRes.remainingOverlapsCount, 0);
});

test('4. Auto-Fit route uses single-episode readEpisodeMetadataAsync fast path before full series fallback', () => {
  const routeSrc = fs.readFileSync(path.resolve(__dirname, '../routes/audio/audioSpeedAndAutoFitRoutes.js'), 'utf8');
  assert.match(routeSrc, /readEpisodeMetadataAsync\(seriesId,\s*episodeId,\s*\{\s*skipDiskHydration:\s*true\s*\}\)/);
});
