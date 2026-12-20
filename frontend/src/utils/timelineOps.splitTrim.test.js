import test from 'node:test';
import assert from 'node:assert/strict';

import { splitSegment, trimClip } from './timelineOps.js';
import {
  computeSegmentAudioSyncTarget,
  isSegmentPlaybackWindowActive,
} from './audioSyncUtils.js';

test('splitSegment preserves full source duration, clamps seg2 offset, clears stale renderedEnd/renderedDuration, and plays both halves seamlessly', () => {
  const initialState = {
    videoClips: [],
    segments: [
      {
        id: 11,
        _uid: 'seg_11',
        startSec: 26.6,
        endSec: 30.0,
        audioStartSec: 26.6,
        audioEndSec: 30.0,
        audioDurationSec: 3.4,
        finalAudioDuration: 3.4,
        audioDuration: 3.4,
        audioFileDurationSec: 3.4,
        originalAudioDuration: 3.4,
        rawAudioDur: 3.4,
        renderedEnd: 30.0,
        renderedDuration: 3.4,
        audioOffset: 0,
        audioUrl: '/uploads/projects/s1/episodes/e1/seg_11.mp3',
        audioGenerated: true,
        khmer: 'សួស្តី បងប្អូន ទាំងអស់គ្នា',
      },
    ],
  };

  // Uneven split at 28.6s -> left half 2.0s (offset 0), right half 1.4s (offset 2.0 > dur2 1.4)
  const res = splitSegment(initialState, { segKey: 'seg_11', splitTime: 28.6 });
  assert.equal(res.applied, true);
  assert.equal(res.state.segments.length, 2);

  const [seg1, seg2] = res.state.segments;
  assert.equal(seg1.audioStartSec, 26.6);
  assert.equal(seg1.audioEndSec, 28.6);
  assert.equal(seg1.audioOffset, 0);
  assert.equal(seg1.audioDurationSec, 2.0);
  assert.equal(seg1.audioFileDurationSec, 3.4);
  assert.equal(seg1.originalAudioDuration, 3.4);
  assert.equal(seg1.rawAudioDur, 3.4);
  assert.equal('renderedEnd' in seg1, false);
  assert.equal('renderedDuration' in seg1, false);

  assert.equal(seg2.audioStartSec, 28.6);
  assert.equal(seg2.audioEndSec, 30.0);
  assert.equal(seg2.audioOffset, 2.0);
  assert.equal(seg2.audioDurationSec, 1.4);
  assert.equal(seg2.audioFileDurationSec, 3.4);
  assert.equal(seg2.originalAudioDuration, 3.4);
  assert.equal(seg2.rawAudioDur, 3.4);
  assert.equal('renderedEnd' in seg2, false);
  assert.equal('renderedDuration' in seg2, false);

  // Verify playback sync targets play both parts in order with no gap/repeat/doubling
  const t1End = computeSegmentAudioSyncTarget({ seg: seg1, now: 28.59, audioDuration: null });
  const t2Start = computeSegmentAudioSyncTarget({ seg: seg2, now: 28.6, audioDuration: null });
  const t2End = computeSegmentAudioSyncTarget({ seg: seg2, now: 29.99, audioDuration: null });
  assert.equal(t1End.effectiveSegEnd, 28.6);
  assert.equal(t2Start.baseStartOffset, 2.0);
  assert.equal(t2Start.expectedOffset, 2.0);
  assert.equal(t2Start.effectiveSegEnd, 30.0);
  assert.equal(t2Start.segAudioEndLimit, 3.4);
  assert.ok(Math.abs(t2End.expectedOffset - 3.39) < 0.02);

  // Splitting seg2 again keeps full 3.4s source duration and advances offset to 2.7s
  const res2 = splitSegment(res.state, { segKey: seg2._uid, splitTime: 29.3 });
  assert.equal(res2.applied, true);
  assert.equal(res2.state.segments.length, 3);
  const seg2b = res2.state.segments[2];
  assert.equal(seg2b.audioOffset, 2.7);
  assert.equal(seg2b.audioFileDurationSec, 3.4);
  assert.equal(seg2b.originalAudioDuration, 3.4);
  assert.equal(seg2b.rawAudioDur, 3.4);
});

