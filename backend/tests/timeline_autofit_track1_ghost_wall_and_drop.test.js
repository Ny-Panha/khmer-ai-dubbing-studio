const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..');

const {
  computeTwoStageAutoFitPlacement,
} = require('../utils/autoFitPlacement');

let timestampUtils;
let timelineUtils;
let timelineOps;

async function loadFrontendModules() {
  if (!timestampUtils) {
    timestampUtils = await import(pathToFileURL(path.join(ROOT, 'frontend/src/utils/timestampUtils.js')).href);
  }
  if (!timelineUtils) {
    timelineUtils = await import(pathToFileURL(path.join(ROOT, 'frontend/src/utils/timelineUtils.js')).href);
  }
  if (!timelineOps) {
    timelineOps = await import(pathToFileURL(path.join(ROOT, 'frontend/src/utils/timelineOps.js')).href);
  }
}

describe('1. Ghost collision wall eliminated after Auto-Fit Speed (EP 8 #8/#9)', () => {
  it('computes speed-adjusted effective range for #8 despite stale endSec, audioEndSec, rawAudioDuration, or default speed: 1', async () => {
    await loadFrontendModules();
    const { getSegmentTimelineDuration } = timestampUtils;
    const { resolveVoiceSegmentEffectiveRange } = timelineUtils;

    // Shape A: Auto-Fit shortened #8 from 2.85s -> 1.90s (27.0 -> 28.9), while stale endSec/audioEndSec remained 30.0
    const segStaleEnd = {
      id: 8,
      startSec: 27.0,
      endSec: 30.0,
      audioStartSec: 27.0,
      audioEndSec: 30.0,
      speed: 1.5,
      appliedSpeed: 1.5,
      audioFileSpeed: 1.0,
      baseAudioDurationSec: 2.85,
      rawAudioDurationSec: 2.85,
      naturalAudioDuration: 2.85,
      finalAudioDuration: 1.9,
      waveformDuration: 2.85,
      audioUrl: '/uploads/ep8_seg8.mp3',
      trackRow: 0,
    };
    assert.equal(getSegmentTimelineDuration(segStaleEnd), 1.9);
    assert.deepEqual(resolveVoiceSegmentEffectiveRange(segStaleEnd, 7), { start: 27.0, end: 28.9 });

    // Shape B: Real disk shape where speed stayed default 1 (userCustomSpeed: false) while appliedSpeed was 1.5
    const segDefaultSpeedWithApplied = {
      id: 8,
      startSec: 27.0,
      endSec: 30.0,
      audioStartSec: 27.0,
      audioEndSec: 30.0,
      speed: 1,
      userCustomSpeed: false,
      appliedSpeed: 1.5,
      audioFileSpeed: 1.5,
      naturalAudioDuration: 2.85,
      finalAudioDuration: 1.9,
      audioUrl: '/uploads/ep8_seg8.mp3',
      trackRow: 0,
    };
    assert.equal(getSegmentTimelineDuration(segDefaultSpeedWithApplied), 1.9);
    assert.deepEqual(resolveVoiceSegmentEffectiveRange(segDefaultSpeedWithApplied, 7), { start: 27.0, end: 28.9 });

    // Shape C: Stale un-scaled finalAudioDuration stuck at 2.85 while appliedSpeed is 1.5
    const segStaleFinal = {
      id: 8,
      startSec: 27.0,
      endSec: 30.0,
      audioStartSec: 27.0,
      audioEndSec: 30.0,
      speed: 1.5,
      appliedSpeed: 1.5,
      audioFileSpeed: 1.0,
      baseAudioDurationSec: 2.85,
      finalAudioDuration: 2.85,
      audioUrl: '/uploads/ep8_seg8.mp3',
      trackRow: 0,
    };
    assert.equal(getSegmentTimelineDuration(segStaleFinal), 1.9);
    assert.deepEqual(resolveVoiceSegmentEffectiveRange(segStaleFinal, 7), { start: 27.0, end: 28.9 });

    // Shape D: String speed ('1.5x')
    const segStringSpeed = {
      id: 8,
      startSec: 27.0,
      endSec: 30.0,
      audioStartSec: 27.0,
      speed: '1.5x',
      appliedSpeed: 1.5,
      baseAudioDurationSec: 2.85,
      audioUrl: '/uploads/ep8_seg8.mp3',
      trackRow: 0,
    };
    assert.equal(getSegmentTimelineDuration(segStringSpeed), 1.9);
    assert.deepEqual(resolveVoiceSegmentEffectiveRange(segStringSpeed, 7), { start: 27.0, end: 28.9 });
  });

  it('allows dragging #9 left on Track 1 into the newly freed gap right up to #8 effective end (no ghost wall at 00:30.0)', async () => {
    await loadFrontendModules();
    const { resolveVoiceSegmentEffectiveRange, computeVoiceDragPosition } = timelineUtils;
    const { computeSingleClipAutoFitLocally, moveClip } = timelineOps;

    // EP 8 setup: #8 initially overruns toward #9 (30.0); #9 sits at 30.0-31.2
    const initialSegments = [
      {
        id: 8,
        speaker: 'តួស្រី 1',
        startSec: 27.0,
        endSec: 30.0,
        audioStartSec: 27.0,
        audioEndSec: 30.0,
        baseAudioDurationSec: 2.85,
        rawAudioDurationSec: 2.85,
        naturalAudioDuration: 2.85,
        audioDurationSec: 2.85,
        finalAudioDuration: 2.85,
        waveformDuration: 2.85,
        speed: 1.0,
        appliedSpeed: 1.0,
        audioFileSpeed: 1.0,
        audioUrl: '/uploads/ep8_seg8.mp3',
        trackRow: 0,
      },
      {
        id: 9,
        speaker: 'តួប្រុស 1',
        startSec: 30.0,
        endSec: 31.2,
        audioStartSec: 30.0,
        audioEndSec: 31.2,
        baseAudioDurationSec: 1.2,
        rawAudioDurationSec: 1.2,
        audioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        speed: 1.0,
        appliedSpeed: 1.0,
        audioFileSpeed: 1.0,
        audioUrl: '/uploads/ep8_seg9.mp3',
        trackRow: 0,
      },
    ];

    // Step 1: Run single-clip Auto-Fit on #8 (shortens #8 to fit with breathing gap -> ~28.88..28.90s),
    // and also test a further 1.5x speed fit ending cleanly at 28.90s leaving a 1.1s empty gap before #9 (30.0s).
    const singleFit = computeSingleClipAutoFitLocally(initialSegments, 0, { maxSpeed: 1.5 });
    assert.equal(singleFit.changed, true);
    assert.equal(singleFit.fittedSegment.waveformDuration, undefined, 'Single-clip Auto-Fit clears stale waveformDuration');
    assert.equal(singleFit.fittedSegment.renderedEnd, undefined, 'Single-clip Auto-Fit clears stale renderedEnd');

    // Simulate #8 shortened by Auto-Fit Speed to end at 28.90s (even with stale endSec = 30.0 preserved as subtitle anchor!)
    const postAutoFitSegments = [
      {
        ...singleFit.segments[0],
        startSec: 27.0,
        endSec: 30.0, // Canonical subtitle anchor preserved by Auto-Fit
        audioStartSec: 27.0,
        audioEndSec: 28.9,
        speed: 1.5,
        appliedSpeed: 1.5,
        finalAudioDuration: 1.9,
        audioDurationSec: 1.9,
        audioDuration: 1.9,
        baseAudioDurationSec: 2.85,
        rawAudioDurationSec: 2.85,
        naturalAudioDuration: 2.85,
      },
      singleFit.segments[1],
    ];
    const rows = [0, 0];

    const seg8Range = resolveVoiceSegmentEffectiveRange(postAutoFitSegments[0], 0);
    assert.deepEqual(seg8Range, { start: 27.0, end: 28.9 });

    // Case A: Drag #9 left into the middle of the freed gap (29.30s) with Snap ON and playhead sitting at origStart (30.0s)
    const dragIntoGap = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 29.3,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: postAutoFitSegments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.0, // Playhead auto-seeked to origStart on mousedown must NOT trap #9 at 30.0!
      deltaX: -35,
      hasMovedHorizontally: true,
    });
    assert.equal(dragIntoGap.prevBound, 28.9, 'prevBound must reflect #8 actual effective end (28.9s), never stale 30.0s');
    assert.equal(dragIntoGap.newStart, 29.3, '#9 must move freely into 28.9-30.0 gap without hitting a ghost wall or playhead trap');
    assert.equal(dragIntoGap.snapTime, null);

    // Case B: Drag #9 left near #8 right edge (28.95s) with Snap ON -> soft-snaps flush to 28.90s
    const dragSnapFlush = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 28.95,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: postAutoFitSegments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.0,
      deltaX: -52.5,
      hasMovedHorizontally: true,
    });
    assert.equal(dragSnapFlush.newStart, 28.9, '#9 soft-snaps cleanly to #8 effective end (28.9s)');
    assert.equal(dragSnapFlush.snapTime, 28.9);

    // Case C: Drag #9 aggressively left past #8 (28.0s) -> clamps strictly to #8 effective end 28.9s (not 30.0s)
    const dragPastNeighbor = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 28.0,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: postAutoFitSegments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: false,
      pps: 50,
      currentLiveTime: 30.0,
      deltaX: -100,
      hasMovedHorizontally: true,
    });
    assert.equal(dragPastNeighbor.newStart, 28.9, 'Strict no-overlap clamp stops at #8 actual effective end (28.9s)');

    // Case D: Commit drop via moveClip preserves exact new position & duration
    const committed = moveClip(
      { videoClips: [], segments: postAutoFitSegments },
      { clipId: 9, newStart: dragSnapFlush.newStart, trackRow: 0 }
    );
    assert.equal(committed.applied, true);
    assert.equal(committed.state.segments[1].audioStartSec, 28.9);
    assert.equal(committed.state.segments[1].audioEndSec, 30.1);
    assert.equal(committed.state.segments[1].trackRow, 0);
    assert.equal(committed.state.segments[1].userShifted, true);
  });

  it('syncs speed/duration metadata in instant helpers and respects speed-adjusted untargeted neighbor ends in backend Auto-Fit', async () => {
    await loadFrontendModules();
    const { promoteNonCollidingVoiceClips } = timelineOps;

    const helpersSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/hooks/audio-dubbing/clipSpeedHelpers.js'), 'utf8');
    assert.ok(helpersSrc.includes('rawAudioDur: effectiveDuration') && helpersSrc.includes('originalAudioDuration: effectiveDuration'),
      'buildInstantSpeedPatch must sync rawAudioDur and originalAudioDuration to effectiveDuration');
    assert.ok(helpersSrc.includes('delete nextSeg.renderedEnd;') && helpersSrc.includes('delete nextSeg.renderedDuration;'),
      'applySpeedPatchToSegments and applyGlobalSpeedToSegments must clear stale renderedEnd/renderedDuration');
    assert.ok(helpersSrc.includes('appliedSpeed: nextNumericSpeed,'),
      'applyGlobalSpeedToSegments must sync appliedSpeed');

    // Even if #8 still carries a stale audioEndSec: 30.0 alongside appliedSpeed: 1.5 & finalAudioDuration: 1.9,
    // promoteNonCollidingVoiceClips & backend computeTwoStageAutoFitPlacement must see #8 ending at 28.9 (not 30.0)!
    const staleNeighborSegments = [
      {
        id: 8,
        startSec: 27.0,
        endSec: 30.0,
        audioStartSec: 27.0,
        audioEndSec: 30.0, // stale pre-Auto-Fit end
        speed: 1.5,
        appliedSpeed: 1.5,
        baseAudioDurationSec: 2.85,
        finalAudioDuration: 1.9,
        audioUrl: '/uploads/ep8_seg8.mp3',
        trackRow: 0,
      },
      {
        id: 9,
        startSec: 29.2,
        endSec: 30.4,
        audioStartSec: 29.2,
        audioEndSec: 30.4,
        baseAudioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        audioUrl: '/uploads/ep8_seg9.mp3',
        trackRow: 1,
        userShifted: false,
      },
    ];

    const promoted = promoteNonCollidingVoiceClips(staleNeighborSegments);
    assert.equal(promoted.promotedCount, 1, '#9 at 29.2s must promote to Track 1 because #8 effectively ends at 28.9s');
    assert.equal(promoted.segments[1].trackRow, 0);

    const backendTargeted = computeTwoStageAutoFitPlacement(staleNeighborSegments, {
      targetSet: new Set(['9']),
    });
    assert.equal(backendTargeted.segments[1].trackRow, 0);
    assert.equal(backendTargeted.segments[1].audioStartSec, 29.2, 'Backend targeted Auto-Fit must not push #9 past stale 30.0s');
  });
});

