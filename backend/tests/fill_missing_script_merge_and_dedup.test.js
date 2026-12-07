'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  mergeMissingSegments,
  deduplicateMergedSegments,
  deduplicateMergedSegmentsSync,
  mergeAndDeduplicateScriptSegments,
} = require('../services/pipeline/scriptMergeAndDedup');
const {
  detectDuplicateTranslations,
  computeKhmerSimilarity,
  deduplicateMergedSegments: stage6Dedup,
} = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const { reconcileSegmentsForFillMissingAndDedup } = require('../services/pipeline/pipelineTailRunner');
const { persistEpisodeScriptData } = require('../services/episode/episodeScriptPersist');
const { readEpisodeMetadataAsync } = require('../services/episode/episodeStorageAsync');
const { createPipelineWorkerHandler } = require('../services/pipeline/jobWorker');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const FRONTEND_SRC = path.join(ROOT_DIR, 'frontend', 'src');

test('1. fillMissing preserves existing segments (text, speaker, timing, manual edit, TTS) and fills missing gaps chronologically', async () => {
  const existingSegments = [
    {
      id: 1,
      segmentId: 1,
      startSec: 1.0,
      endSec: 3.0,
      originalChineseText: '你是谁？',
      khmerTranslatedText: 'តើឯងជានរណា? (កែដៃ)',
      khmerText: 'តើឯងជានរណា? (កែដៃ)',
      khmer: 'តើឯងជានរណា? (កែដៃ)',
      speaker: 'តួឯកប្រុស',
      voiceId: 'km-KH-PisethNeural',
      manualTextOverridden: true,
      audioUrl: '/uploads/projects/s1/episodes/ep_7/audio/seg_1.mp3',
      audioGenerated: true,
      ttsStatus: 'ready',
      speed: 1.15,
    },
    {
      id: 2,
      segmentId: 2,
      startSec: 10.0,
      endSec: 12.2,
      originalChineseText: '别过来！',
      khmerTranslatedText: 'កុំចូលមកជិតខ្ញុំ!',
      khmerText: 'កុំចូលមកជិតខ្ញុំ!',
      khmer: 'កុំចូលមកជិតខ្ញុំ!',
      speaker: 'តួឯកស្រី',
      voiceId: 'km-KH-SreymomNeural',
      audioUrl: '/uploads/projects/s1/episodes/ep_7/audio/seg_2.mp3',
      audioGenerated: true,
      ttsStatus: 'ready',
    },
  ];

  const scannedSegments = [
    // Overlaps existing #1 with slightly drifted timing & reworded translation -> MUST KEEP OLD #1
    {
      id: 1,
      startSec: 1.3,
      endSec: 3.2,
      originalChineseText: '你是谁',
      khmerTranslatedText: 'អ្នកជានរណា?',
      speaker: 'តួប្រុស 1',
      voiceId: 'km-KH-PisethNeural',
    },
    // Missed line inside gap [5.2 - 7.4] -> MUST INSERT
    {
      id: 2,
      startSec: 5.2,
      endSec: 7.4,
      originalChineseText: '我是来救你的医生。',
      khmerTranslatedText: 'ខ្ញុំជាគ្រូពេទ្យមកជួយអ្នកទេ។',
      speaker: 'គ្រូពេទ្យ',
      voiceId: 'km-KH-PisethNeural',
    },
    // Matches existing #2 by normalized Chinese text shifted slightly -> MUST KEEP OLD #2
    {
      id: 3,
      startSec: 12.5,
      endSec: 14.2,
      originalChineseText: '别过来',
      khmerTranslatedText: 'កុំមកជិត!',
      speaker: 'តួស្រី 1',
    },
    // Missed line at end [18.0 - 20.5] -> MUST INSERT
    {
      id: 4,
      startSec: 18.0,
      endSec: 20.5,
      originalChineseText: '快跟我去医院！',
      khmerTranslatedText: 'ឆាប់តាមខ្ញុំទៅមន្ទីរពេទ្យ!',
      speaker: 'គ្រូពេទ្យ',
    },
    // Legitimate repeated line far away [55.0 - 56.8] -> MUST INSERT (outside text match window)
    {
      id: 5,
      startSec: 55.0,
      endSec: 56.8,
      originalChineseText: '你是谁？',
      khmerTranslatedText: 'តើអ្នកជានរណា?',
      speaker: 'តួប្រុស 2',
    },
  ];

  const { segments, report } = await mergeAndDeduplicateScriptSegments(existingSegments, scannedSegments, {
    autoDeduplicate: true,
    markNewAudioOutdated: true,
  });

  assert.equal(segments.length, 5);
  assert.deepEqual(segments.map((s) => s.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(segments.map((s) => s.segmentId), [1, 2, 3, 4, 5]);

  // Existing #1 preserved completely
  assert.equal(segments[0].khmerTranslatedText, 'តើឯងជានរណា? (កែដៃ)');
  assert.equal(segments[0].speaker, 'តួឯកប្រុស');
  assert.equal(segments[0].startSec, 1.0);
  assert.equal(segments[0].manualTextOverridden, true);
  assert.equal(segments[0].audioUrl, '/uploads/projects/s1/episodes/ep_7/audio/seg_1.mp3');
  assert.equal(segments[0].speed, 1.15);

  // Gap line inserted at index 1 and marked pending TTS
  assert.equal(segments[1].startSec, 5.2);
  assert.equal(segments[1].khmerTranslatedText, 'ខ្ញុំជាគ្រូពេទ្យមកជួយអ្នកទេ។');
  assert.equal(segments[1].ttsStatus, 'pending');
  assert.equal(segments[1].audioOutdated, true);

  // Existing #2 preserved completely at index 2 (re-indexed id=3)
  assert.equal(segments[2].khmerTranslatedText, 'កុំចូលមកជិតខ្ញុំ!');
  assert.equal(segments[2].speaker, 'តួឯកស្រី');
  assert.equal(segments[2].audioUrl, '/uploads/projects/s1/episodes/ep_7/audio/seg_2.mp3');
  assert.equal(segments[2].ttsStatus, 'ready');

  // Trailing gap line + distant repeat both recovered
  assert.equal(segments[3].startSec, 18.0);
  assert.equal(segments[4].startSec, 55.0);

  // Clean report without internal tags leaked onto segments
  assert.equal(report.keptExistingCount, 2);
  assert.equal(report.addedCount, 3);
  assert.equal(report.skippedMatchedCount, 2);
  assert.equal(report.removedDuplicatesCount, 0);
  assert.equal(segments[0]._mergeOrigin, undefined);
  assert.equal(segments[0]._isExisting, undefined);
});

test('2. Two identical adjacent/overlapping segments -> 1 deleted, 1 kept (existing script strictly preferred)', async () => {
  const input = [
    {
      id: 1,
      startSec: 8.0,
      endSec: 9.8,
      originalChineseText: '我们快走吧！',
      khmerTranslatedText: 'ពួកយើងឆាប់ទៅ!',
      speaker: 'NewScan',
    },
    {
      id: 2,
      startSec: 10.2,
      endSec: 12.0,
      originalChineseText: '我们快走吧',
      khmerTranslatedText: 'ពួកយើងឆាប់ទៅ',
      speaker: 'OldSaved',
      audioUrl: '/uploads/old_seg.mp3',
    },
  ];

  // Even though index 0 appears earlier, index 1 is 'existing' so it MUST win
  const res = await deduplicateMergedSegments(input, {
    originByIndex: ['new', 'existing'],
  });

  assert.equal(res.segments.length, 1);
  assert.equal(res.removedCount, 1);
  assert.equal(res.segments[0].speaker, 'OldSaved');
  assert.equal(res.segments[0].audioUrl, '/uploads/old_seg.mp3');
  assert.equal(res.segments[0].id, 1);
  assert.equal(res.duplicateGroups.length, 1);
  assert.equal(res.duplicateGroups[0].size, 2);
  assert.equal(res.duplicateGroups[0].keptOrigin, 'existing');

  // Same origin: prefers cleaner, voiced, manual/complete segment
  const sameOriginRes = deduplicateMergedSegmentsSync([
    {
      id: 1,
      startSec: 2.0,
      endSec: 3.5,
      originalChineseText: '快走吧',
      khmerTranslatedText: 'ឆាប់ទៅ',
      reviewNeeded: true,
    },
    {
      id: 2,
      startSec: 3.8,
      endSec: 5.2,
      originalChineseText: '快走吧！',
      khmerTranslatedText: 'ឆាប់ទៅ',
      audioUrl: '/uploads/clean_voiced.mp3',
      audioGenerated: true,
    },
  ]);
  assert.equal(sameOriginRes.segments.length, 1);
  assert.equal(sameOriginRes.removedCount, 1);
  assert.equal(sameOriginRes.segments[0].audioUrl, '/uploads/clean_voiced.mp3');
});

test('3. Three duplicate segments (exact, near-lexical, and paraphrased same-meaning) -> 2 deleted, 1 kept', async () => {
  // 3A: 3 exact duplicates (middle one is existing -> keep middle, drop 2)
  const exactTriple = [
    { id: 1, startSec: 10.0, endSec: 11.5, originalChineseText: '太好了！', khmerTranslatedText: 'ល្អណាស់!' },
    { id: 2, startSec: 11.8, endSec: 13.2, originalChineseText: '太好了', khmerTranslatedText: 'ល្អណាស់', speaker: 'ExistingKeeper' },
    { id: 3, startSec: 13.6, endSec: 15.0, originalChineseText: '太好了。', khmerTranslatedText: 'ល្អណាស់។' },
  ];
  const exactRes = await deduplicateMergedSegments(exactTriple, {
    originByIndex: ['new', 'existing', 'new'],
  });
  assert.equal(exactRes.segments.length, 1);
  assert.equal(exactRes.removedCount, 2);
  assert.equal(exactRes.segments[0].speaker, 'ExistingKeeper');
  assert.equal(exactRes.duplicateGroups[0].size, 3);

  // 3B: 3 near-lexical Khmer duplicates -> 2 deleted, 1 kept
  const nearTriple = [
    { id: 1, startSec: 20.0, endSec: 22.0, originalChineseText: '我们赶紧离开这里吧', khmerTranslatedText: 'យើងឆាប់ចាកចេញពីកន្លែងនេះទៅ', speaker: 'KeeperOld' },
    { id: 2, startSec: 22.3, endSec: 24.0, originalChineseText: '我们赶紧离开这里', khmerTranslatedText: 'យើងឆាប់ចាកចេញពីកន្លែងនេះទៅភ្លាម' },
    { id: 3, startSec: 24.4, endSec: 26.0, originalChineseText: '赶紧离开这里吧', khmerTranslatedText: 'យើងឆាប់ចាកចេញពីកន្លែងនេះទៅឥឡូវ' },
  ];
  const nearRes = await deduplicateMergedSegments(nearTriple, {
    originByIndex: ['existing', 'new', 'new'],
  });
  assert.equal(nearRes.segments.length, 1);
  assert.equal(nearRes.removedCount, 2);
  assert.equal(nearRes.segments[0].speaker, 'KeeperOld');

  // 3C: 3 paraphrased same-meaning duplicates caught via Gemini aiClient semantic equivalence
  const mockAiClient = {
    models: {
      generateContent: async ({ contents }) => {
        const lines = String(contents).split('\n');
        const pairs = JSON.parse(lines[lines.length - 1]);
        return {
          text: JSON.stringify({
            results: pairs.map((p) => ({
              pairId: p.pairId,
              sameMeaning: true,
              confidence: 0.92,
            })),
          }),
        };
      },
    },
  };
  const paraphrasedTriple = [
    { id: 1, startSec: 30.0, endSec: 31.8, originalChineseText: '不要离开', khmerTranslatedText: 'សូមកុំចាកចេញអី' },
    { id: 2, startSec: 32.1, endSec: 33.8, originalChineseText: '别走', khmerTranslatedText: 'កុំទៅអី', speaker: 'OldParaphrase' },
    { id: 3, startSec: 34.2, endSec: 36.0, originalChineseText: '留下来陪我', khmerTranslatedText: 'នៅទីនេះសិនទៅ' },
  ];
  const semanticRes = await deduplicateMergedSegments(paraphrasedTriple, {
    originByIndex: ['new', 'existing', 'new'],
    aiClient: mockAiClient,
    modelName: 'gemini-3.5-flash-lite',
  });
  assert.equal(semanticRes.segments.length, 1);
  assert.equal(semanticRes.removedCount, 2);
  assert.equal(semanticRes.segments[0].speaker, 'OldParaphrase');
  assert.ok(semanticRes.semanticChecksCount >= 2);
  assert.ok(semanticRes.semanticMatchesCount >= 2);
  assert.ok(semanticRes.duplicateGroups[0].reasons.includes('semantic_same_meaning'));
});

test('4. Distinct adjacent lines, opposite negation polarity, and distant repeats are NOT deleted', async () => {
  const distinctSegments = [
    { id: 1, startSec: 1.0, endSec: 2.5, originalChineseText: '你是谁？', khmerTranslatedText: 'តើអ្នកជានរណា?' },
    { id: 2, startSec: 2.8, endSec: 4.5, originalChineseText: '我是王医生。', khmerTranslatedText: 'ខ្ញុំជាគ្រូពេទ្យវ៉ាង។' },
    // Opposite negation polarity right next to each other -> MUST NOT collapse!
    { id: 3, startSec: 5.0, endSec: 6.2, originalChineseText: '我去医院。', khmerTranslatedText: 'ខ្ញុំទៅមន្ទីរពេទ្យ។' },
    { id: 4, startSec: 6.4, endSec: 7.8, originalChineseText: '我不去医院。', khmerTranslatedText: 'ខ្ញុំមិនទៅមន្ទីរពេទ្យទេ។' },
    // Distant legitimate repeat (> 3.0s gap) -> MUST NOT collapse!
    { id: 5, startSec: 18.0, endSec: 19.5, originalChineseText: '你是谁？', khmerTranslatedText: 'តើអ្នកជានរណា?' },
  ];

  const seenNegationPairs = [];
  const res = await deduplicateMergedSegments(distinctSegments, {
    semanticEquivalenceFn: async (pairs) => {
      for (const p of pairs) {
        if ((p.cnA.includes('我去') && p.cnB.includes('我不去')) || (p.cnB.includes('我去') && p.cnA.includes('我不去'))) {
          seenNegationPairs.push(p);
        }
      }
      return pairs.map((p) => ({ pairId: p.pairId, sameMeaning: false, confidence: 0.95 }));
    },
  });

  assert.equal(seenNegationPairs.length, 0, 'Negation-polarity opposite pair must be rejected deterministically');
  assert.equal(res.segments.length, 5);
  assert.equal(res.removedCount, 0);

  // Fail-open safety: throwing semantic checker must keep distinct lines without crashing
  const failOpenRes = await deduplicateMergedSegments(distinctSegments.slice(0, 2), {
    semanticEquivalenceFn: async () => {
      throw new Error('Transient 503');
    },
  });
  assert.equal(failOpenRes.segments.length, 2);
  assert.equal(failOpenRes.removedCount, 0);
});

test('5. Fast-paced back-to-back distinct missing line right after existing short cue is still recovered', () => {
  const existing = [
    { id: 1, startSec: 10.0, endSec: 11.0, originalChineseText: '你是谁？', khmerTranslatedText: 'អ្នកជានរណា?' },
  ];
  const scanned = [
    { id: 1, startSec: 10.0, endSec: 11.0, originalChineseText: '你是谁？', khmerTranslatedText: 'តើអ្នកជានរណា?' },
    { id: 2, startSec: 11.1, endSec: 12.6, originalChineseText: '我是来救你的。', khmerTranslatedText: 'ខ្ញុំមកជួយអ្នក។' },
  ];
  const merged = mergeMissingSegments(existing, scanned);
  assert.equal(merged.segments.length, 2);
  assert.equal(merged.segments[0].khmerTranslatedText, 'អ្នកជានរណា?');
  assert.equal(merged.segments[1].khmerTranslatedText, 'ខ្ញុំមកជួយអ្នក។');
});

test('6. persistEpisodeScriptData preserves shifted existing TTS audio after fillMissing re-index', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fill-missing-persist-'));
  try {
    const seriesId = 'series_test';
    const epId = 'ep_7';
    const seriesDir = path.join(tmpDir, seriesId);
    const epDir = path.join(seriesDir, 'episodes', epId);
    fs.mkdirSync(path.join(epDir, 'audio'), { recursive: true });

    const oldSegments = [
      {
        id: 1,
        segmentId: 1,
        startSec: 1.0,
        endSec: 2.8,
        originalChineseText: '你好',
        khmerTranslatedText: 'សួស្តី',
        khmerText: 'សួស្តី',
        khmer: 'សួស្តី',
        audioUrl: '/uploads/projects/series_test/episodes/ep_7/audio/seg_1.mp3',
        audioGenerated: true,
        ttsStatus: 'ready',
      },
      {
        id: 2,
        segmentId: 2,
        startSec: 10.0,
        endSec: 12.0,
        originalChineseText: '再见',
        khmerTranslatedText: 'លាហើយ',
        khmerText: 'លាហើយ',
        khmer: 'លាហើយ',
        audioUrl: '/uploads/projects/series_test/episodes/ep_7/audio/seg_2.mp3',
        audioGenerated: true,
        ttsStatus: 'ready',
      },
    ];
    const epData = {
      id: epId,
      episodeNumber: 7,
      title: 'EP7',
      status: 'translated',
      audioGenerated: true,
      hasAudio: true,
      audioOutdated: false,
      fullAudioUrl: '/uploads/projects/series_test/episodes/ep_7/audio/master.mp3',
      scriptData: { mode: 'dialogue', segments: oldSegments, totalSegments: 2, hasScript: true },
    };
    fs.writeFileSync(path.join(epDir, 'episode-data.json'), JSON.stringify(epData, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(seriesDir, 'series.json'),
      JSON.stringify({ id: seriesId, title: 'Test', episodes: [{ id: epId, episodeNumber: 7, title: 'EP7' }] }, null, 2),
      'utf8'
    );

    // Case A: No lines added / removed -> master fullAudioUrl remains valid
    const noChange = await reconcileSegmentsForFillMissingAndDedup({
      freshSegments: [
        { id: 1, startSec: 1.1, endSec: 2.9, originalChineseText: '你好', khmerTranslatedText: 'ជម្រាបសួរ' },
        { id: 2, startSec: 10.1, endSec: 12.1, originalChineseText: '再见', khmerTranslatedText: 'លាហើយណា' },
      ],
      fillMissing: true,
      autoDeduplicate: true,
      existingSegmentsOverride: oldSegments,
    });
    await persistEpisodeScriptData({
      seriesId,
      episodeId: epId,
      scriptData: { mode: 'dialogue', segments: noChange.segments, fillMissingReport: noChange.fillMissingReport },
      fillMissingMergeInfo: noChange.fillMissingReport,
      projectsDir: tmpDir,
    });
    const afterNoChange = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpDir, skipDiskHydration: true });
    assert.equal(afterNoChange.fullAudioUrl, '/uploads/projects/series_test/episodes/ep_7/audio/master.mp3');
    assert.equal(Boolean(afterNoChange.audioOutdated), false);

    // Case B: Insert missed line at 5.0s -> old #2 shifts from id=2 to id=3; its TTS MUST stay fresh!
    const withGap = await reconcileSegmentsForFillMissingAndDedup({
      freshSegments: [
        { id: 1, startSec: 1.0, endSec: 2.8, originalChineseText: '你好', khmerTranslatedText: 'សួស្តី' },
        { id: 2, startSec: 5.0, endSec: 7.0, originalChineseText: '等一下', khmerTranslatedText: 'ឈប់សិន' },
        { id: 3, startSec: 10.0, endSec: 12.0, originalChineseText: '再见', khmerTranslatedText: 'លាហើយ' },
      ],
      fillMissing: true,
      autoDeduplicate: true,
      existingSegmentsOverride: oldSegments,
    });
    await persistEpisodeScriptData({
      seriesId,
      episodeId: epId,
      scriptData: { mode: 'dialogue', segments: withGap.segments, fillMissingReport: withGap.fillMissingReport },
      fillMissingMergeInfo: withGap.fillMissingReport,
      projectsDir: tmpDir,
    });
    const afterGap = await readEpisodeMetadataAsync(seriesId, epId, { projectsDir: tmpDir, skipDiskHydration: true });
    assert.equal(afterGap.scriptData.segments.length, 3);
    assert.equal(afterGap.scriptData.segments[0].ttsStatus, 'ready');
    assert.equal(afterGap.scriptData.segments[0].audioOutdated, undefined);
    assert.equal(afterGap.scriptData.segments[1].khmerTranslatedText, 'ឈប់សិន');
    assert.equal(afterGap.scriptData.segments[1].audioOutdated, true);
    assert.equal(afterGap.scriptData.segments[2].id, 3);
    assert.equal(afterGap.scriptData.segments[2].khmerTranslatedText, 'លាហើយ');
    assert.equal(afterGap.scriptData.segments[2].ttsStatus, 'ready');
    assert.equal(afterGap.scriptData.segments[2].audioGenerated, true);
    assert.equal(afterGap.fullAudioUrl, null);
    assert.equal(afterGap.audioOutdated, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. jobWorker forwards fillMissing & autoDeduplicate without force=true and clears forceFreshScan on retry', async () => {
  const tmpVideo = path.join(os.tmpdir(), `fill-missing-vid-${Date.now()}.mp4`);
  fs.writeFileSync(tmpVideo, 'fake');
  try {
    const captured = [];
    const handler = createPipelineWorkerHandler(
      { getJobSignal: () => null },
      {
        extractAllGeminiKeys: () => ['test-key'],
        runDubbingPipeline: async (args) => {
          captured.push(args);
          return { success: true, segments: [] };
        },
      }
    );

    await handler({
      jobId: 'job_fm_1',
      seriesId: 's1',
      episodeId: 'ep_7',
      videoPath: tmpVideo,
      mode: 'dialogue',
      retryPolicy: { retryCount: 0 },
      config: { fillMissing: true, autoDeduplicate: true, force: false },
    });
    await handler({
      jobId: 'job_fm_2',
      seriesId: 's1',
      episodeId: 'ep_7',
      videoPath: tmpVideo,
      mode: 'dialogue',
      retryPolicy: { retryCount: 1 },
      config: { fillMissing: true, autoDeduplicate: true, force: false },
    });

    assert.equal(captured[0].force, false);
    assert.equal(captured[0].fillMissing, true);
    assert.equal(captured[0].autoDeduplicate, true);
    assert.equal(captured[0].forceFreshScan, true);
    assert.equal(captured[1].fillMissing, true);
    assert.equal(captured[1].forceFreshScan, false);
  } finally {
    fs.rmSync(tmpVideo, { force: true });
  }
});

test('8. Frontend adapter, UI button, and runner wiring + detectDuplicateTranslations backward compatibility', async () => {
  const adapterUrl = pathToFileURL(
    path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'dubbingExecutionAdapter.js')
  ).href;
  const { normalizeDubbingOptions } = await import(adapterUrl);

  const normFill = normalizeDubbingOptions(
    { id: 'ep_7', videoPath: '/v.mp4' },
    'translate',
    { fillMissing: true }
  );
  assert.equal(normFill.fillMissing, true);
  assert.equal(normFill.autoDeduplicate, true);
  assert.equal(normFill.force, false);
  assert.equal(normFill.confirmed, false);

  const focusBar = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'dashboard', 'BatchStageFocusBar.jsx'), 'utf8');
  const singleRunners = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'singleEpisodeRunners.js'), 'utf8');
  const runnerCtx = fs.readFileSync(path.join(FRONTEND_SRC, 'features', 'dubbing-runner', 'DubbingRunnerContext.jsx'), 'utf8');

  assert.ok(focusBar.includes('data-testid="top-btn-fill-missing-script"'));
  assert.ok(focusBar.includes('បំពេញកន្លែងបាត់'));
  assert.match(focusBar, /fillMissing:\s*true[\s\S]*autoDeduplicate:\s*true/);
  assert.ok(singleRunners.includes('if (hasScript && !norm.force && !norm.fillMissing)'));
  assert.match(singleRunners, /fillMissing:\s*true/);
  assert.match(singleRunners, /autoDeduplicate:\s*Boolean\(norm\.autoDeduplicate\)/);
  assert.match(runnerCtx, /else if \(options\.fillMissing\)/);

  // Stage 6 re-exports & detectDuplicateTranslations stay backward-compatible and non-destructive
  assert.equal(typeof stage6Dedup, 'function');
  assert.equal(computeKhmerSimilarity('សួស្តី', 'សួស្តី'), 1.0);
  const flagged = detectDuplicateTranslations([
    { id: 1, originalChineseText: '你好', khmerTranslatedText: 'សួស្តី' },
    { id: 2, originalChineseText: '再见', khmerTranslatedText: 'សួស្តី' },
  ]);
  assert.equal(flagged.length, 2);
  assert.equal(flagged[1].translationWarning, 'POTENTIAL_DUPLICATE_TRANSLATION');
  assert.equal(flagged[1].reviewNeeded, true);
});
