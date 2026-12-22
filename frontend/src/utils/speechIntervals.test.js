import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isPureNonSpeechSegment,
  extractProtectedNonSpeechIntervals,
  buildSpeakingIntervals,
  findIntervalAtTime,
} from './speechIntervals.js';
import { splitMixedVocalizationCue } from './translationQuality.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../..');

test('laugh cue between two speech cues with 100ms gap is NOT bridged or ducked', () => {
  const segments = [
    { id: 1, sourceStartSec: 8.0, sourceEndSec: 9.95, textZh: '你好', textKh: 'សួស្តី' },
    { id: 2, sourceStartSec: 10.0, sourceEndSec: 10.1, textZh: '哈哈哈', textKh: 'សំឡេងសើច' },
    { id: 3, sourceStartSec: 10.15, sourceEndSec: 12.0, textZh: '走吧', textKh: 'ទៅ' },
  ];

  const protectedIntervals = extractProtectedNonSpeechIntervals(segments, { preferSourceTiming: true });
  assert.deepEqual(protectedIntervals, [{ start: 10.0, end: 10.1 }]);

  const smartIntervals = buildSpeakingIntervals(segments, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });

  assert.equal(smartIntervals.length, 2, 'Speech cues must NOT merge across the 100ms laugh');
  assert.equal(Number(smartIntervals[0].start.toFixed(3)), 7.96);
  assert.equal(Number(smartIntervals[0].end.toFixed(3)), 10.0);
  assert.equal(Number(smartIntervals[1].start.toFixed(3)), 10.11);
  assert.equal(Number(smartIntervals[1].end.toFixed(3)), 12.06);
  assert.equal(findIntervalAtTime(smartIntervals, 10.05), false);

  // Also verify caller-provided protectedIntervals cannot be bridged with wider legacy merge gap
  const manualProtected = buildSpeakingIntervals(
    [segments[0], segments[2]],
    {
      padBeforeSeconds: 0.04,
      padAfterSeconds: 0.06,
      mergeGapSeconds: 0.25,
      protectedIntervals: [{ start: 10.0, end: 10.1 }],
      preferSourceTiming: true,
    }
  );
  assert.equal(manualProtected.length, 2);
  assert.equal(findIntervalAtTime(manualProtected, 10.05), false);
});

test('zero-gap adjacent laugh cue (ep_4 #14 43.6-45.0s) stays 100% outside speaking intervals', () => {
  const segments = [
    { id: 13, sourceStartSec: 41.2, sourceEndSec: 43.6, audioStartSec: 41.2, audioEndSec: 43.1, textZh: '你别过来', textKh: 'កុំមកជិតខ្ញុំ' },
    { id: 14, sourceStartSec: 43.6, sourceEndSec: 45.0, audioStartSec: 43.6, audioEndSec: 45.0, textZh: '啊', textKh: 'អា', keepOriginal: true },
    { id: 15, sourceStartSec: 45.0, sourceEndSec: 48.2, audioStartSec: 45.0, audioEndSec: 47.4, textZh: '我错了', textKh: 'ខ្ញុំខុសហើយ' },
  ];

  const smartIntervals = buildSpeakingIntervals(segments, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });

  assert.equal(smartIntervals.length, 2);
  assert.equal(Number(smartIntervals[0].start.toFixed(3)), 41.16);
  assert.equal(Number(smartIntervals[0].end.toFixed(3)), 43.6);
  assert.equal(Number(smartIntervals[1].start.toFixed(3)), 45.0);
  assert.equal(Number(smartIntervals[1].end.toFixed(3)), 48.26);

  // Every interior sample of [43.6, 45.0] (including 1ms from boundaries) must stay unducked
  for (const t of [43.601, 43.64, 44.3, 44.96, 44.999]) {
    assert.equal(findIntervalAtTime(smartIntervals, t), false, `Expected t=${t} outside speaking intervals`);
  }

  // Zero-gap ep_4 #23 (71.4-72.4s) & ep_19 #10-#11 (24.8-26.2s, 26.6-28.6s with 0.4s gap)
  const ep19Segments = [
    { id: 9, sourceStartSec: 23.0, sourceEndSec: 24.8, textZh: '看好了', textKh: 'មើលឱ្យច្បាស់' },
    { id: 10, sourceStartSec: 24.8, sourceEndSec: 26.2, textZh: '啊啊', textKh: 'សំឡេងឧទាន' },
    { id: 11, sourceStartSec: 26.6, sourceEndSec: 28.6, textZh: '啊', textKh: 'សំឡេងឧទាន' },
    { id: 12, sourceStartSec: 28.6, sourceEndSec: 30.0, textZh: '快跑', textKh: 'រត់លឿន' },
  ];
  const ep19Intervals = buildSpeakingIntervals(ep19Segments, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });
  assert.equal(ep19Intervals.length, 2);
  assert.equal(Number(ep19Intervals[0].end.toFixed(3)), 24.8);
  assert.equal(Number(ep19Intervals[1].start.toFixed(3)), 28.6);
  for (const t of [24.85, 25.5, 26.15, 26.65, 27.5, 28.55]) {
    assert.equal(findIntervalAtTime(ep19Intervals, t), false, `Expected ep_19 t=${t} outside speaking intervals`);
  }
});