describe('2. Track 2 -> Track 1 drop & round-trip without snap-back to 00:30.0', () => {
  it('preserves dropped position when dragging #9 from Track 2 up to Track 1 into the free gap next to #8', async () => {
    await loadFrontendModules();
    const { resolveVoiceSegmentEffectiveRange, computeVoiceDragPosition } = timelineUtils;
    const { moveClip } = timelineOps;

    // #8 shortened by Auto-Fit to [27.0, 28.9]; #9 currently parked on Track 2 at [30.0, 31.2]; #10 on Track 1 at [31.5, 33.0]
    const segments = [
      {
        id: 8,
        startSec: 27.0,
        endSec: 30.0,
        audioStartSec: 27.0,
        audioEndSec: 28.9,
        speed: 1.5,
        appliedSpeed: 1.5,
        baseAudioDurationSec: 2.85,
        finalAudioDuration: 1.9,
        audioUrl: '/uploads/ep8_seg8.mp3',
        trackRow: 0,
      },
      {
        id: 9,
        startSec: 30.0,
        endSec: 31.2,
        audioStartSec: 30.0,
        audioEndSec: 31.2,
        baseAudioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        audioUrl: '/uploads/ep8_seg9.mp3',
        trackRow: 1,
        userShifted: true,
      },
      {
        id: 10,
        startSec: 31.5,
        endSec: 33.0,
        audioStartSec: 31.5,
        audioEndSec: 33.0,
        baseAudioDurationSec: 1.5,
        finalAudioDuration: 1.5,
        audioUrl: '/uploads/ep8_seg10.mp3',
        trackRow: 0,
      },
    ];
    const rows = [0, 1, 0];

    // Subcase A: Drop #9 from Track 2 -> Track 1 at 29.25s (free gap, outside snap threshold, Snap ON)
    const dropFree = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 29.25,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: segments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.0,
      deltaX: -37.5,
      hasMovedHorizontally: true,
    });
    assert.equal(dropFree.newStart, 29.25, 'Track 2 -> Track 1 drop in free gap preserves exact dropped timestamp');
    assert.equal(dropFree.snapTime, null);

    const movedFree = moveClip({ videoClips: [], segments }, { clipId: 9, newStart: dropFree.newStart, trackRow: 0 });
    assert.equal(movedFree.applied, true);
    assert.equal(movedFree.state.segments[1].trackRow, 0);
    assert.equal(movedFree.state.segments[1].audioStartSec, 29.25);
    assert.equal(movedFree.state.segments[1].audioEndSec, 30.45);
    assert.equal(movedFree.state.segments[1].userShifted, true);

    // Subcase B: Drop #9 from Track 2 -> Track 1 at 28.96s (within snap window of #8 end 28.9s, Snap ON) -> soft-snaps to 28.9s
    const dropSoftSnap = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 28.96,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: segments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.0,
      deltaX: -52,
      hasMovedHorizontally: true,
    });
    assert.equal(dropSoftSnap.newStart, 28.9, 'Snap ON soft-snaps Track 2 -> Track 1 drop to #8 actual effective end (28.9s)');
    assert.equal(dropSoftSnap.snapTime, 28.9);

    // Subcase C: Drop #9 with Snap OFF at 28.96s -> stays at exact 28.96s
    const dropSnapOff = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 28.96,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: segments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: false,
      pps: 50,
      currentLiveTime: 30.0,
      deltaX: -52,
      hasMovedHorizontally: true,
    });
    assert.equal(dropSnapOff.newStart, 28.96);

    // Subcase D: #9 was first parked on Track 2 at 29.10s, then dragged straight UP to Track 1 (vertical-only)
    const parkedOnTrack2 = segments.map((s, idx) => (idx === 1 ? { ...s, audioStartSec: 29.1, audioEndSec: 30.3 } : s));
    const verticalPromote = computeVoiceDragPosition({
      origStart: 29.1,
      origEnd: 30.3,
      proposedStart: 29.1,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: parkedOnTrack2,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 29.1,
      deltaX: 0,
      hasMovedHorizontally: false,
    });
    assert.equal(verticalPromote.newStart, 29.1, 'Vertical-only Track 2 -> Track 1 promotion keeps 29.1s without bouncing to 30.0s');
    const promotedMove = moveClip({ videoClips: [], segments: parkedOnTrack2 }, { clipId: 9, newStart: verticalPromote.newStart, trackRow: 0 });
    assert.equal(promotedMove.state.segments[1].audioStartSec, 29.1);
    assert.equal(promotedMove.state.segments[1].trackRow, 0);
  });

  it('supports Track 1 -> Track 2 -> left -> Track 1 round-trip in one drag gesture without snapping back to 00:30.0', async () => {
    await loadFrontendModules();
    const { resolveVoiceSegmentEffectiveRange, computeVoiceDragPosition } = timelineUtils;
    const { moveClip } = timelineOps;

    const segments = [
      {
        id: 8,
        startSec: 27.0,
        endSec: 30.0,
        audioStartSec: 27.0,
        audioEndSec: 30.0, // Even if stale audioEndSec wasn't updated yet!
        speed: 1,
        userCustomSpeed: false,
        appliedSpeed: 1.5,
        audioFileSpeed: 1.5,
        naturalAudioDuration: 2.85,
        finalAudioDuration: 1.9,
        audioUrl: '/uploads/ep8_seg8.mp3',
        trackRow: 0,
      },
      {
        id: 9,
        startSec: 30.0,
        endSec: 31.2,
        audioStartSec: 30.0,
        audioEndSec: 31.2,
        speed: 1.25,
        appliedSpeed: 1.25,
        audioFileSpeed: 1.0,
        baseAudioDurationSec: 1.5,
        finalAudioDuration: 1.2,
        audioUrl: '/uploads/ep8_seg9.mp3',
        trackRow: 0,
      },
    ];
    const rows = [0, 0];

    // Step 1: Drag #9 down to Track 2 and left to 29.15s
    const onTrack2 = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 29.15,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 1,
      scriptSegments: segments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.0,
      deltaX: -42.5,
      hasMovedHorizontally: true,
    });
    assert.equal(onTrack2.newStart, 29.15);

    // Step 2: Lift #9 back up to Track 1 at 29.15s in the same gesture
    const backOnTrack1 = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 29.15,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: segments,
      segmentRows: rows,
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.0,
      deltaX: -42.5,
      hasMovedHorizontally: true,
    });
    assert.equal(backOnTrack1.prevBound, 28.9);
    assert.equal(backOnTrack1.newStart, 29.15, 'Returning from Track 2 to Track 1 must stay at 29.15s, never snap back to 30.0s');

    // Step 3: Commit drop — moveClip must also preserve #9's speed-adjusted duration (1.2s, not un-scaled 1.5s)
    const committed = moveClip({ videoClips: [], segments }, { clipId: 9, newStart: backOnTrack1.newStart, trackRow: 0 });
    assert.equal(committed.applied, true);
    assert.equal(committed.state.segments[1].audioStartSec, 29.15);
    assert.equal(committed.state.segments[1].audioEndSec, 30.35);
    assert.equal(committed.state.segments[1].finalAudioDuration, 1.2);
    assert.equal(committed.state.segments[1].trackRow, 0);
  });
});