test('splitSegment clamps seg2.audioOffset within known source file duration when audioEndSec exceeds MP3 length', () => {
  const state = {
    videoClips: [],
    segments: [
      {
        id: 1,
        _uid: 'oversized_seg',
        startSec: 10.0,
        endSec: 14.0,
        audioStartSec: 10.0,
        audioEndSec: 14.0,
        audioDurationSec: 2.0,
        finalAudioDuration: 2.0,
        audioFileDurationSec: 2.0,
        audioOffset: 0,
        audioUrl: '/uploads/s1/e1/seg_1.mp3',
        audioGenerated: true,
        khmer: 'សាកល្បង កាត់',
      },
    ],
  };

  // Split at 12.5s (2.5s after start, exceeding 2.0s source MP3)
  const res = splitSegment(state, { segKey: 'oversized_seg', splitTime: 12.5 });
  assert.equal(res.applied, true);
  const seg2 = res.state.segments[1];
  assert.ok(seg2.audioOffset <= 1.95, `Expected seg2.audioOffset <= 1.95, got ${seg2.audioOffset}`);
  assert.ok(seg2.audioOffset >= 0);
});

test('left-edge trimClip shifts audioOffset by (proposedStart - currentStart) * relSpeed, clamps, and deletes stale renderedEnd/renderedDuration', () => {
  const baseState = {
    videoClips: [],
    segments: [
      {
        id: 5,
        _uid: 'trim_seg_5',
        startSec: 10.0,
        endSec: 14.0,
        audioStartSec: 10.0,
        audioEndSec: 14.0,
        audioDurationSec: 4.0,
        finalAudioDuration: 4.0,
        audioFileDurationSec: 5.0,
        audioOffset: 0.5,
        speed: 1.25,
        audioFileSpeed: 1.0,
        renderedEnd: 14.0,
        renderedDuration: 4.0,
        audioUrl: '/uploads/s1/e1/seg_5.mp3',
        audioGenerated: true,
      },
    ],
  };

  // Trim left edge forward by +1.2s at 1.25x relative speed -> offset shifts by +1.5s (0.5 -> 2.0)
  const trimmedForward = trimClip(baseState, {
    clipId: 'trim_seg_5',
    edge: 'left',
    newTime: 11.2,
  });
  assert.equal(trimmedForward.applied, true);
  const segFwd = trimmedForward.state.segments[0];
  assert.equal(segFwd.audioStartSec, 11.2);
  assert.equal(segFwd.audioDurationSec, 2.8);
  assert.equal(segFwd.audioOffset, 2.0);
  assert.equal(segFwd.audioFileDurationSec, 5.0);
  assert.equal('renderedEnd' in segFwd, false);
  assert.equal('renderedDuration' in segFwd, false);

  // Trim left edge backward past offset 0 -> audioOffset clamps at 0
  const trimmedBack = trimClip(baseState, {
    clipId: 'trim_seg_5',
    edge: 'left',
    newTime: 9.0,
  });
  assert.equal(trimmedBack.applied, true);
  assert.equal(trimmedBack.state.segments[0].audioOffset, 0);
});

test('isSegmentPlaybackWindowActive with lookaheadSec=0.06 accepts clips admitted by 0.05s lookahead pre-roll', () => {
  const segStart = 28.6;
  const effectiveSegEnd = 30.0;
  // 45ms before segStart: inside syncSegmentAudiosAtTime's 0.05s lookahead, outside default 0.035s
  const liveTlNow = 28.555;
  assert.equal(isSegmentPlaybackWindowActive(liveTlNow, segStart, effectiveSegEnd), false);
  assert.equal(isSegmentPlaybackWindowActive(liveTlNow, segStart, effectiveSegEnd, 0.06), true);
});