test('skipTts: true and keepOriginal: true cues are excluded even when khmerText is filled, while Yeah/Yes/No/Okay stay spoken', () => {
  assert.equal(isPureNonSpeechSegment({ startSec: 1, endSec: 2, textZh: '你好', khmerText: 'សួស្តី', skipTts: true }), true);
  assert.equal(isPureNonSpeechSegment({ startSec: 1, endSec: 2, textZh: '啊', khmerText: 'អា', keepOriginal: true }), true);
  assert.equal(isPureNonSpeechSegment({ startSec: 1, endSec: 2, khmerText: 'ហាហាហា', keepOriginal: true }), true);

  // Short English dialogue cues must NEVER be dropped as non-speech
  for (const word of ['Yeah', 'Yeah.', 'Yes', 'No', 'Okay']) {
    assert.equal(isPureNonSpeechSegment({ startSec: 1, endSec: 2, textZh: word, khmerText: 'បាទ' }), false, word);
    assert.equal(isPureNonSpeechSegment({ startSec: 1, endSec: 2, textZh: word, khmerText: 'បាទ', keepOriginal: true }), false, `${word} + keepOriginal`);
  }

  const segments = [
    { id: 1, sourceStartSec: 1.0, sourceEndSec: 2.0, textZh: 'Yeah', khmerText: 'បាទ' },
    { id: 2, sourceStartSec: 2.5, sourceEndSec: 3.5, textZh: '你好', khmerText: 'សួស្តី', skipTts: true },
    { id: 3, sourceStartSec: 4.0, sourceEndSec: 5.0, textZh: '哼', khmerText: 'ហ៊ឹម', keepOriginal: true },
  ];
  const smartIntervals = buildSpeakingIntervals(segments, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });
  assert.deepEqual(
    smartIntervals.map((iv) => ({ start: Number(iv.start.toFixed(3)), end: Number(iv.end.toFixed(3)) })),
    [{ start: 0.96, end: 2.06 }]
  );
});

test('Smart-aligned padding (0.04 / 0.06 / 0.12) matches selectiveCleanBgmService defaults and Full warning banners exist', () => {
  const segments = [
    { id: 1, sourceStartSec: 5.0, sourceEndSec: 6.0, audioStartSec: 5.0, audioEndSec: 5.4, textZh: '今天天气不错', textKh: 'ថ្ងៃនេះអាកាសធាតុល្អ' },
    { id: 2, sourceStartSec: 6.2, sourceEndSec: 7.0, audioStartSec: 6.2, audioEndSec: 6.8, textZh: '我们出去走走', textKh: 'យើងចេញទៅដើរលេង' },
  ];

  // With padBefore=0.04, padAfter=0.06, mergeGap=0.12:
  // [4.96, 6.06] and [6.16, 7.06] -> gap is 0.10 < 0.12 -> merged to [4.96, 7.06]
  const smartIntervals = buildSpeakingIntervals(segments, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });
  assert.equal(smartIntervals.length, 1);
  assert.equal(Number(smartIntervals[0].start.toFixed(3)), 4.96);
  assert.equal(Number(smartIntervals[0].end.toFixed(3)), 7.06);

  // Larger non-bridge gap (0.25s between padded intervals -> stays split)
  const splitSegments = [
    { id: 1, sourceStartSec: 5.0, sourceEndSec: 6.0, textZh: '你好', textKh: 'សួស្តី' },
    { id: 2, sourceStartSec: 6.35, sourceEndSec: 7.0, textZh: '再见', textKh: 'លាហើយ' },
  ];
  const splitIntervals = buildSpeakingIntervals(splitSegments, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });
  assert.equal(splitIntervals.length, 2);
  assert.equal(Number(splitIntervals[0].end.toFixed(3)), 6.06);
  assert.equal(Number(splitIntervals[1].start.toFixed(3)), 6.31);

  const focusBarSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/components/dashboard/BatchStageFocusBar.jsx'), 'utf8');
  const cardsBarSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx'), 'utf8');
  const playerSyncSrc = fs.readFileSync(path.join(ROOT_DIR, 'frontend/src/components/player/usePlayerAudioSync.js'), 'utf8');

  for (const src of [focusBarSrc, cardsBarSrc]) {
    assert.ok(src.includes('🎯 កាត់តែសំឡេងនិយាយចិន (Smart)'));
    assert.ok(src.includes('🔇 កាត់ទាំងអស់ (Full)'));
    assert.ok(src.includes('data-testid="clean-bgm-full-warning"'));
    assert.ok(src.includes('⚠️ Full mode លុបសំឡេងសើច/យំ/SFX ដើមចេញ — ចង់រក្សាសំឡេងសើចដើម សូមប្រើ Smart mode (default)'));
    assert.ok(src.includes('លុបសំឡេងដើមទាំងអស់ រួមទាំងសំឡេងសើច យំ ដកដង្ហើម និង SFX'));
  }
  assert.ok(playerSyncSrc.includes('padBeforeSeconds: 0.04'));
  assert.ok(playerSyncSrc.includes('padAfterSeconds: 0.06'));
  assert.ok(playerSyncSrc.includes('mergeGapSeconds: 0.12'));
  assert.ok(playerSyncSrc.includes('protectNonSpeech: true'));
  assert.ok(playerSyncSrc.includes('preferSourceTiming: true'));
});