describe('3. Wiring & runtime sync audits (React 18 Auto-Fit sync, live refs, cross-lane drop)', () => {
  it('TimelineEditor uses resolveVoiceSegmentEffectiveRange, live refs, and raw pointer deltaX on cross-lane mouseup', () => {
    const editorSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/timeline/TimelineEditor.jsx'), 'utf8');
    assert.ok(editorSrc.includes('resolveVoiceSegmentEffectiveRange'), 'TimelineEditor must use resolveVoiceSegmentEffectiveRange');
    assert.ok(editorSrc.includes('segmentRowsRef.current = segmentRows;'), 'TimelineEditor must keep segmentRowsRef synced');
    assert.ok(editorSrc.includes('const latestDropSegments = scriptSegmentsRef.current || scriptSegments;'), 'handleMouseUp must read latest scriptSegmentsRef');
    assert.ok(editorSrc.includes('const rawDropProposedStart = dropHasMovedHorizontally'), 'Cross-lane mouseup must recompute rawDropProposedStart from live pointer deltaX');
  });

  it('TimelineTracksCanvas shares true rendered extent across voice clips and guards stale un-scaled finalAudioDuration', () => {
    const canvasSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8');
    const extentMatches = canvasSrc.match(/resolveRenderedVoiceDuration\(/g) || [];
    assert.ok(extentMatches.length >= 2, 'Both MemoVoiceSegmentItem and internalSegmentRows must use the shared true-duration resolver');
    assert.ok(!canvasSrc.includes('Math.min(slotSpan, rawAudioExtent)'), 'Overrun audio must not be clamped to the subtitle slot');
    assert.ok(canvasSrc.includes('baseCandidatesForGuard'), 'resolveVoiceAudioExtent must guard against stale un-scaled finalAudioDuration');
  });

  it('useSeriesManager patchEpisodeInSeries computes patchedTargetEp synchronously before setSeriesList (React 18 batching safety)', () => {
    const managerSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/hooks/useSeriesManager.js'), 'utf8');
    const fnStart = managerSrc.indexOf('const patchEpisodeInSeries = useCallback(');
    const fnEnd = managerSrc.indexOf('const refreshEpisodeFromServer = useCallback(', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const fnBody = managerSrc.slice(fnStart, fnEnd);

    const buildPos = fnBody.indexOf('const patchedTargetEp = prevTargetEp ? buildPatchedEpisode(prevTargetEp) : null;');
    const setPos = fnBody.indexOf('setSeriesList(');
    const syncPos = fnBody.indexOf('syncActiveWorkspaceIfNeeded(');
    assert.ok(buildPos > 0 && setPos > buildPos && syncPos > setPos,
      'patchEpisodeInSeries must compute patchedTargetEp synchronously before setSeriesList so batch 3. Auto-Fit Speed immediately syncs active workspace');
  });

  it('useClipSpeedAndAutoFit handleAutoFitSegment preserves concurrent user drags when async Auto-Fit API resolves', async () => {
    const hookSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js'), 'utf8');
    assert.ok(hookSrc.includes('mergeSingleClipAutoFitResponse('), 'handleAutoFitSegment must guard against overwriting concurrent user drags');
    assert.ok(hookSrc.includes('resolveAutoFitTotalDuration('), 'handleAutoFitSegment must compute and pass totalDuration to computeSingleClipAutoFitLocally');
    assert.ok(hookSrc.includes('totalDuration,'), 'handleAutoFitSegment must forward totalDuration into single-clip Auto-Fit');
    assert.ok(hookSrc.includes("operation: 'update_segments'"), 'handleAutoFitSegment must re-persist merged segments to disk when concurrent edits occurred');

    const { wasSegmentModifiedSinceSnapshot, mergeSingleClipAutoFitResponse } = await import(
      pathToFileURL(path.join(ROOT, 'frontend/src/hooks/audio-dubbing/autoFitMergeHelpers.js')).href
    );
    const snap = { id: 2, audioStartSec: 12, muted: false, speed: 1, khmer: 'ដើម' };
    assert.equal(wasSegmentModifiedSinceSnapshot({ ...snap, muted: true }, snap), true, 'must detect concurrent mute toggles');
    assert.equal(wasSegmentModifiedSinceSnapshot({ ...snap, speed: 1.2 }, snap), true, 'must detect concurrent speed edits');
    assert.equal(wasSegmentModifiedSinceSnapshot({ ...snap, khmer: 'ថ្មី' }, snap), true, 'must detect concurrent Khmer text edits');
    const merged = mergeSingleClipAutoFitResponse({
      latestScript: { updatedAt: 200, segments: [{ id: 1, speed: 1.25 }, { ...snap, audioStartSec: 13.5 }] },
      updatedAt: 100,
      localSegments: [{ id: 1, speed: 1.25 }, snap],
      responseSegments: [{ id: 1, speed: 1.25, audioEndSec: 11.8 }, { ...snap, audioStartSec: 12 }],
      targetSeg: { id: 1 },
      segIdx: 0,
      fallbackFittedSegment: { id: 1, speed: 1.25 },
    });
    assert.equal(merged.hasConcurrentEdit, true);
    assert.equal(merged.needsRepersist, true);
    assert.equal(merged.mergedSegments[1].audioStartSec, 13.5, 'must preserve concurrent user drag positions on sibling clips');
  });
});

describe('4. Pre-commit review regression fixes (disk race, Auto-Align, cross-lane clamp, jitter guard)', () => {
  it('targeted persistAutoFitSegmentsLocked preserves concurrent sibling drag/mute/speed/text edits on disk and promotes safe Track 2 clip', async () => {
    const { persistAutoFitSegmentsLocked } = require('../routes/audio/audioAutoFitPersistence');
    const { uploadsDir, ensureProjectDirs } = require('../utils/pathUtils');
    const { getSeriesMetadata } = require('../services/episodeService');

    const seriesId = `autofit_targeted_race_${Date.now()}`;
    const episodeId = 'ep_8';
    ensureProjectDirs(seriesId, episodeId, seriesId);
    const seriesDir = path.join(uploadsDir, 'projects', seriesId);

    // Latest disk state already contains concurrent user edits on #2 (dragged + muted + custom speed + edited text)
    // and stranded non-userShifted #3 on Track 2 that becomes unblocked once #1 shrinks.
    const diskSegments = [
      {
        id: 1,
        _uid: 'u1',
        khmer: 'ឃ្លា ១',
        audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/s1.mp3`,
        startSec: 27.0,
        endSec: 30.0,
        audioStartSec: 27.0,
        audioEndSec: 30.0,
        baseAudioDurationSec: 2.85,
        finalAudioDuration: 2.85,
        speed: 1.0,
        appliedSpeed: 1.0,
        renderedEnd: 30.0,
        renderedDuration: 3.0,
        trackRow: 0,
      },
      {
        id: 2,
        _uid: 'u2',
        khmer: 'អត្ថបទថ្មីដែល user ទើបកែ',
        audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/s2.mp3`,
        startSec: 31.5,
        endSec: 32.5,
        audioStartSec: 31.5,
        audioEndSec: 32.5,
        baseAudioDurationSec: 1.2,
        finalAudioDuration: 1.0,
        speed: 1.2,
        appliedSpeed: 1.2,
        userCustomSpeed: true,
        muted: true,
        userShifted: true,
        trackRow: 1,
        trackId: 'voice-2',
      },
      {
        id: 3,
        _uid: 'u3',
        khmer: 'ឃ្លា ៣',
        audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/s3.mp3`,
        startSec: 29.2,
        endSec: 30.4,
        audioStartSec: 29.2,
        audioEndSec: 30.4,
        baseAudioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        speed: 1.0,
        appliedSpeed: 1.0,
        userShifted: false,
        trackRow: 1,
        trackId: 'voice-2',
      },
    ];

    fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
      id: seriesId,
      episodes: [{ id: episodeId, scriptData: { segments: diskSegments, updatedAt: 1000 } }],
    }));

    // Stale client snapshot passed into Auto-Fit for target id='1' (has OLD #2 position 30.0, unmuted, 1.0x, old text)
    // Also intentionally uses id='1' which matches array index 1 of #2 to verify index fallback never clobbers #2!
    const staleAutoFitOutput = [
      {
        ...diskSegments[0],
        audioEndSec: 28.9,
        audioDurationSec: 1.9,
        finalAudioDuration: 1.9,
        speed: 1.5,
        appliedSpeed: 1.5,
        _wasAutoFitted: true,
      },
      {
        id: 2,
        _uid: 'u2',
        khmer: 'អត្ថបទចាស់',
        audioUrl: diskSegments[1].audioUrl,
        startSec: 30.0,
        endSec: 31.2,
        audioStartSec: 30.0,
        audioEndSec: 31.2,
        baseAudioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        speed: 1.0,
        appliedSpeed: 1.0,
        userCustomSpeed: false,
        muted: false,
        userShifted: false,
        trackRow: 0,
        trackId: 'voice-1',
      },
      {
        ...diskSegments[2],
      },
    ];

    try {
      const returned = await persistAutoFitSegmentsLocked(seriesId, episodeId, staleAutoFitOutput, true, {
        targetSet: new Set(['1']),
      });
      const saved = getSeriesMetadata(seriesId, { forceDisk: true }).episodes.find((ep) => ep.id === episodeId).scriptData.segments;

      // Target #1 updated and stale renderedEnd cleared
      assert.equal(saved[0].audioEndSec, 28.9);
      assert.equal(saved[0].speed, 1.5);
      assert.equal(saved[0].renderedEnd, undefined);
      assert.equal(saved[0].renderedDuration, undefined);

      // Untargeted #2 kept ALL concurrent disk edits intact (both on disk and in returned array for Master Narration sync)
      for (const seg2 of [saved[1], returned[1]]) {
        assert.equal(seg2.audioStartSec, 31.5, 'concurrent drag on #2 must NOT be overwritten on disk');
        assert.equal(seg2.trackRow, 1, 'concurrent Track 2 placement on #2 must remain intact');
        assert.equal(seg2.userShifted, true);
        assert.equal(seg2.speed, 1.2, 'concurrent speed on #2 must remain intact');
        assert.equal(seg2.userCustomSpeed, true);
        assert.equal(seg2.muted, true, 'concurrent mute on #2 must remain intact');
        assert.equal(seg2.khmer, 'អត្ថបទថ្មីដែល user ទើបកែ', 'concurrent text edit on #2 must remain intact');
      }

      // Unblocked non-userShifted #3 auto-promoted from Track 2 -> Track 1 against real disk state
      assert.equal(saved[2].trackRow, 0, 'newly unblocked #3 promotes to Track 1 safely');
      assert.equal(saved[2].trackId, 'voice-1');
    } finally {
      fs.rmSync(seriesDir, { recursive: true, force: true });
    }
  });

  it('autoAlign preserves Auto-Fit speed (speed:1, userCustomSpeed:false, appliedSpeed>1), skips muted clips, flags un-fittable #49 without overwriting rawAudioDur, and clears stale renderedEnd', async () => {
    await loadFrontendModules();
    const { autoAlign, computeSingleClipAutoFitLocally } = timelineOps;

    // 1. Single-clip local Auto-Fit respects totalDuration clamp for last clip #49
    const lastClipLocal = computeSingleClipAutoFitLocally([
      {
        id: 49,
        startSec: 179.0,
        endSec: 182.0,
        audioStartSec: 179.0,
        audioEndSec: 182.6,
        baseAudioDurationSec: 3.6,
        finalAudioDuration: 3.6,
        audioUrl: '/49.mp3',
        trackRow: 0,
      },
    ], 0, { maxSpeed: 1.5, totalDuration: 182.0 });
    assert.equal(lastClipLocal.changed, true);
    assert.equal(lastClipLocal.fittedSegment.speed, 1.2);
    assert.ok(lastClipLocal.fittedSegment.audioEndSec <= 182.0 + 1e-6);

    // 2. Auto-Align preserves appliedSpeed=1.4 when speed=1, userCustomSpeed=false; skips muted; clears stale renderedEnd
    const segs = [
      {
        id: 1,
        startSec: 0.0,
        endSec: 4.0,
        audioStartSec: 0.0,
        audioEndSec: 2.86,
        speed: 1,
        userCustomSpeed: false,
        appliedSpeed: 1.4,
        audioFileSpeed: 1.4,
        baseAudioDurationSec: 4.0,
        finalAudioDuration: 2.86,
        renderedEnd: 4.0,
        renderedDuration: 4.0,
        trackRow: 0,
      },
      {
        id: 2,
        startSec: 2.5,
        endSec: 8.5,
        audioStartSec: 2.5,
        audioEndSec: 8.5,
        baseAudioDurationSec: 6.0,
        finalAudioDuration: 6.0,
        muted: true,
        renderedEnd: 8.5,
        renderedDuration: 6.0,
        trackRow: 0,
      },
      {
        id: 3,
        startSec: 4.0,
        endSec: 6.0,
        audioStartSec: 4.0,
        audioEndSec: 6.0,
        baseAudioDurationSec: 2.0,
        finalAudioDuration: 2.0,
        trackRow: 0,
      },
      {
        id: 49,
        startSec: 179.0,
        endSec: 182.0,
        audioStartSec: 179.0,
        audioEndSec: 185.0,
        baseAudioDurationSec: 6.0,
        rawAudioDur: 6.0,
        originalAudioDuration: 6.0,
        finalAudioDuration: 6.0,
        speed: 1.0,
        appliedSpeed: 1.0,
        trackRow: 0,
      },
    ];

    // Add blocker #48 right before #49 so #49 cannot shift left
    segs.splice(3, 0, {
      id: 48,
      startSec: 175.0,
      endSec: 178.88,
      audioStartSec: 175.0,
      audioEndSec: 178.88,
      baseAudioDurationSec: 3.88,
      finalAudioDuration: 3.88,
      trackRow: 0,
    });

    const res = autoAlign({ videoClips: [], segments: segs }, { totalDuration: 182.0 });
    assert.equal(res.applied, true);
    const out = res.state.segments;
    assert.equal(out.length, segs.length, 'segment count invariant preserved including muted segment');

    // #1 stayed at 2.86s (1.4x), NOT expanded back to 4.0s (1.0x), and stale renderedEnd removed
    assert.equal(out[0].audioDurationSec, 2.86);
    assert.equal(out[0].audioEndSec, 2.86);
    assert.equal(out[0].appliedSpeed, 1.4);
    assert.equal(out[0].renderedEnd, undefined);
    assert.equal(out[0].renderedDuration, undefined);

    // #2 muted stays untouched & did NOT push #3 past 8.5s!
    assert.equal(out[1].muted, true);
    assert.equal(out[1].audioStartSec, 2.5);
    assert.equal(out[1].renderedEnd, undefined);
    assert.equal(out[2].audioStartSec, 4, 'muted #2 must NEVER push audible #3 to the right');
    assert.equal(out[2].audioEndSec, 6);
    assert.equal(out[3].audioStartSec, 175);
    assert.equal(out[4].audioStartSec, 179);
    assert.equal(out[4].audioEndSec, 182);
    assert.equal(out[4].audioOverrun, true);

    // The final clip still reaches the episode boundary after the original pause.
    const s49 = out[4];
    assert.equal(s49.speed, 1.45);
    assert.equal(s49.audioStartSec, 179);
    assert.equal(s49.audioEndSec, 182.0);
    assert.equal(s49.audioDurationSec, 3);
    assert.equal(s49.finalAudioDuration, 4.138);
    assert.equal(s49.rawAudioDur, 6.0, 'rawAudioDur must NOT be overwritten with clamped bar length 3.0');
    assert.equal(s49.originalAudioDuration, 6.0, 'originalAudioDuration must NOT be overwritten with clamped bar length 3.0');
    assert.equal(s49.audioTrimmed, true, 'clamped #49 must flag audioTrimmed: true');
    assert.equal(s49.audioOverrun, true, 'clamped #49 must flag audioOverrun: true');
    assert.ok(s49.overflowSec > 1.0);
    assert.ok(res.report.overrunClips.includes(49));

    // Idempotent second run even with clamped #49
    const res2 = autoAlign(res.state, { totalDuration: 182.0 });
    assert.equal(res2.report.alignedCount, 0, 'second Auto-Align run must remain idempotent');

    // Also verify userCustomSpeed #49 keeps speed, rawAudioDur, and audioTrimmed/audioOverrun flags
    const customRes = autoAlign({
      videoClips: [],
      segments: [
        { id: 48, startSec: 175.0, endSec: 178.88, audioStartSec: 175.0, audioEndSec: 178.88, baseAudioDurationSec: 3.88, finalAudioDuration: 3.88, trackRow: 0 },
        { id: 49, startSec: 179.0, endSec: 182.0, audioStartSec: 179.0, audioEndSec: 183.0, baseAudioDurationSec: 4.0, rawAudioDur: 4.0, originalAudioDuration: 4.0, finalAudioDuration: 4.0, speed: 1.0, userCustomSpeed: true, trackRow: 0 },
      ],
    }, { totalDuration: 182.0 });
    const c49 = customRes.state.segments[1];
    assert.equal(c49.speed, 1.0);
    assert.equal(c49.audioEndSec, 182.0);
    assert.equal(c49.rawAudioDur, 4.0);
    assert.equal(c49.originalAudioDuration, 4.0);
    assert.equal(c49.audioTrimmed, true);
    assert.equal(c49.audioOverrun, true);
    assert.equal(c49.overflowSec, 1);
  });

  it('prevents Track 2 -> Track 1 drop overlap onto #8, supports round-trip past #8, absorbs 16ms playhead jitter, and promotes unblocked Track 2 clip in moveClip', async () => {
    await loadFrontendModules();
    const { resolveVoiceSegmentEffectiveRange, computeVoiceDragPosition } = timelineUtils;
    const { moveClip } = timelineOps;

    const segs = [
      { id: 8, startSec: 27.0, endSec: 28.9, audioStartSec: 27.0, audioEndSec: 28.9, finalAudioDuration: 1.9, audioUrl: '/8.mp3', trackRow: 0 },
      { id: 9, startSec: 30.0, endSec: 31.2, audioStartSec: 30.0, audioEndSec: 31.2, finalAudioDuration: 1.2, audioUrl: '/9.mp3', trackRow: 1, userShifted: true },
    ];

    // 1. Cross-lane drag Track 2 -> Track 1 overlapping #8 (28.3s) clamps cleanly right to 28.9s
    const overlapDrag = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 28.3,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: segs,
      segmentRows: [0, 1],
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: false,
      pps: 50,
      deltaX: -85,
      hasMovedHorizontally: true,
    });
    assert.equal(overlapDrag.hasOverlap, false);
    assert.equal(overlapDrag.newStart, 28.9, 'dropping #9 onto #8 on Track 1 must clamp flush to 28.9s');

    // 2. Direct moveClip call attempting to drop #9 overlapping #8 on Track 1 is rejected
    const rejectedDrop = moveClip({ videoClips: [], segments: segs }, { clipId: 9, newStart: 28.0, trackRow: 0 });
    assert.equal(rejectedDrop.applied, false, 'moveClip must reject overlapping cross-lane voice drop onto Track 1');

    // 3. Round-trip Track 1 -> Track 2 -> left past #8 (25.0s) -> back up to Track 1 is NOT stuck at prevBound 28.9s
    const roundTripSegs = segs.map((s) => ({ ...s, trackRow: 0 }));
    const roundTripLeft = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 25.0,
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: roundTripSegs,
      segmentRows: [0, 0],
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.016,
      deltaX: -250,
      hasMovedHorizontally: true,
      bypassedViaOtherLane: true,
    });
    assert.equal(roundTripLeft.newStart, 25.0, 'round-trip bypass via Track 2 must allow dropping in open space left of #8');
    assert.equal(roundTripLeft.prevBound, 0);
    assert.equal(roundTripLeft.nextBound, 27.0);

    // 4. Playhead origin guard absorbs 16ms <video> seek jitter (30.016s vs origStart 30.0s) when dragging #9 left
    //    Place #8 far left [24.0, 26.0] so ONLY the jittered playhead (30.016s) is inside snapThreshold of #9's tail (30.05s).
    const jitterSegs = [
      { id: 8, startSec: 24.0, endSec: 26.0, audioStartSec: 24.0, audioEndSec: 26.0, finalAudioDuration: 2.0, audioUrl: '/8.mp3', trackRow: 0 },
      { id: 9, startSec: 30.0, endSec: 31.2, audioStartSec: 30.0, audioEndSec: 31.2, finalAudioDuration: 1.2, audioUrl: '/9.mp3', trackRow: 0 },
    ];
    const jitterPlayhead = computeVoiceDragPosition({
      origStart: 30.0,
      origEnd: 31.2,
      proposedStart: 28.85, // tail at 30.05s -> 0.034s from jittered playhead 30.016s (inside snapThreshold 0.16s!)
      draggedIndex: 1,
      curRow: 0,
      targetRow: 0,
      scriptSegments: jitterSegs,
      segmentRows: [0, 0],
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      currentLiveTime: 30.016, // +16ms video frame jitter on mousedown seek
      deltaX: -57.5,
      hasMovedHorizontally: true,
    });
    assert.equal(jitterPlayhead.snapTime, null, '16ms seek jitter at drag origin must NOT snap clip tail back to 30.016s');
    assert.equal(jitterPlayhead.newStart, 28.85, '#9 must remain at exact proposedStart 28.85s despite 16ms playhead jitter');

    // Also test vertical-only cross-lane drag straight up onto #8 clamps cleanly out of overlap
    const verticalOverlapSegs = [
      { id: 8, startSec: 27.0, endSec: 28.9, audioStartSec: 27.0, audioEndSec: 28.9, finalAudioDuration: 1.9, audioUrl: '/8.mp3', trackRow: 0 },
      { id: 9, startSec: 28.3, endSec: 29.5, audioStartSec: 28.3, audioEndSec: 29.5, finalAudioDuration: 1.2, audioUrl: '/9.mp3', trackRow: 1, userShifted: true },
    ];
    const verticalOverlap = computeVoiceDragPosition({
      origStart: 28.3,
      origEnd: 29.5,
      proposedStart: 28.3,
      draggedIndex: 1,
      curRow: 1,
      targetRow: 0,
      scriptSegments: verticalOverlapSegs,
      segmentRows: [0, 1],
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      deltaX: 0,
      hasMovedHorizontally: false,
    });
    assert.equal(verticalOverlap.hasOverlap, false);
    assert.equal(verticalOverlap.newStart, 28.9, 'vertical-only Track 2 -> Track 1 drag overlapping #8 must clamp flush right to 28.9s');

    // 5. Moving a blocking clip out of the way promotes unblocked non-userShifted Track 2 clip to Track 1,
    //    while leaving intentional userShifted Track 2 clip alone.
    const promoteSegs = [
      { id: 1, startSec: 10.0, endSec: 12.5, audioStartSec: 10.0, audioEndSec: 12.5, finalAudioDuration: 2.5, audioUrl: '/1.mp3', trackRow: 0 },
      { id: 2, startSec: 12.0, endSec: 13.5, audioStartSec: 12.0, audioEndSec: 13.5, finalAudioDuration: 1.5, audioUrl: '/2.mp3', trackRow: 1, userShifted: false },
      { id: 3, startSec: 20.0, endSec: 21.0, audioStartSec: 20.0, audioEndSec: 21.0, finalAudioDuration: 1.0, audioUrl: '/3.mp3', trackRow: 1, userShifted: true },
    ];
    const unblockedMove = moveClip({ videoClips: [], segments: promoteSegs }, { clipId: 1, newStart: 8.0, trackRow: 0 });
    assert.equal(unblockedMove.applied, true);
    assert.equal(unblockedMove.state.segments[1].trackRow, 0, 'unblocked non-userShifted #2 promotes back to Track 1');
    assert.equal(unblockedMove.state.segments[2].trackRow, 1, 'intentional userShifted #3 remains on Track 2');
  });

  it('voice-2 drag/drop adjacent to or onto #2 [1.688s, 4.43s] never rejects with [moveClip] Move would overlap', async () => {
    await loadFrontendModules();
    const { resolveVoiceSegmentEffectiveRange, computeVoiceDragPosition } = timelineUtils;
    const { moveClip, resolveVoiceSegmentBounds } = timelineOps;

    // Reproduce exact voice-2 scenario:
    // #2 sits at [1.688s, 4.43s] on voice-2 (trackRow: 1), with longer raw MP3 duration than rendered slot.
    // #1 (rendered 1.4s slot vs 2.1s raw MP3) is dragged flush before #2 or right after #2 on voice-2.
    const segs = [
      {
        id: 1,
        startSec: 0.0,
        endSec: 1.4,
        audioStartSec: 0.0,
        audioEndSec: 1.4,
        audioDurationSec: 1.4,
        finalAudioDuration: 1.4,
        baseAudioDurationSec: 2.1,
        userTrimmed: true,
        audioUrl: '/uploads/ep/seg_1.mp3',
        trackRow: 0,
      },
      {
        id: 2,
        startSec: 1.688,
        endSec: 4.43,
        audioStartSec: 1.688,
        audioEndSec: 4.43,
        audioDurationSec: 3.1,
        finalAudioDuration: 3.1,
        audioUrl: '/uploads/ep/seg_2.mp3',
        trackRow: 1,
        userShifted: true,
      },
      {
        id: 3,
        startSec: 5.0,
        endSec: 6.2,
        audioStartSec: 5.0,
        audioEndSec: 6.2,
        audioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        audioUrl: '/uploads/ep/seg_3.mp3',
        trackRow: 1,
        userShifted: true,
      },
    ];

    // 1. Canonical bounds must be 100% identical between drag preview (timelineUtils) and moveClip (timelineOps)
    assert.deepEqual(resolveVoiceSegmentEffectiveRange(segs[0], 0), resolveVoiceSegmentBounds(segs[0], 0));
    assert.deepEqual(resolveVoiceSegmentEffectiveRange(segs[1], 1), resolveVoiceSegmentBounds(segs[1], 1));
    assert.deepEqual(resolveVoiceSegmentBounds(segs[1], 1), { start: 1.688, end: 4.788 });

    // 2. Dragging #1 from voice-1 onto voice-2 flush left of #2 (0.288 + 1.4 = 1.688) commits cleanly
    const dragBefore2 = computeVoiceDragPosition({
      origStart: 0.0,
      origEnd: 1.4,
      proposedStart: 0.288,
      draggedIndex: 0,
      curRow: 0,
      targetRow: 1,
      scriptSegments: segs,
      segmentRows: [0, 1, 1],
      getSegEffectiveRange: resolveVoiceSegmentEffectiveRange,
      snappingEnabled: true,
      pps: 50,
      deltaX: 15,
      hasMovedHorizontally: true,
    });
    assert.equal(dragBefore2.hasOverlap, false);
    const commitBefore2 = moveClip(
      { videoClips: [], segments: segs },
      { clipId: 1, newStart: dragBefore2.newStart, trackRow: 1, segmentRows: [0, 1, 1], clampOnOverlap: true }
    );
    assert.equal(commitBefore2.applied, true, 'dropping #1 flush left of #2 on voice-2 must commit cleanly');
    assert.ok(commitBefore2.state.segments[0].audioEndSec <= 1.688 + 0.002);

    // 3. Dropping #3 onto voice-2 before #2's true audio end clamps cleanly to 4.788 without rejection
    const commitEdgeRounding = moveClip(
      { videoClips: [], segments: segs },
      { clipId: 3, newStart: 4.786, trackRow: 1, segmentRows: [0, 1, 1] }
    );
    assert.equal(commitEdgeRounding.applied, true, '2ms boundary rounding must never trigger [moveClip] Move would overlap');
    assert.ok(commitEdgeRounding.state.segments[2].audioStartSec >= 4.788);

    // 4. Dropping #3 directly overlapping #2 with clampOnOverlap: true clamps to its true audio end
    const commitClampedDrop = moveClip(
      { videoClips: [], segments: segs },
      { clipId: 3, newStart: 3.6, trackRow: 1, segmentRows: [0, 1, 1], clampOnOverlap: true }
    );
    assert.equal(commitClampedDrop.applied, true, 'TimelineEditor drop onto #2 on voice-2 must clamp to nearest free edge instead of rejecting');
    assert.equal(commitClampedDrop.state.segments[2].audioStartSec, 4.788);
  });
});
