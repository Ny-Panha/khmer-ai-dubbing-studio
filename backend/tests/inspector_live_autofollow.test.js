import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveSegmentAtTime,
  resolveSegmentTimeBounds,
} from '../../frontend/src/utils/timelineUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '../..');

describe('Inspector Live Playhead Auto-Follow & Timeline Bounds Sync', () => {
  it('1. resolveSegmentTimeBounds prioritizes placed audioStartSec and speed-aware duration over stale startSec/endSec', () => {
    // Auto-Fit v3 Smart Ripple segment: audio shifted right past original subtitle slot
    const rippledSeg = {
      id: 104,
      startSec: 254.0,
      endSec: 255.2,
      audioStartSec: 254.7,
      audioEndSec: 256.7,
      rawAudioDurationSec: 2.8,
      speed: 1.4,
      audioFileSpeed: 1.0,
      finalAudioDuration: 2.0,
    };

    const bounds = resolveSegmentTimeBounds(rippledSeg);
    assert.equal(bounds.start, 254.7);
    assert.equal(bounds.end, 256.7);

    // Text-only pre-TTS segment falls back cleanly to startSec/endSec
    const textOnlySeg = { id: 1, startSec: 10.0, endSec: 14.5 };
    assert.deepEqual(resolveSegmentTimeBounds(textOnlySeg), { start: 10.0, end: 14.5 });

    // User-trimmed clip honors explicit audioEndSec
    const trimmedSeg = {
      id: 2,
      startSec: 20.0,
      endSec: 25.0,
      audioStartSec: 20.0,
      audioEndSec: 21.8,
      audioDurationSec: 1.8,
      rawAudioDur: 3.4,
      userTrimmed: true,
    };
    assert.deepEqual(resolveSegmentTimeBounds(trimmedSeg), { start: 20.0, end: 21.8 });
  });

  it('2. resolveSegmentAtTime tracks #103 -> Gap -> #104 -> #105 transitions accurately including Smart Ripple & Gaps', () => {
    const segments = [
      {
        id: 103,
        startSec: 251.6,
        endSec: 253.8,
        audioStartSec: 251.6,
        audioEndSec: 253.9,
        finalAudioDuration: 2.3,
        khmerText: 'អ្នកដាក់ពាក្យប្ដឹងគឺជាអ្នកបញ្ញើទំនិញ។',
      },
      {
        id: 104,
        startSec: 254.0,
        endSec: 255.0,
        audioStartSec: 254.7,
        audioEndSec: 256.7,
        finalAudioDuration: 2.0,
        khmerText: 'គាត់អះអាងថាធ្លាប់សង្គ្រោះកញ្ជ្រោងមួយក្បាល។',
      },
      {
        id: 105,
        startSec: 256.9,
        endSec: 258.2,
        audioStartSec: 256.9,
        audioEndSec: 258.2,
        finalAudioDuration: 1.3,
      },
    ];

    assert.equal(resolveSegmentAtTime(segments, 252.5)?.id, 103);
    // Gap between #103 (ends 253.9) and #104 (audio starts 254.7)
    assert.equal(resolveSegmentAtTime(segments, 254.2), null);
    // Playhead at 04:15.48 (255.48s) is past original endSec (255.0) but inside placed #104 voice clip (254.7..256.7)
    assert.equal(resolveSegmentAtTime(segments, 255.48)?.id, 104);
    // Transition into #105
    assert.equal(resolveSegmentAtTime(segments, 257.1)?.id, 105);
  });

  it('3. VoiceSettings.jsx subscribes to subscribePlayhead for live Inspector auto-follow with startTransition and typing protection', () => {
    const src = fs.readFileSync(
      path.join(rootDir, 'frontend/src/components/voice/VoiceSettings.jsx'),
      'utf8'
    );

    assert.ok(
      src.includes("import { resolveSegmentAtTime, resolveSegmentTimeBounds } from '../../utils/timelineUtils'"),
      'VoiceSettings.jsx must import resolveSegmentAtTime and resolveSegmentTimeBounds'
    );
    assert.ok(
      src.includes('const unsubscribe = subscribePlayhead((liveTime) =>'),
      'VoiceSettings.jsx must subscribe to subscribePlayhead during playback'
    );
    assert.ok(
      src.includes('startTransition(() => {\n        setLivePlaybackSegId(segKey);') ||
      src.includes('startTransition(() => {\r\n        setLivePlaybackSegId(segKey);'),
      'VoiceSettings.jsx must update livePlaybackSegId inside startTransition so 60fps playback never stutters'
    );
    assert.ok(
      src.includes('LIVE_INSPECTOR_FOLLOW_THROTTLE_MS = 120') &&
      src.includes('scheduleInspectorFollow(segKey)') &&
      src.includes('followUpdate.timeout = setTimeout('),
      'Inspector auto-follow updates must be throttled to one transition per 120ms during playback'
    );
    assert.ok(
      src.includes('liveFollowSkippedWhileTypingRef.current = true;') &&
      src.includes("document.addEventListener('focusout', handleFocusOut)"),
      'VoiceSettings.jsx must freeze auto-follow while typing in Inspector and catch up on focusout'
    );
    assert.ok(
      !src.includes('effectiveSelectedSegmentId = (isPlaying && livePlaybackSegId !== null && livePlaybackSegId !== undefined && !isEditingTextarea)'),
      'effectiveSelectedSegmentId must not snap back to stale selectedSegmentId when user focuses Inspector textarea during playback'
    );
  });

  it('4. TimelineEditor hides ghost trim handles on non-selected clips and usePlaybackEngine resets monotonic clamp on seek', () => {
    const editorSrc = fs.readFileSync(
      path.join(rootDir, 'frontend/src/components/timeline/TimelineEditor.jsx'),
      'utf8'
    );
    const cssSrc = fs.readFileSync(
      path.join(rootDir, 'frontend/src/components/timeline/TimelineEditor.css'),
      'utf8'
    );
    const engineSrc = fs.readFileSync(
      path.join(rootDir, 'frontend/src/hooks/usePlaybackEngine.js'),
      'utf8'
    );

    assert.ok(
      editorSrc.includes('const { start: sStart, end: sEnd } = resolveSegmentTimeBounds(activeSeg);'),
      'TimelineEditor must use resolveSegmentTimeBounds for playhead auto-follow cache bounds'
    );
    assert.ok(
      cssSrc.includes('.voice-segment-block:not(.selected) > .clip-trim-handle'),
      'TimelineEditor.css must hide trim handles when DOM .selected moves to the next clip during playback'
    );
    assert.ok(
      engineSrc.includes('lastMappedTlTimeRef.current = clamped;\n      lastMappedIdxRef.current = 0;') ||
      engineSrc.includes('lastMappedTlTimeRef.current = clamped;\r\n      lastMappedIdxRef.current = 0;'),
      'usePlaybackEngine.handleSeek must reset monotonic mapping refs so backward seeks during playback update subscribers immediately'
    );
  });
});
