// NOTE: tests marked .skip encode the OLD ripple/1.50x contract; superseded by auto_fit_slot_locked_script_duration.test.js (script slot is truth, <=1.25x, no ripple).
'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..');

const {
  DEFAULT_BREATHING_GAP_SEC,
  computeTwoStageAutoFitPlacement,
  promoteNonCollidingClipsToMainTrack,
} = require('../utils/autoFitPlacement');
const audioRoutes = require('../routes/audioRoutes');
const { uploadsDir, ensureProjectDirs } = require('../utils/pathUtils');
const { getSeriesMetadata } = require('../services/episodeService');

let autoAlign;
let trimClip;
let promoteNonCollidingVoiceClips;
let DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC;
let computeSingleClipAutoFitLocally;

before(async () => {
  const opsMod = await import(pathToFileURL(path.join(ROOT, 'frontend/src/utils/timelineOps.js')).href);
  autoAlign = opsMod.autoAlign;
  trimClip = opsMod.trimClip;
  promoteNonCollidingVoiceClips = opsMod.promoteNonCollidingVoiceClips;
  DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC = opsMod.DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC;
  computeSingleClipAutoFitLocally = opsMod.computeSingleClipAutoFitLocally;
});

describe('1. Auto-promote Track 2 clips back to Track 1 (VOICE 1) when overlap resolves', () => {
  it.skip('targeted Auto-Fit on preceding clip #18 shrinks overrun and auto-promotes stranded #19 from Track 2 to Track 1', () => {
    const segments = [
      {
        id: 18,
        startSec: 53.5,
        endSec: 55.5,
        audioStartSec: 53.5,
        audioEndSec: 55.9, // +0.4s overrun into #19!
        baseAudioDurationSec: 2.4,
        audioDurationSec: 2.4,
        finalAudioDuration: 2.4,
        audioOverrun: true,
        audioUrl: '/uploads/seg_18.mp3',
        trackRow: 0,
        trackId: 'voice-1',
      },
      {
        id: 19,
        startSec: 55.5,
        endSec: 57.5,
        audioStartSec: 55.5,
        audioEndSec: 57.1,
        baseAudioDurationSec: 1.6,
        audioDurationSec: 1.6,
        finalAudioDuration: 1.6,
        audioUrl: '/uploads/seg_19.mp3',
        trackRow: 1, // Stranded on VOICE 2 due to #18 overrun
        trackId: 'voice-2',
        userShifted: false,
      },
      {
        id: 20,
        startSec: 57.5,
        endSec: 59.0,
        audioStartSec: 57.5,
        audioEndSec: 58.7,
        baseAudioDurationSec: 1.2,
        audioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        audioUrl: '/uploads/seg_20.mp3',
        trackRow: 0,
        trackId: 'voice-1',
      },
    ];

    const res = computeTwoStageAutoFitPlacement(segments, {
      targetSet: new Set(['18']),
    });
    const [s18, s19, s20] = res.segments;

    assert.equal(res.remainingOverlapsCount, 0);
    assert.ok(s18.audioEndSec <= s19.audioStartSec - DEFAULT_BREATHING_GAP_SEC + 1e-6);
    assert.equal(s18.trackRow, 0);
    assert.equal(s19.trackRow, 0, '#19 must auto-promote from Track 2 back up to Track 1');
    assert.equal(s19.trackId, 'voice-1');
    assert.equal(s20.trackRow, 0);
    assert.equal(res.promotedToTrack1Count, 1);
  });

  it('manual speed shrink on #18 (or right-trim) immediately promotes unblocked Track 2 clip #19 while respecting userShifted #8', () => {
    const segments = [
      {
        id: 8,
        startSec: 26.0,
        endSec: 27.5,
        audioStartSec: 26.0,
        audioEndSec: 27.2,
        finalAudioDuration: 1.2,
        audioDurationSec: 1.2,
        trackRow: 1,
        trackId: 'voice-2',
        userShifted: true, // Intentionally placed on Track 2 by user
      },
      {
        id: 18,
        startSec: 53.5,
        endSec: 55.5,
        audioStartSec: 53.5,
        audioEndSec: 55.9,
        baseAudioDurationSec: 2.4,
        finalAudioDuration: 2.4,
        audioDurationSec: 2.4,
        audioUrl: '/uploads/seg_18.mp3',
        trackRow: 0,
        trackId: 'voice-1',
      },
      {
        id: 19,
        startSec: 55.5,
        endSec: 57.5,
        audioStartSec: 55.5,
        audioEndSec: 57.1,
        finalAudioDuration: 1.6,
        audioDurationSec: 1.6,
        audioUrl: '/uploads/seg_19.mp3',
        trackRow: 1,
        trackId: 'voice-2',
        userShifted: false,
      },
    ];

    // Local single-clip Auto-Fit on #18 shrinks overrun and auto-promotes stranded #19 while preserving userShifted #8
    const autoFitted18 = computeSingleClipAutoFitLocally(segments, 1);
    assert.equal(autoFitted18.changed, true);
    assert.equal(autoFitted18.segments[0].trackRow, 1, 'Explicit userShifted #8 stays on Track 2');
    assert.ok(autoFitted18.segments[1].audioEndSec <= segments[2].audioStartSec - DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC + 1e-6);
    assert.equal(autoFitted18.segments[2].trackRow, 0, 'Stranded non-userShifted #19 promotes back to Track 1');
    assert.equal(autoFitted18.segments[2].trackId, 'voice-1');

    // Right-trimming #18 shorter also promotes stranded #19 back to Track 1
    const trimmed = trimClip({ videoClips: [], segments }, { clipId: 18, edge: 'right', newTime: 55.3 });
    assert.equal(trimmed.applied, true);
    assert.equal(trimmed.state.segments[2].trackRow, 0, 'Trimming #18 clears overlap and promotes #19 to Track 1');
    assert.equal(trimmed.state.segments[0].trackRow, 1, 'Explicit userShifted #8 remains untouched');

    // Verify clipSpeedHelpers wires promoteNonCollidingVoiceClips into manual speed patches
    const speedHelperSrc = fs.readFileSync(
      path.join(ROOT, 'frontend/src/hooks/audio-dubbing/clipSpeedHelpers.js'),
      'utf8'
    );
    assert.match(speedHelperSrc, /promoteNonCollidingVoiceClips\(result\)/);
    assert.match(speedHelperSrc, /promoteNonCollidingVoiceClips\(responseSegments\)/);
  });

  it('TimelineEditor and TimelineTracksCanvas lane allocators only pin userShifted clips (never pin non-userShifted trackRow > 0)', () => {
    const editorSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/timeline/TimelineEditor.jsx'), 'utf8');
    const canvasSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8');
    const timelineUtilsSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/utils/timelineUtils.js'), 'utf8');

    assert.equal(
      editorSrc.includes('(seg.userShifted || seg.trackRow > 0)'),
      false,
      'TimelineEditor must NOT permanently pin non-userShifted clips on Track 2'
    );
    assert.equal(
      canvasSrc.includes('(seg.userShifted || seg.trackRow > 0)'),
      false,
      'TimelineTracksCanvas must NOT permanently pin non-userShifted clips on Track 2'
    );
    assert.match(editorSrc, /allocateVoiceSegmentRows\(segmentsWithSpeedDrafts\)/);
    assert.match(timelineUtilsSrc, /typeof seg\.trackRow === 'number' && seg\.userShifted/);
    assert.match(canvasSrc, /typeof seg\.trackRow === 'number' && seg\.userShifted/);
  });

  it('POST /api/audio/segment-speed (metadataOnly) persists Track 2 -> Track 1 promotion for newly unblocked neighbor #19', async () => {
    const seriesId = `speed_promote_track1_${Date.now()}`;
    const episodeId = 'ep_3';
    ensureProjectDirs(seriesId, episodeId, seriesId);
    const seriesDir = path.join(uploadsDir, 'projects', seriesId);

    const segments = [
      {
        id: 18,
        _uid: 'seg-18',
        khmer: 'ឃ្លាទី ១៨',
        audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/s18.mp3`,
        audioStartSec: 53.5,
        audioEndSec: 55.9,
        startSec: 53.5,
        endSec: 55.5,
        baseAudioDurationSec: 2.4,
        rawAudioDurationSec: 2.4,
        audioDurationSec: 2.4,
        finalAudioDuration: 2.4,
        audioFileSpeed: 1,
        appliedSpeed: 1,
        speed: 1,
        trackRow: 0,
        trackId: 'voice-1',
      },
      {
        id: 19,
        _uid: 'seg-19',
        khmer: 'ឃ្លាទី ១៩',
        audioUrl: `/uploads/projects/${seriesId}/episodes/${episodeId}/audio/s19.mp3`,
        audioStartSec: 55.5,
        audioEndSec: 57.1,
        startSec: 55.5,
        endSec: 57.5,
        baseAudioDurationSec: 1.6,
        audioDurationSec: 1.6,
        finalAudioDuration: 1.6,
        audioFileSpeed: 1,
        appliedSpeed: 1,
        speed: 1,
        trackRow: 1,
        trackId: 'voice-2',
        userShifted: false,
      },
    ];

    fs.writeFileSync(path.join(seriesDir, 'series.json'), JSON.stringify({
      id: seriesId,
      episodes: [{ id: episodeId, scriptData: { segments } }],
    }));

    try {
      const speedRoute = audioRoutes.stack
        .find((layer) => layer.route?.path === '/audio/segment-speed')
        ?.route.stack[0].handle;
      const response = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(data) { this.data = data; return this; },
      };

      await speedRoute({
        body: {
          seriesId,
          episodeId,
          segmentId: 18,
          segmentUid: 'seg-18',
          speed: 1.35,
          metadataOnly: true,
        },
      }, response);

      assert.equal(response.statusCode, 200);
      assert.equal(response.data.success, true);

      const savedEp = getSeriesMetadata(seriesId, { forceDisk: true }).episodes.find((ep) => ep.id === episodeId);
      assert.equal(savedEp.scriptData.segments[1].trackRow, 0, 'Persisted #19 must be promoted to Track 1');
      assert.equal(savedEp.scriptData.segments[1].trackId, 'voice-1');
    } finally {
      fs.rmSync(seriesDir, { recursive: true, force: true });
    }
  });
});

describe('2. Context-aware Auto-Fit void/window calculation (#19 between #18 and #20)', () => {
  it.skip('uses available empty void after #18 so #19 shifts into Track 1 cleanly at gentlest speed without staying on Track 2', () => {
    const baseSegments = [
      {
        id: 18,
        startSec: 53.0,
        endSec: 54.8,
        audioStartSec: 53.0,
        audioEndSec: 54.8, // 0.70s empty void before #19.startSec (55.5)
        baseAudioDurationSec: 1.8,
        audioDurationSec: 1.8,
        finalAudioDuration: 1.8,
        audioUrl: '/uploads/s18.mp3',
        trackRow: 0,
      },
      {
        id: 19,
        startSec: 55.5,
        endSec: 57.5,
        audioStartSec: 55.5,
        audioEndSec: 57.9, // 2.40s speech in 2.0s nominal slot, stranded on Track 2
        baseAudioDurationSec: 2.4,
        audioDurationSec: 2.4,
        finalAudioDuration: 2.4,
        audioUrl: '/uploads/s19.mp3',
        trackRow: 1,
        trackId: 'voice-2',
      },
      {
        id: 20,
        startSec: 57.5,
        endSec: 59.0,
        audioStartSec: 57.5,
        audioEndSec: 58.7,
        baseAudioDurationSec: 1.2,
        audioDurationSec: 1.2,
        finalAudioDuration: 1.2,
        audioUrl: '/uploads/s20.mp3',
        trackRow: 0,
      },
    ];

    // Backend targeted Auto-Fit on #19
    const backendRes = computeTwoStageAutoFitPlacement(baseSegments, {
      targetSet: new Set(['19']),
    });
    const b18 = backendRes.segments[0];
    const b19 = backendRes.segments[1];
    const b20 = backendRes.segments[2];

    assert.equal(backendRes.remainingOverlapsCount, 0);
    assert.equal(backendRes.leftShiftedCount, 1, 'Backend must borrow free left void after #18');
    assert.equal(b19.trackRow, 0, '#19 must return to Track 1');
    assert.equal(b19.trackId, 'voice-1');
    assert.equal(b19.speed, 1.0, 'With 0.58s left void borrowed, 2.40s fits cleanly at 1.0x');
    assert.ok(b19.audioStartSec >= b18.audioEndSec + DEFAULT_BREATHING_GAP_SEC - 1e-6);
    assert.ok(b20.audioStartSec - b19.audioEndSec >= DEFAULT_BREATHING_GAP_SEC - 1e-6);

    // Frontend instant single-clip Auto-Fit parity check
    const localRes = computeSingleClipAutoFitLocally(baseSegments, 1);
    assert.equal(localRes.changed, true);
    assert.equal(localRes.fittedSegment.trackRow, 0);
    assert.equal(localRes.fittedSegment.speed, 1.0);
    assert.ok(localRes.fittedSegment.audioStartSec >= b18.audioEndSec + DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC - 1e-6);
    assert.ok(b20.audioStartSec - localRes.fittedSegment.audioEndSec >= DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC - 1e-6);
  });

  it.skip('combines void shift + gentle speed scaling when #19 exceeds even the full void between #18 and #20', () => {
    const segments = [
      { id: 18, startSec: 53.0, endSec: 54.8, audioStartSec: 53.0, audioEndSec: 54.8, baseAudioDurationSec: 1.8, audioUrl: '/a.mp3', trackRow: 0 },
      { id: 19, startSec: 55.5, endSec: 57.5, audioStartSec: 55.5, audioEndSec: 58.3, baseAudioDurationSec: 2.8, audioUrl: '/b.mp3', trackRow: 1 },
      { id: 20, startSec: 57.5, endSec: 59.0, audioStartSec: 57.5, audioEndSec: 58.7, baseAudioDurationSec: 1.2, audioUrl: '/c.mp3', trackRow: 0 },
    ];

    const res = computeTwoStageAutoFitPlacement(segments, { targetSet: new Set(['19']) });
    const [s18, s19, s20] = res.segments;

    // Full safe window is [54.92, 57.38] = 2.46s -> ceil(2.80 / 2.46) = 1.14x (instead of 1.49x without void borrow!)
    assert.equal(s19.trackRow, 0);
    assert.equal(s19.audioStartSec, 54.92);
    assert.equal(s19.speed, 1.14);
    assert.ok(s19.audioStartSec - s18.audioEndSec >= 0.119);
    assert.ok(s20.audioStartSec - s19.audioEndSec >= 0.119);
  });
});

describe('3. Preserve natural breathing gap (~0.10s-0.15s) between consecutive clips', () => {
  it.skip('both Auto-Align and Auto-Fit leave 0.10s-0.15s breathing gap on consecutive #15->#16->#17 and #18->#19->#20 chains', () => {
    assert.ok(
      DEFAULT_BREATHING_GAP_SEC >= 0.10 && DEFAULT_BREATHING_GAP_SEC <= 0.15,
      `Backend DEFAULT_BREATHING_GAP_SEC must be in [0.10, 0.15], got ${DEFAULT_BREATHING_GAP_SEC}`
    );
    assert.ok(
      DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC >= 0.10 && DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC <= 0.15,
      `Frontend DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC must be in [0.10, 0.15], got ${DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC}`
    );

    const jammedSegments = [
      { id: 15, startSec: 46.0, endSec: 47.4, audioStartSec: 46.0, audioEndSec: 47.4, baseAudioDurationSec: 1.4, finalAudioDuration: 1.4, audioUrl: '/15.mp3' },
      { id: 16, startSec: 47.4, endSec: 48.7, audioStartSec: 47.4, audioEndSec: 48.7, baseAudioDurationSec: 1.3, finalAudioDuration: 1.3, audioUrl: '/16.mp3' },
      { id: 17, startSec: 48.7, endSec: 50.0, audioStartSec: 48.7, audioEndSec: 50.0, baseAudioDurationSec: 1.3, finalAudioDuration: 1.3, audioUrl: '/17.mp3' },
      { id: 18, startSec: 54.0, endSec: 56.0, audioStartSec: 54.0, audioEndSec: 56.0, baseAudioDurationSec: 2.0, finalAudioDuration: 2.0, audioUrl: '/18.mp3' },
      { id: 19, startSec: 56.0, endSec: 58.2, audioStartSec: 56.0, audioEndSec: 58.2, baseAudioDurationSec: 2.2, finalAudioDuration: 2.2, audioUrl: '/19.mp3' },
      { id: 20, startSec: 58.2, endSec: 60.5, audioStartSec: 58.2, audioEndSec: 60.5, baseAudioDurationSec: 2.3, finalAudioDuration: 2.3, audioUrl: '/20.mp3' },
    ];

    const aligned = autoAlign({ videoClips: [], segments: jammedSegments }, { totalDuration: 90 }).state.segments;
    for (const [a, b] of [[0, 1], [1, 2], [3, 4], [4, 5]]) {
      const gap = aligned[b].audioStartSec - aligned[a].audioEndSec;
      assert.ok(
        gap >= 0.10 - 1e-6 && gap <= 0.20,
        `Auto-Align gap #${aligned[a].id}->#${aligned[b].id} must be ~0.12s, got ${gap.toFixed(3)}s`
      );
      assert.equal(aligned[a].trackRow, 0);
      assert.equal(aligned[b].trackRow, 0);
    }

    const fitted = computeTwoStageAutoFitPlacement(jammedSegments).segments;
    for (const [a, b] of [[0, 1], [1, 2], [3, 4], [4, 5]]) {
      const gap = fitted[b].audioStartSec - fitted[a].audioEndSec;
      assert.ok(
        gap >= 0.10 - 1e-6,
        `Auto-Fit gap #${fitted[a].id}->#${fitted[b].id} must preserve >= 0.10s breathing room, got ${gap.toFixed(3)}s`
      );
      assert.equal(fitted[a].trackRow, 0);
      assert.equal(fitted[b].trackRow, 0);
    }
  });
});

