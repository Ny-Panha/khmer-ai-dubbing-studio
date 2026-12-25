'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..');

let autoAlign;
let computeVoiceDragPosition;

before(async () => {
  const opsMod = await import(pathToFileURL(path.join(ROOT, 'frontend/src/utils/timelineOps.js')).href);
  const utilsMod = await import(pathToFileURL(path.join(ROOT, 'frontend/src/utils/timelineUtils.js')).href);
  autoAlign = opsMod.autoAlign;
  computeVoiceDragPosition = utilsMod.computeVoiceDragPosition;
});

describe('Bug 1: Auto-Align Non-Destructive VOICE 1 Pack & Align', () => {
  it('packs clips scattered across VOICE 1 / VOICE 2 / VOICE 3 cleanly onto VOICE 1 (trackRow = 0)', () => {
    const segments = [
      { id: 1, startSec: 1.0, endSec: 3.0, audioStartSec: 1.0, audioEndSec: 3.0, finalAudioDuration: 2.0, trackRow: 0 },
      { id: 2, startSec: 2.5, endSec: 4.5, audioStartSec: 2.5, audioEndSec: 4.5, finalAudioDuration: 2.0, trackRow: 1, userShifted: true },
      { id: 3, startSec: 4.0, endSec: 6.5, audioStartSec: 4.0, audioEndSec: 6.5, finalAudioDuration: 2.5, trackRow: 2, userShifted: true },
      { id: 4, startSec: 10.0, endSec: 12.0, audioStartSec: 10.0, audioEndSec: 12.0, finalAudioDuration: 2.0, trackRow: 1 },
    ];

    const res = autoAlign({ videoClips: [], segments });
    assert.equal(res.applied, true);
    const out = res.state.segments;
    assert.equal(out.length, segments.length, 'count invariant preserved');

    for (const seg of out) {
      assert.equal(seg.trackRow, 0, `clip #${seg.id} must be packed onto VOICE 1`);
      assert.equal(seg.trackId, 'voice-1');
      assert.equal(seg.audioTrimmed, false, `clip #${seg.id} must NEVER be trimmed`);
      assert.equal(seg.userTrimmed, false);
      assert.equal(seg.audioOffset, 0);
      assert.equal(seg.audioOverrun, false);
    }

    // Clip #1 stays at natural start 1.0 -> 3.0
    assert.equal(out[0].audioStartSec, 1.0);
    assert.equal(out[0].audioEndSec, 3.0);
    // Overlaps snap to 10 ms. The next scene keeps its own onset.
    assert.equal(out[1].audioStartSec, 3.01);
    assert.equal(out[1].audioEndSec, 5.01);
    assert.equal(out[2].audioStartSec, 5.02);
    assert.equal(out[2].audioEndSec, 7.52);
    assert.equal(out[3].audioStartSec, 10);
    assert.equal(out[3].audioEndSec, 12);
    assert.deepEqual(out.map(s => [s.startSec, s.endSec]), segments.map(s => [s.startSec, s.endSec]));
    assert.equal(res.report.snappedPairs, 2);

    assert.equal(res.report.packedFromOtherLanesCount, 3);
    assert.deepEqual(res.report.overrunClips, []);
  });

  it('ZERO trimming & preserves full playable duration and custom speed untouched', () => {
    const segments = [
      {
        id: 1,
        startSec: 0.0,
        endSec: 1.5,
        audioStartSec: 0.0,
        audioEndSec: 1.5,
        audioDurationSec: 1.5,
        baseAudioDurationSec: 3.0,
        speed: 1.0,
        appliedSpeed: 1.0,
        audioTrimmed: true,
        userTrimmed: true,
        audioOffset: 0.4,
        audioOverrun: true,
        trackRow: 1,
      },
      {
        id: 2,
        startSec: 2.0,
        endSec: 4.0,
        audioStartSec: 2.0,
        audioEndSec: 4.0,
        baseAudioDurationSec: 3.0,
        speed: 1.5,
        appliedSpeed: 1.5,
        audioFileSpeed: 1.5,
        finalAudioDuration: 2.0,
        trackRow: 0,
      },
    ];

    const res = autoAlign({ videoClips: [], segments });
    assert.equal(res.applied, true);
    const [seg1, seg2] = res.state.segments;

    // Clip #1 restored to full 3.0s at 1.0x speed, starting at 0.0 (never pushed to 0.04)
    assert.equal(seg1.audioStartSec, 0.0);
    assert.equal(seg1.audioEndSec, 3.0);
    assert.equal(seg1.finalAudioDuration, 3.0);
    assert.equal(seg1.speed, 1.0);
    assert.equal(seg1.audioTrimmed, false);
    assert.equal(seg1.userTrimmed, false);
    assert.equal(seg1.audioOffset, 0);
    assert.equal(seg1.audioOverrun, false);
    assert.equal(seg1.trackRow, 0);

    // Clip #2 keeps speed 1.5x and exact 3.0 / 1.5 = 2.0s duration.
    assert.equal(seg2.speed, 1.5);
    assert.equal(seg2.appliedSpeed, 1.5);
    assert.equal(seg2.audioStartSec, 3.01);
    assert.equal(seg2.audioEndSec, 5.01);
    assert.equal(seg2.finalAudioDuration, 2.0);
    assert.equal(seg2.trackRow, 0);

    // Idempotent on second Auto-Align click
    const res2 = autoAlign({ videoClips: [], segments: res.state.segments });
    assert.equal(res2.applied, true);
    assert.equal(res2.report.alignedCount, 0);
    assert.equal(res2.state.segments[0].audioStartSec, 0.0);
    assert.equal(res2.state.segments[1].audioStartSec, 3.01);
  });

  it('uses stable audio start order across lanes without moving missing, muted or subtitle-only rows', () => {
    const segments = [
      { id: 1, startSec: 1, audioStartSec: 40, finalAudioDuration: 0.272, voiceGender: 'female', voiceId: 'F', audioUrl: '/1.mp3' },
      { id: 2, startSec: 2, audioStartSec: 1.012, finalAudioDuration: 1.842, voiceGender: 'male', voiceId: 'M', audioUrl: '/2.mp3', trackRow: 1 },
      { id: 3, startSec: 3, audioStartSec: 1.012, finalAudioDuration: 1.111, voiceGender: 'female', voiceId: 'F', audioUrl: '/3.mp3' },
      { id: 4, startSec: 4, audioStartSec: 4, endSec: 30, muted: true, audioUrl: '/4.mp3' },
      { id: 5, startSec: 5, endSec: 9, skipTts: true, audioUrl: '/5.mp3' },
      { id: 6, startSec: 6, endSec: 10, subtitleOnly: true },
      { id: 7, startSec: 7, endSec: 20, audioUrl: '' },
      { id: 8, startSec: 8, endSec: 22 },
    ];
    const original = structuredClone(segments);
    const { state, report } = autoAlign({ videoClips: [], segments });
    assert.equal(report.totalCount, 3);
    assert.deepEqual(segments, original);
    assert.deepEqual(state.segments.slice(3), original.slice(3));
    const identity = ({ id, voiceGender, voiceId, audioUrl }) => [id, voiceGender, voiceId, audioUrl];
    assert.deepEqual(state.segments.map(identity), original.map(identity));
    const byTime = state.segments.slice(0, 3).sort((a, b) => a.audioStartSec - b.audioStartSec);
    assert.deepEqual(byTime.map(s => [s.id, s.audioStartSec, s.audioEndSec]), [
      [2, 1.012, 2.854], [3, 2.864, 3.975], [1, 40, 40.272],
    ]);
    assert.deepEqual(autoAlign(state).state, state);
  });

  it('keeps 500 dialogue anchors independent, even with recurring short pauses', () => {
    const segments = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1, audioStartSec: (123 + Math.floor(i / 2) * 4000 + (i % 2) * 1167) / 1000, finalAudioDuration: 1.107,
      baseAudioDurationSec: 1.332, speed: 1.2, appliedSpeed: 1.2, trackRow: i % 3,
    }));
    const { state } = autoAlign({ videoClips: [], segments });
    for (let i = 1; i < state.segments.length; i++) {
      const prev = state.segments[i - 1];
      const clip = state.segments[i];
      const gap = Math.round(clip.audioStartSec * 1000) - Math.round(prev.audioEndSec * 1000);
      if (i % 2) {
        assert.equal(gap, 10, 'a 60ms pause snaps');
      } else {
        assert.equal(clip.audioStartSec, segments[i].audioStartSec);
        assert.equal(gap, 1776);
      }
      assert.equal(clip.finalAudioDuration, 1.107);
    }
    assert.equal(autoAlign(state).report.alignedCount, 0);
  });

  it('preserves a 61ms pause and restores original dialogue timing from a previously packed timeline', () => {
    const segments = [
      { id: 1, sourceStartSec: 0, sourceEndSec: 1, startSec: 0, endSec: 1, audioStartSec: 0, audioEndSec: 1, finalAudioDuration: 1 },
      { id: 2, sourceStartSec: 1.061, sourceEndSec: 2.5, startSec: 1.01, endSec: 2.01, audioStartSec: 1.01, audioEndSec: 2.01, finalAudioDuration: 1 },
      { id: 3, sourceStartSec: 172.13, sourceEndSec: 173.83, startSec: 2.02, endSec: 3.536, audioStartSec: 2.02, audioEndSec: 3.536, finalAudioDuration: 1.516 },
    ];
    const { state, report } = autoAlign({ videoClips: [], segments });
    assert.equal(report.snappedPairs, 0);
    assert.deepEqual(state.segments.map(s => [s.startSec, s.endSec, s.audioStartSec, s.audioEndSec]), [
      [0, 1, 0, 1], [1.061, 2.5, 1.061, 2.061], [172.13, 173.83, 172.13, 173.646],
    ]);
    assert.deepEqual(autoAlign(state).state, state);
  });

  it('recovers a stale manual flag on a fully packed track but respects a real manual position and edited script ends', () => {
    const segments = [0, 1.01, 2.02].map((start, i) => ({
      id: i + 1, startSec: start, endSec: start + 1, audioStartSec: start, audioEndSec: start + 1,
      sourceStartSec: i * 5, sourceEndSec: i * 5 + 1.2, finalAudioDuration: 1, userShifted: i === 1,
    }));
    const recovered = autoAlign({ videoClips: [], segments });
    assert.deepEqual(recovered.state.segments.map(s => s.audioStartSec), [0, 5, 10]);
    assert.deepEqual(recovered.report.untouchedClipNumbers, []);
    assert.deepEqual(autoAlign(recovered.state).state, recovered.state);

    const edited = segments.map((s, i) => {
      const start = [0, 5.25, 10][i];
      return { ...s, startSec: start, audioStartSec: start, endSec: start + 1, audioEndSec: start + 1 };
    });
    const normal = autoAlign({ videoClips: [], segments: edited });
    assert.deepEqual(normal.state.segments.map(s => s.audioStartSec), [0, 5.25, 10]);
    assert.deepEqual(normal.state.segments.map(s => s.endSec), [1, 6.25, 11]);
  });

  it('warns when restoring a packed track reduces a large error but cannot get within 100ms', () => {
    const segments = [0, 5, 5.8].map((source, i) => ({
      id: i + 1, startSec: i * 1.01, endSec: i * 1.01 + 1,
      audioStartSec: i * 1.01, audioEndSec: i * 1.01 + 1, finalAudioDuration: 1,
      sourceStartSec: source, sourceEndSec: source + 1,
    }));
    const result = autoAlign({ videoClips: [], segments });
    assert.deepEqual(result.state.segments.map(s => s.audioStartSec), [0, 5, 6.01]);
    assert.deepEqual(result.report.timingReviewClipNumbers, [3]);
    assert.deepEqual(autoAlign(result.state).state, result.state);
  });

  it('rejects a partial recovery if a retained group would cross an earlier restored clip', () => {
    const segments = [0, 1.3, 2.37, 3.05].map((source, i) => ({
      id: i + 1, startSec: i * 1.01, endSec: i * 1.01 + 1,
      audioStartSec: i * 1.01, audioEndSec: i * 1.01 + 1, finalAudioDuration: 1,
      sourceStartSec: source, sourceEndSec: source + 1,
    }));
    const state = { videoClips: [], segments };
    const result = autoAlign(state);
    assert.equal(result.applied, false);
    assert.match(result.reason, /#2.*#3/);
    assert.deepEqual(result.state, state);
  });

  it('refits an overlapping Auto-Fit file to the next onset without changing manual speeds or later scenes', () => {
    const segments = [
      { id: 1, startSec: 1, endSec: 2.01, audioStartSec: 1, finalAudioDuration: 1.1,
        audioFileDurationSec: 1.1, audioFileSpeed: 1.1, appliedSpeed: 1.1, autoFitted: true },
      { id: 2, startSec: 2.01, endSec: 3, audioStartSec: 2.01, finalAudioDuration: 1.1, speed: 1.1,
        audioFileDurationSec: 1.1, audioFileSpeed: 1.1, autoFitted: true, userCustomSpeed: true },
      { id: 3, startSec: 3, audioStartSec: 3, finalAudioDuration: 2 },
      { id: 4, startSec: 12, audioStartSec: 12, finalAudioDuration: 1 },
    ];
    const { state, report } = autoAlign({ videoClips: [], segments });
    const [first, second, third, fourth] = state.segments;
    assert.deepEqual(report.refittedClipNumbers, [1]);
    assert.equal(first.audioFileSpeed, 1.1);
    assert.equal(first.audioEndSec, 2);
    assert.equal(second.audioStartSec, 2.01);
    assert.equal(second.speed, 1.1);
    assert.equal(third.audioStartSec, 3.12);
    assert.equal(fourth.audioStartSec, 12);
    assert.deepEqual(autoAlign(state).state, state);
  });

  it('keeps the original timeline if an unfit voice would ripple a timed onset over 100ms late', () => {
    const state = { videoClips: [], segments: [
      { id: 8, sourceStartSec: 0, startSec: 0, audioStartSec: 0, finalAudioDuration: 1.3, audioUrl: '/8.mp3' },
      { id: 9, sourceStartSec: 1, startSec: 1, audioStartSec: 1, finalAudioDuration: 1, audioUrl: '/9.mp3' },
    ] };
    const original = structuredClone(state);
    const result = autoAlign(state);
    assert.equal(result.applied, false);
    assert.match(result.reason, /#8.*#9/);
    assert.deepEqual(result.state, original);
    assert.deepEqual(state, original);
  });

  it('keeps an impossible group intact and still corrects near pairs before and after it', () => {
    const segments = [0, 1.04, 5, 6, 6.2, 7.2, 12, 13.04].map((start, i) => ({
      id: i + 1, sourceStartSec: start, startSec: start, endSec: start + 1,
      audioStartSec: start, finalAudioDuration: 1, audioUrl: '/' + i + '.mp3',
    }));
    const result = autoAlign({ videoClips: [], segments });
    assert.equal(result.applied, true);
    assert.deepEqual(result.report.untouchedClipNumbers, [3, 4, 5, 6]);
    assert.equal(result.report.snappedPairs, 2);
    assert.deepEqual(result.state.segments.slice(2, 6), segments.slice(2, 6));
    assert.equal(result.state.segments[1].audioStartSec, 1.01);
    assert.equal(result.state.segments[7].audioStartSec, 13.01);
    assert.deepEqual(autoAlign(result.state).state, result.state);
  });

  it('useClipOperations toast reports clean VOICE 1 alignment without overrun shortened wording', () => {
    const code = fs.readFileSync(
      path.join(ROOT, 'frontend/src/hooks/useClipOperations.js'),
      'utf8'
    );
    assert.ok(code.includes('onto VOICE 1'), 'toast must mention VOICE 1 packing');
    assert.equal(
      code.includes('overrun shortened'),
      false,
      'Auto-Align toast must NOT mention overrun shortened'
    );
  });
});