test('mixed-cue leading/trailing vocalSpans (ep_4 #15 & #19) stay protected outside Smart speaking intervals', () => {
  const segments = [
    {
      id: 14,
      sourceStartSec: 43.6,
      sourceEndSec: 45.0,
      textZh: '啊',
      textKh: 'សំឡេងឧទាន',
      keepOriginal: true,
    },
    {
      id: 15,
      sourceStartSec: 45.0,
      sourceEndSec: 48.2,
      textZh: '嘿嘿，你终于来了',
      textKh: 'ទីបំផុតអ្នកមកដល់ហើយ',
    },
    {
      id: 19,
      sourceStartSec: 60.4,
      sourceEndSec: 64.2,
      textZh: '我早就知道了，嘿嘿嘿',
      textKh: 'ខ្ញុំដឹងយូរហើយ',
    },
  ];

  const sp15 = splitMixedVocalizationCue(segments[1].textZh, segments[1].sourceStartSec, segments[1].sourceEndSec, { minSpanSec: 0.35 });
  const sp19 = splitMixedVocalizationCue(segments[2].textZh, segments[2].sourceStartSec, segments[2].sourceEndSec, { minSpanSec: 0.35 });
  assert.equal(sp15.split, true);
  assert.equal(sp19.split, true);

  const protectedIntervals = extractProtectedNonSpeechIntervals(segments, { preferSourceTiming: true });
  assert.equal(protectedIntervals.length, 2, 'ep_4 #14 + #15 leading span merge; #19 trailing span separate');
  assert.equal(Number(protectedIntervals[0].start.toFixed(3)), 43.6);
  assert.equal(Number(protectedIntervals[0].end.toFixed(3)), Number(sp15.vocalSpan.endSec.toFixed(3)));
  assert.equal(Number(protectedIntervals[1].start.toFixed(3)), Number(sp19.vocalSpan.startSec.toFixed(3)));
  assert.equal(Number(protectedIntervals[1].end.toFixed(3)), 64.2);

  const smartIntervals = buildSpeakingIntervals(segments, {
    padBeforeSeconds: 0.04,
    padAfterSeconds: 0.06,
    mergeGapSeconds: 0.12,
    protectNonSpeech: true,
    preferSourceTiming: true,
  });
  assert.equal(smartIntervals.length, 2);
  assert.equal(Number(smartIntervals[0].start.toFixed(3)), Number(sp15.vocalSpan.endSec.toFixed(3)));
  assert.equal(Number(smartIntervals[0].end.toFixed(3)), 48.26);
  assert.equal(Number(smartIntervals[1].start.toFixed(3)), 60.36);
  assert.equal(Number(smartIntervals[1].end.toFixed(3)), Number(sp19.vocalSpan.startSec.toFixed(3)));

  // Interior samples of both mixed-cue vocalSpans must stay 100% unducked
  for (const t of [45.001, (sp15.vocalSpan.startSec + sp15.vocalSpan.endSec) / 2, sp15.vocalSpan.endSec - 0.001, sp19.vocalSpan.startSec + 0.001, (sp19.vocalSpan.startSec + sp19.vocalSpan.endSec) / 2, 64.199]) {
    assert.equal(findIntervalAtTime(smartIntervals, t), false, `Expected mixed vocalSpan t=${t} outside speaking intervals`);
  }
  // Dialogue interiors stay ducked normally
  assert.equal(findIntervalAtTime(smartIntervals, 46.5), true);
  assert.equal(findIntervalAtTime(smartIntervals, 61.5), true);

  // Opting out via protectMixed: false skips mixed-cue splitting
  const pureOnly = extractProtectedNonSpeechIntervals(segments, {
    preferSourceTiming: true,
    protectMixed: false,
  });
  assert.deepEqual(pureOnly, [{ start: 43.6, end: 45.0 }]);
});