describe('4. Snap/clamp loose overhanging clip edges on Auto-Align (#49 EP 5)', () => {
  it('snaps/clamps #49 overhanging episode end (02:56-03:02) cleanly inside totalDuration with audioOverrun = false and idempotency', () => {
    const segments = [
      {
        id: 48,
        startSec: 173.0,
        endSec: 175.0,
        audioStartSec: 173.0,
        audioEndSec: 175.0,
        audioDurationSec: 2.0,
        finalAudioDuration: 2.0,
        baseAudioDurationSec: 2.0,
        trackRow: 0,
      },
      {
        id: 49,
        startSec: 179.0,
        endSec: 182.0,
        audioStartSec: 179.0,
        audioEndSec: 182.48, // Overhangs 03:02 (182.0s) by +0.48s with warning badge!
        audioDurationSec: 3.48,
        finalAudioDuration: 3.48,
        baseAudioDurationSec: 3.48,
        waveformDuration: 3.48,
        audioOverrun: true,
        overrunRatio: 0.16,
        trackRow: 0,
      },
    ];

    const res = autoAlign({ videoClips: [{ id: 'v1', start: 0, end: 182.0 }], segments }, { totalDuration: 182.0 });
    assert.equal(res.applied, true);
    const s49 = res.state.segments[1];

    assert.ok(s49.audioEndSec <= 182.0 + 1e-6, `#49 must snap inside 182.0s episode end, got ${s49.audioEndSec}`);
    assert.equal(s49.endSec, s49.audioEndSec);
    assert.equal(s49.audioOverrun, false, '#49 warning flag must clear after Auto-Align');
    assert.equal(s49.waveformDuration, undefined, 'Stale waveformDuration must be cleared when duration/position snaps');
    assert.equal(s49.trackRow, 0);
    assert.equal(res.report.snappedOverhangCount, 1);

    // Second Auto-Align click must be 100% idempotent
    const res2 = autoAlign({ videoClips: [{ id: 'v1', start: 0, end: 182.0 }], segments: res.state.segments }, { totalDuration: 182.0 });
    assert.equal(res2.report.alignedCount, 0, 'Second Auto-Align must be idempotent');
  });

  it('snaps a flagged audioOverrun clip overhanging its canonical slot via gentle speed fit when no left void exists', () => {
    const segments = [
      {
        id: 48,
        startSec: 175.0,
        endSec: 178.88,
        audioStartSec: 175.0,
        audioEndSec: 178.88,
        audioDurationSec: 3.88,
        finalAudioDuration: 3.88,
        baseAudioDurationSec: 3.88,
        trackRow: 0,
      },
      {
        id: 49,
        startSec: 179.0,
        endSec: 182.0,
        audioStartSec: 179.0,
        audioEndSec: 182.6, // +0.6s over slot end with NO left void (178.88 + 0.12 = 179.0)
        audioDurationSec: 3.6,
        finalAudioDuration: 3.6,
        baseAudioDurationSec: 3.6,
        audioOverrun: true,
        trackRow: 0,
      },
    ];

    const res = autoAlign({ videoClips: [], segments }, { totalDuration: 182.0 });
    const s49 = res.state.segments[1];

    assert.equal(s49.audioStartSec, 179.0);
    assert.ok(s49.audioEndSec <= 182.0 + 1e-6, `#49 must fit inside 182.0s via natural speed, got ${s49.audioEndSec}`);
    assert.equal(s49.speed, 1.2, '3.6s into 3.0s slot requires clean 1.20x speed');
    assert.equal(s49.appliedSpeed, 1.2);
    assert.equal(s49.audioOverrun, false);
    assert.equal(s49.audioTrimmed, false, 'Must fit via speed, never cutting speech');
  });

  it('TimelineTracksCanvas resolveVoiceAudioExtent prioritizes finalAudioDuration over stale 1.0x waveformDuration', () => {
    const canvasSrc = fs.readFileSync(path.join(ROOT, 'frontend/src/components/timeline/TimelineTracksCanvas.jsx'), 'utf8');
    const fnStart = canvasSrc.indexOf('function resolveVoiceAudioExtent(');
    const fnEnd = canvasSrc.indexOf('\nconst MemoWaveformCanvas', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const fnBody = canvasSrc.slice(fnStart, fnEnd);

    const finalDurPos = fnBody.indexOf('seg?.finalAudioDuration');
    const peaksPos = fnBody.indexOf('resolvePeaksDuration(seg)');
    assert.ok(
      finalDurPos > 0 && peaksPos > finalDurPos,
      'resolveVoiceAudioExtent must prefer authoritative finalAudioDuration over stale 1.0x waveformDuration'
    );
  });

  it('promoteNonCollidingClipsToMainTrack & promoteNonCollidingVoiceClips keep colliding clips staggered and promote free ones', () => {
    const segs = [
      { id: 1, startSec: 0, endSec: 3, audioStartSec: 0, audioEndSec: 3, finalAudioDuration: 3, trackRow: 0, audioUrl: '/1.mp3' },
      { id: 2, startSec: 2, endSec: 4, audioStartSec: 2, audioEndSec: 4, finalAudioDuration: 2, trackRow: 1, audioUrl: '/2.mp3', userShifted: false },
      { id: 3, startSec: 5, endSec: 7, audioStartSec: 5, audioEndSec: 7, finalAudioDuration: 2, trackRow: 1, audioUrl: '/3.mp3', userShifted: false },
    ];

    const backendPromoted = promoteNonCollidingClipsToMainTrack(segs.map((s) => ({ ...s })));
    assert.equal(backendPromoted.promotedCount, 1);
    assert.deepEqual(backendPromoted.promotedIndices, [2]);

    const frontendPromoted = promoteNonCollidingVoiceClips(segs);
    assert.equal(frontendPromoted.promotedCount, 1);
    assert.equal(frontendPromoted.segments[1].trackRow, 1, 'Genuinely colliding #2 remains staggered on Track 2');
    assert.equal(frontendPromoted.segments[2].trackRow, 0, 'Non-colliding #3 promotes back to Track 1');
  });
});