describe('Bug 2: Snap ON Deadzone, Strict No-Overlap & Playhead Safety', () => {
  it('deadzone / click guard prevents snap on simple clicks or jitter (|deltaX| < 3px)', () => {
    const segs = [
      { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
      { id: 2, audioStartSec: 8.06, audioEndSec: 10.06, trackRow: 0 },
    ];
    const rows = [0, 0];

    // Tiny 2px horizontal jitter must NOT trigger magnetic snap
    const jitterSameLane = computeVoiceDragPosition({
      origStart: 8.06,
      origEnd: 10.06,
      proposedStart: 8.04,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segs,
      segmentRows: rows,
      snappingEnabled: true,
      shiftKey: false,
      pps: 45,
      currentLiveTime: 8.06,
      deltaX: -2,
      hasMovedHorizontally: false,
    });
    assert.equal(jitterSameLane.snapTime, null, 'must NOT snap inside <3px deadzone');
    assert.equal(jitterSameLane.newStart, 8.06, 'position must stay locked to origStart inside deadzone');

    // Pure vertical lane drag (deltaX = 1px, hasMovedHorizontally = false) must NOT snap sideways
    const verticalCrossLane = computeVoiceDragPosition({
      origStart: 8.06,
      origEnd: 10.06,
      proposedStart: 8.08,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: [
        { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
        { id: 2, audioStartSec: 8.06, audioEndSec: 10.06, trackRow: 1 },
      ],
      segmentRows: [0, 1],
      snappingEnabled: true,
      shiftKey: false,
      pps: 45,
      deltaX: 1,
      hasMovedHorizontally: false,
    });
    assert.equal(verticalCrossLane.snapTime, null, 'vertical-only cross-lane drag must NOT snap horizontally');
    assert.equal(verticalCrossLane.newStart, 8.06);
  });

  it('same-lane drag snaps flush to prevClip.end when dragging left, never pulls backwards when dragging right away', () => {
    const segs = [
      { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
      { id: 2, audioStartSec: 8.25, audioEndSec: 10.25, trackRow: 0 },
    ];
    const rows = [0, 0];

    // Dragging LEFT toward prevClip [5.0, 8.0] snaps cleanly to 8.0 (never < 8.0)
    const dragLeft = computeVoiceDragPosition({
      origStart: 8.25,
      origEnd: 10.25,
      proposedStart: 8.08,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segs,
      segmentRows: rows,
      snappingEnabled: true,
      pps: 45,
      deltaX: -8,
      hasMovedHorizontally: true,
    });
    assert.equal(dragLeft.newStart, 8.0);
    assert.equal(dragLeft.snapTime, 8.0);

    // Dragging RIGHT away from an adjacent clip [5.0, 8.0] must NOT yank backwards to 8.0
    const segsAdjacent = [
      { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
      { id: 2, audioStartSec: 8.04, audioEndSec: 10.04, trackRow: 0 },
    ];
    const dragRightAway = computeVoiceDragPosition({
      origStart: 8.04,
      origEnd: 10.04,
      proposedStart: 8.15,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segsAdjacent,
      segmentRows: rows,
      snappingEnabled: true,
      pps: 45,
      deltaX: 5,
      hasMovedHorizontally: true,
    });
    assert.equal(dragRightAway.snapTime, null, 'must not stick/yank backwards to prevClip.end when dragging right');
    assert.equal(dragRightAway.newStart, 8.15);
  });

  it('same-lane drag right toward nextClip rejects snap if nextClip.start - clipDur < prevBound (no backward overlap)', () => {
    // Tight slot: prevClip [5.0, 8.0], dragged clip #2 dur = 2.0s, nextClip starts at 9.8 (gap = 1.8s < 2.0s)
    const segs = [
      { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
      { id: 2, audioStartSec: 8.0, audioEndSec: 10.0, trackRow: 0 },
      { id: 3, audioStartSec: 9.8, audioEndSec: 12.0, trackRow: 0 },
    ];
    const rows = [0, 0, 0];

    const res = computeVoiceDragPosition({
      origStart: 8.0,
      origEnd: 10.0,
      proposedStart: 8.08,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segs,
      segmentRows: rows,
      snappingEnabled: true,
      pps: 45,
      deltaX: 4,
      hasMovedHorizontally: true,
    });

    assert.ok(res.newStart >= 8.0, `newStart (${res.newStart}) must NEVER jump backwards past prevBound (8.0)`);
    assert.equal(res.newEnd - res.newStart, 2.0, 'clip duration must remain intact');
    assert.equal(res.snapTime, null, 'unsafe nextClip snap must be rejected');
  });

  it('cross-lane drag (VOICE 2 -> VOICE 1) rejects backward snap that would overlap prevClip, allows safe gap snap', () => {
    // On VOICE 1: Clip #1 [5.0, 8.0], Clip #2 [8.5, 11.0] (gap is only 0.5s!)
    // Dragged Clip #3 (dur = 2.0s) moves from VOICE 2 -> VOICE 1 near Clip #2's start (8.5)
    // Old buggy code did bestStart = 8.5 - 2.0 = 6.5 -> SLAMMED Clip #3 on top of Clip #1 [5.0, 8.0]!
    const segsTight = [
      { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
      { id: 2, audioStartSec: 8.5, audioEndSec: 11.0, trackRow: 0 },
      { id: 3, audioStartSec: 6.8, audioEndSec: 8.8, trackRow: 1 },
    ];
    const rowsTight = [0, 0, 1];

    const crossTight = computeVoiceDragPosition({
      origStart: 6.8,
      origEnd: 8.8,
      proposedStart: 6.55, // proposedEnd = 8.55, only 0.05s from Clip #2 start (8.5)!
      draggedIndex: 2,
      curRow: 1,
      targetRow: 0,
      scriptSegments: segsTight,
      segmentRows: rowsTight,
      snappingEnabled: true,
      pps: 45,
      deltaX: -11,
      hasMovedHorizontally: true,
    });
    assert.equal(crossTight.snapTime, null, 'cross-lane snap that overlaps prevClip on targetRow MUST be rejected');
    assert.equal(crossTight.hasOverlap, false, 'cross-lane drag MUST clamp out of overlapping region on targetRow');
    assert.equal(crossTight.newStart, 3.0, 'nearest non-overlapping 2.0s slot outside [5.0,8.0] & [8.5,11.0] is [3.0,5.0]');

    // Wide enough gap on VOICE 1: Clip #1 [5.0, 8.0], Clip #2 [11.0, 13.0] (gap = 3.0s >= clipDur 2.0s)
    const segsWide = [
      { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
      { id: 2, audioStartSec: 11.0, audioEndSec: 13.0, trackRow: 0 },
      { id: 3, audioStartSec: 8.5, audioEndSec: 10.5, trackRow: 1 },
    ];
    const rowsWide = [0, 0, 1];

    // Near prevClip.end (8.0) -> snaps cleanly to [8.0, 10.0]
    const crossSnapLeft = computeVoiceDragPosition({
      origStart: 8.5,
      origEnd: 10.5,
      proposedStart: 8.07,
      draggedIndex: 2,
      curRow: 1,
      targetRow: 0,
      scriptSegments: segsWide,
      segmentRows: rowsWide,
      snappingEnabled: true,
      pps: 45,
      deltaX: -19,
      hasMovedHorizontally: true,
    });
    assert.equal(crossSnapLeft.newStart, 8.0);
    assert.equal(crossSnapLeft.newEnd, 10.0);
    assert.equal(crossSnapLeft.snapTime, 8.0);

    // Near nextClip.start (11.0) -> snaps cleanly to [9.0, 11.0] (no overlap with Clip #1 [5.0, 8.0])
    const crossSnapRight = computeVoiceDragPosition({
      origStart: 8.5,
      origEnd: 10.5,
      proposedStart: 8.94, // proposedEnd = 10.94, within threshold of 11.0
      draggedIndex: 2,
      curRow: 1,
      targetRow: 0,
      scriptSegments: segsWide,
      segmentRows: rowsWide,
      snappingEnabled: true,
      pps: 45,
      deltaX: 20,
      hasMovedHorizontally: true,
    });
    assert.equal(crossSnapRight.newStart, 9.0);
    assert.equal(crossSnapRight.newEnd, 11.0);
    assert.equal(crossSnapRight.snapTime, 11.0);
  });

  it('playhead snap only triggers when dragging closer AND non-overlapping on targetRow', () => {
    const segs = [
      { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
      { id: 2, audioStartSec: 10.0, audioEndSec: 12.0, trackRow: 0 },
    ];
    const rows = [0, 0];

    // 1. Playhead at origStart (10.0, set on mousedown) while user drags right -> MUST NOT pull back to 10.0
    const awayFromPlayhead = computeVoiceDragPosition({
      origStart: 10.0,
      origEnd: 12.0,
      proposedStart: 10.10,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segs,
      segmentRows: rows,
      snappingEnabled: true,
      pps: 45,
      currentLiveTime: 10.0,
      deltaX: 5,
      hasMovedHorizontally: true,
    });
    assert.equal(awayFromPlayhead.snapTime, null, 'must NOT snap back to playhead at origStart');
    assert.equal(awayFromPlayhead.newStart, 10.10);

    // 2. Dragging closer to non-overlapping playhead at 9.0 -> snaps cleanly to 9.0
    const towardPlayhead = computeVoiceDragPosition({
      origStart: 10.0,
      origEnd: 12.0,
      proposedStart: 9.06,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segs,
      segmentRows: rows,
      snappingEnabled: true,
      pps: 45,
      currentLiveTime: 9.0,
      deltaX: -42,
      hasMovedHorizontally: true,
    });
    assert.equal(towardPlayhead.newStart, 9.0);
    assert.equal(towardPlayhead.snapTime, 9.0);

    // 3. Playhead inside Clip #1 at 7.5 on cross-lane drag -> snapping [7.5, 9.5] overlaps Clip #1 [5.0, 8.0] -> REJECTED
    const overlappingPlayhead = computeVoiceDragPosition({
      origStart: 10.0,
      origEnd: 12.0,
      proposedStart: 7.55,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: [
        { id: 1, audioStartSec: 5.0, audioEndSec: 8.0, trackRow: 0 },
        { id: 2, audioStartSec: 10.0, audioEndSec: 12.0, trackRow: 1 },
      ],
      segmentRows: [0, 1],
      snappingEnabled: true,
      pps: 45,
      currentLiveTime: 7.5,
      deltaX: -110,
      hasMovedHorizontally: true,
    });
    assert.equal(overlappingPlayhead.snapTime, null, 'must reject playhead snap that overlaps clip on targetRow');
    assert.equal(overlappingPlayhead.hasOverlap, false, 'cross-lane drag over playhead inside Clip #1 MUST clamp out of overlap');
    assert.equal(overlappingPlayhead.newStart, 8.0, 'clamps flush right of Clip #1 [5.0, 8.0]');
  });

  it('invisible-wall fix: audio-less / skipped / muted #60/#61 inside #59 range NEVER block dragging #59 on VOICE 1 (Snap ON & OFF)', () => {
    // Matches Nha's real video case:
    // #58 is a real rendered clip [80.0, 82.0] on VOICE 1
    // #59 is a real rendered clip [86.0, 89.0] on VOICE 1 (with open space [82.0, 86.0] to its left)
    // #60 has NO audio (audio-less / skipTts) inside #59's span [86.4, 87.4]
    // #61 is muted / subtitleOnly inside #59's span [87.6, 88.6]
    const segs = [
      { id: 58, audioStartSec: 80.0, audioEndSec: 82.0, audioUrl: '/uploads/s/e/audio/seg58.mp3', trackRow: 0 },
      { id: 59, audioStartSec: 86.0, audioEndSec: 89.0, audioUrl: '/uploads/s/e/audio/seg59.mp3', trackRow: 0 },
      { id: 60, startSec: 86.4, endSec: 87.4, audioStartSec: 86.4, audioEndSec: 87.4, skipTts: true, trackRow: 0 },
      { id: 61, startSec: 87.6, endSec: 88.6, audioStartSec: 87.6, audioEndSec: 88.6, muted: true, audioUrl: '/uploads/s/e/audio/seg61.mp3', trackRow: 0 },
      { id: 62, startSec: 89.2, endSec: 90.5, audioStartSec: 89.2, audioEndSec: 90.5, subtitleOnly: true, trackRow: 0 },
    ];
    const rows = [0, 0, 0, 0, 0];

    for (const snappingEnabled of [true, false]) {
      // 1. Drag #59 LEFT into open space between #58 and #59 (84.0s) -> must move freely, NOT get stuck!
      const dragLeft = computeVoiceDragPosition({
        origStart: 86.0,
        origEnd: 89.0,
        proposedStart: 84.0,
        draggedIndex: 1,
        curRow: 0,
        targetRow: 0,
        scriptSegments: segs,
        segmentRows: rows,
        snappingEnabled,
        pps: 45,
        deltaX: -90,
        hasMovedHorizontally: true,
      });
      assert.equal(dragLeft.newStart, 84.0, `#59 must drag freely left (snap=${snappingEnabled})`);
      assert.equal(dragLeft.prevBound, 82.0, 'prevBound must come strictly from real rendered clip #58');
      assert.equal(dragLeft.nextBound, Infinity, 'non-rendered #60/#61/#62 must NEVER set nextBound');

      // 2. Drag #59 RIGHT past #60/#61/#62 (91.5s) -> must move freely, NOT get blocked!
      const dragRight = computeVoiceDragPosition({
        origStart: 86.0,
        origEnd: 89.0,
        proposedStart: 91.5,
        draggedIndex: 1,
        curRow: 0,
        targetRow: 0,
        scriptSegments: segs,
        segmentRows: rows,
        snappingEnabled,
        pps: 45,
        deltaX: 247,
        hasMovedHorizontally: true,
      });
      assert.equal(dragRight.newStart, 91.5, `#59 must drag freely right past invisible #60/#61/#62 (snap=${snappingEnabled})`);

      // 3. Drag #59 all the way LEFT into #58 -> stops cleanly at real rendered clip #58's end (82.0s)
      const hitRealClip58 = computeVoiceDragPosition({
        origStart: 86.0,
        origEnd: 89.0,
        proposedStart: 81.0,
        draggedIndex: 1,
        curRow: 0,
        targetRow: 0,
        scriptSegments: segs,
        segmentRows: rows,
        snappingEnabled,
        pps: 45,
        deltaX: -225,
        hasMovedHorizontally: true,
      });
      assert.equal(hitRealClip58.newStart, 82.0, `#59 must stop at real rendered clip #58 (snap=${snappingEnabled})`);
    }
  });

  it('never freezes a clip when two rendered clips already overlap it (inverted prevBound > nextBound - clipDur guard)', () => {
    // #58 [80, 82] rendered, #59 [86, 89] dragged (dur 3.0s)
    // Two rendered clips already overlap #59 on BOTH sides: [85.5, 86.8] and [88.2, 90.0]
    // Naive bounds would invert: prevBound=86.8 > nextBound-clipDur=85.2 -> locking #59 solid!
    const segs = [
      { id: 58, audioStartSec: 80.0, audioEndSec: 82.0, audioUrl: '/uploads/s/e/audio/seg58.mp3', trackRow: 0 },
      { id: 59, audioStartSec: 86.0, audioEndSec: 89.0, audioUrl: '/uploads/s/e/audio/seg59.mp3', trackRow: 0 },
      { id: 60, audioStartSec: 85.5, audioEndSec: 86.8, audioUrl: '/uploads/s/e/audio/seg60.mp3', trackRow: 0 },
      { id: 61, audioStartSec: 88.2, audioEndSec: 90.0, audioUrl: '/uploads/s/e/audio/seg61.mp3', trackRow: 0 },
    ];
    const rows = [0, 0, 0, 0];

    const escapeLeft = computeVoiceDragPosition({
      origStart: 86.0,
      origEnd: 89.0,
      proposedStart: 82.5,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segs,
      segmentRows: rows,
      snappingEnabled: false,
      pps: 45,
      deltaX: -157,
      hasMovedHorizontally: true,
    });
    assert.equal(escapeLeft.newStart, 82.5, 'must allow dragging #59 smoothly away into open gap [82, 85.5]');
    assert.ok(escapeLeft.prevBound <= escapeLeft.nextBound - 3.0, 'bounds must never invert and lock the clip');
  });

  it('TimelineEditor wires horizontal deadzone guard, rendered collision filter, and speed-aware duration', () => {
    const code = fs.readFileSync(
      path.join(ROOT, 'frontend/src/components/timeline/TimelineEditor.jsx'),
      'utf8'
    );
    assert.ok(code.includes('getSegmentTimelineDuration'), 'TimelineEditor must use getSegmentTimelineDuration');
    assert.ok(code.includes('isRenderedVoiceCollisionSegment'), 'TimelineEditor must filter non-rendered clips out of collision checks');
    assert.ok(code.includes('hasMovedHorizontally'), 'TimelineEditor must track horizontal drag deadzone');
    assert.ok(code.includes('deltaX: rawDeltaX'), 'TimelineEditor must forward deltaX to computeVoiceDragPosition');
    assert.ok(code.includes('moveDistX >= 3'), 'TimelineEditor must enforce 3px horizontal drag threshold');
  });
});
