'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { reconcileTimelineEvidence } = require('../services/pipeline/stages/stage5_reconcileTimelineEvidence');
const { DEFAULT_OCR_ROI } = require('../services/ocr/localChineseOcrService');
const {
  deriveRoiFromSubtitleBlurRegion,
  resolveSubtitleOcrRoi,
  resolveOcrRoi,
} = require('../services/ocr/ocrRoiResolver');
const {
  OCR_SCOPE_VERSION,
  getOcrCachePath,
  getOcrCheckpointPath,
} = require('../services/pipeline/stages/stage3VisionBatchRunner');
const {
  classifyTextEvent,
  isNonSpokenMetadataCategory,
} = require('../utils/textEventClassifier');
const { resolvePythonBinary } = require('../services/audioSeparationService');

test('Stage 5 Dual-Evidence Gate: 1+1 kept, 1+0 visual_only dropped, 0+1 audio_only dropped with diagnostic counts', async () => {
  const visualSegments = [
    {
      sourceCueId: 'cue_v_ok',
      startSec: 1.0,
      endSec: 3.0,
      duration: 2.0,
      originalChineseText: '快走吧这里很危险',
      position: 'bottom_subtitle',
    },
    {
      sourceCueId: 'cue_v_credit',
      startSec: 6.0,
      endSec: 9.0,
      duration: 3.0,
      originalChineseText: '曲: Suno AI',
      position: 'bottom_subtitle',
    },
    {
      sourceCueId: 'cue_v_watermark',
      startSec: 11.0,
      endSec: 14.0,
      duration: 3.0,
      originalChineseText: '万象短剧',
      position: 'bottom_subtitle',
    },
    {
      sourceCueId: 'cue_v_silent_sign',
      startSec: 16.0,
      endSec: 18.5,
      duration: 2.5,
      originalChineseText: '严禁烟火请勿靠近',
      position: 'bottom_subtitle',
    },
  ];

  const audioSegments = [
    {
      startSec: 1.05,
      endSec: 2.95,
      duration: 1.9,
      spokenChineseText: '快走吧这里很危险',
      speakerId: 'spk_hero',
      audioGender: 'male',
      acousticGender: 'male',
      acousticF0: 124,
      acousticConfidence: 0.91,
    },
    {
      startSec: 22.0,
      endSec: 25.0,
      duration: 3.0,
      spokenChineseText: '背景插曲唱着遥远的梦',
      speakerId: 'spk_singer',
      audioGender: 'female',
      acousticGender: 'female',
      acousticF0: 235,
      acousticConfidence: 0.85,
    },
    {
      startSec: 27.0,
      endSec: 29.0,
      duration: 2.0,
      spokenChineseText: '路人甲乙丙闲聊声',
      speakerId: 'spk_crowd',
      audioGender: 'male',
      acousticGender: 'male',
      acousticF0: 140,
      acousticConfidence: 0.72,
    },
  ];

  const result = await reconcileTimelineEvidence({
    visualSegments,
    audioSegments,
    durationSec: 35,
  });

  assert.equal(result.reconciliationMeta.dualEvidenceGateActive, true);
  assert.equal(result.reconciledSegments.length, 1, 'Only 1+1 verified dialogue segment must survive');
  assert.equal(result.reconciledSegments[0].originalChineseText, '快走吧这里很危险');
  assert.equal(result.reconciledSegments[0].evidenceSource, 'audio_and_ocr');
  assert.equal(result.reconciledSegments[0].speakerId, 'spk_hero');
  assert.equal(result.reconciliationMeta.droppedVisualOnlyCount, 3, 'Must record all 3 dropped 1+0 visual_only items');
  assert.equal(result.reconciliationMeta.droppedAudioOnlyCount, 2, 'Must record both dropped 0+1 audio_only items');
});

test('Stage 5 Loud-BGM Speech-Presence Fallback: keeps centered bottom OCR text when overlapping active speech mishears Hanzi, while rejecting title_card', async () => {
  const visualSegments = [
    {
      sourceCueId: 'cue_bgm_overlap',
      startSec: 10.0,
      endSec: 12.4,
      duration: 2.4,
      originalChineseText: '小心后面有埋伏快闪开',
      position: 'bottom_subtitle',
      textRegion: 'center_bottom',
    },
    {
      sourceCueId: 'cue_bgm_near_gap',
      startSec: 15.0,
      endSec: 16.8,
      duration: 1.8,
      originalChineseText: '接住我的剑',
      position: 'bottom_subtitle',
      textRegion: 'center_bottom',
    },
    {
      sourceCueId: 'cue_title_unrelated',
      startSec: 20.0,
      endSec: 23.0,
      duration: 3.0,
      originalChineseText: '青云宗外门',
      position: 'title_card',
      orientation: 'vertical',
      textRegion: 'left_vertical',
    },
  ];

  const audioSegments = [
    {
      // ASR completely garbled Hanzi under loud fight BGM/SFX, but overlaps 2.0s >= 0.15s
      startSec: 10.2,
      endSec: 12.2,
      duration: 2.0,
      spokenChineseText: '轰隆风声大作杂音',
      speakerId: 'spk_warrior',
      audioGender: 'male',
      acousticGender: 'male',
      acousticF0: 130,
      acousticConfidence: 0.88,
    },
    {
      // Speech interval shifted by 0.30s (within ±0.45s tolerance)
      startSec: 17.1,
      endSec: 18.2,
      duration: 1.1,
      spokenChineseText: '噼里啪啦杂声',
      speakerId: 'spk_heroine',
      audioGender: 'female',
      acousticGender: 'female',
      acousticF0: 228,
      acousticConfidence: 0.86,
    },
    {
      // Unrelated speech overlapping a title_card must NOT falsely verify the title_card
      startSec: 20.5,
      endSec: 22.5,
      duration: 2.0,
      spokenChineseText: '完全不同的话语',
      speakerId: 'spk_other',
      audioGender: 'male',
      acousticGender: 'male',
      acousticF0: 120,
      acousticConfidence: 0.85,
    },
  ];

  const result = await reconcileTimelineEvidence({
    visualSegments,
    audioSegments,
    durationSec: 30,
  });

  assert.equal(result.reconciledSegments.length, 2, 'Both Loud-BGM bottom subtitles must survive; unmatched title_card and unrelated audio drop');
  assert.equal(result.reconciliationMeta.loudBgmFallbackCount, 2);

  const seg1 = result.reconciledSegments[0];
  assert.equal(seg1.originalChineseText, '小心后面有埋伏快闪开', 'Must preserve clean OCR Chinese text');
  assert.equal(seg1.speakerId, 'spk_warrior');
  assert.equal(seg1.voiceGender, 'male');
  assert.equal(seg1.evidenceSource, 'audio_and_ocr');
  assert.equal(seg1.resolutionSource, 'loud_bgm_ocr_speech_presence');

  const seg2 = result.reconciledSegments[1];
  assert.equal(seg2.originalChineseText, '接住我的剑', 'Must preserve clean OCR text for ±0.45s speech interval');
  assert.equal(seg2.speakerId, 'spk_heroine');
  assert.equal(seg2.voiceGender, 'female');
  assert.equal(seg2.evidenceSource, 'audio_and_ocr');

  assert.equal(result.reconciliationMeta.droppedVisualOnlyCount, 1, 'Unmatched title_card must be dropped');
  assert.equal(result.reconciliationMeta.droppedAudioOnlyCount, 1, 'Unmatched audio during title_card must be dropped');
});

test('Stage 5 Safe Fallback: automatically bypasses strict 1+1 drops when visualSegments or audioSegments is empty', async () => {
  // Case A: Raw unsubtitled video (visualSegments = []) -> keeps audioSegments
  const rawAudioRes = await reconcileTimelineEvidence({
    visualSegments: [],
    audioSegments: [
      {
        startSec: 2.0,
        endSec: 4.0,
        duration: 2.0,
        spokenChineseText: '今天天气不错',
        speakerId: 'spk_1',
        audioGender: 'male',
        acousticF0: 125,
        acousticConfidence: 0.9,
      },
    ],
    durationSec: 10,
  });
  assert.equal(rawAudioRes.reconciliationMeta.dualEvidenceGateActive, false);
  assert.equal(rawAudioRes.reconciledSegments.length, 1);
  assert.equal(rawAudioRes.reconciledSegments[0].originalChineseText, '今天天气不错');
  assert.equal(rawAudioRes.reconciliationMeta.droppedAudioOnlyCount, 0);

  // Case B: Stage 4 error / silent audio (audioSegments = []) -> keeps visualSegments
  const silentVisualRes = await reconcileTimelineEvidence({
    visualSegments: [
      {
        sourceCueId: 'cue_vis_only',
        startSec: 3.0,
        endSec: 5.0,
        duration: 2.0,
        originalChineseText: '我们走吧',
        position: 'bottom_subtitle',
      },
    ],
    audioSegments: [],
    durationSec: 10,
  });
  assert.equal(silentVisualRes.reconciliationMeta.dualEvidenceGateActive, false);
  assert.equal(silentVisualRes.reconciledSegments.length, 1);
  assert.equal(silentVisualRes.reconciledSegments[0].originalChineseText, '我们走吧');
  assert.equal(silentVisualRes.reconciliationMeta.droppedVisualOnlyCount, 0);
});

test('OCR Safe-Zone ROI defaults (0.80..0.97, 0.12..0.88) and bottom blur/delogo/mask region derivation with padding', () => {
  assert.deepEqual(DEFAULT_OCR_ROI, {
    roiYMin: 0.80,
    roiYMax: 0.97,
    roiXMin: 0.12,
    roiXMax: 0.88,
  });

  // Valid bottom subtitle blur region (y >= 0.65, height <= 0.30) -> ±0.02 vertical, ±0.04 horizontal
  const derived = deriveRoiFromSubtitleBlurRegion({ x: 0.15, y: 0.82, width: 0.70, height: 0.12 });
  assert.deepEqual(derived, {
    roiYMin: 0.80,
    roiYMax: 0.96,
    roiXMin: 0.11,
    roiXMax: 0.89,
    source: 'blur_region',
  });

  // Top-right watermark blur box (y < 0.65) or huge full-screen box (height > 0.30) -> ignored
  assert.equal(deriveRoiFromSubtitleBlurRegion({ x: 0.75, y: 0.05, width: 0.20, height: 0.08 }), null);
  assert.equal(deriveRoiFromSubtitleBlurRegion({ x: 0.10, y: 0.66, width: 0.80, height: 0.34 }), null);

  // Saved episode delogoRegions picked up via resolveSubtitleOcrRoi
  const fromSeries = resolveSubtitleOcrRoi({
    seriesId: 'series_demo',
    episodeId: 'ep_3',
    loadSeriesMetadataFn: () => ({
      id: 'series_demo',
      episodes: [
        {
          id: 'ep_3',
          delogoRegions: [
            { x: 0.80, y: 0.04, width: 0.16, height: 0.07 }, // top logo -> ignored
            { x: 0.18, y: 0.84, width: 0.64, height: 0.10 }, // bottom subtitle blur -> used
          ],
        },
      ],
    }),
  });
  assert.equal(fromSeries.source, 'blur_region');
  assert.equal(fromSeries.roiYMin, 0.82);
  assert.equal(fromSeries.roiYMax, 0.96);
  assert.equal(fromSeries.roiXMin, 0.14);
  assert.equal(fromSeries.roiXMax, 0.86);

  // Without saved bottom blur region -> tightened defaults
  const fallback = resolveSubtitleOcrRoi({});
  assert.equal(fallback.source, 'default');
  assert.equal(fallback.roiYMin, 0.80);
  assert.equal(fallback.roiYMax, 0.97);
  assert.equal(fallback.roiXMin, 0.12);
  assert.equal(fallback.roiXMax, 0.88);
});

test('Python OCR worker defaults, single-item off-center/vertical watermark rejection (len==1), and credit/watermark keyword filter', () => {
  const pyBin = resolvePythonBinary();
  const workerDir = path.resolve(__dirname, '../workers');
  const pyScript = `
import sys, json
sys.path.insert(0, ${JSON.stringify(workerDir)})
import local_chinese_ocr_worker as w

# 1. Verify tightened default CLI ROI arguments
sys.argv = ["local_chinese_ocr_worker.py"]
args = w.parse_args()
assert abs(args.roi_ymin - 0.80) < 1e-6, f"roi_ymin={args.roi_ymin}"
assert abs(args.roi_ymax - 0.97) < 1e-6, f"roi_ymax={args.roi_ymax}"
assert abs(args.roi_xmin - 0.12) < 1e-6, f"roi_xmin={args.roi_xmin}"
assert abs(args.roi_xmax - 0.88) < 1e-6, f"roi_xmax={args.roi_xmax}"

roi_w, roi_h = 1000, 200

# 2. Single lone off-center right watermark (len == 1, x_center = 0.84 > 0.72, does not span 0.42..0.58)
lone_right_wm = [([[740, 80], [940, 80], [940, 140], [740, 140]], "万象频道出品", 0.99)]
assert w.filter_dialogue_ocr_results(lone_right_wm, roi_w, roi_h) == [], "Lone right watermark must be dropped"

# 3. Single lone off-center left watermark (len == 1, x_center = 0.15 < 0.28, does not span 0.42..0.58)
lone_left_wm = [([[50, 80], [250, 80], [250, 140], [50, 140]], "星河影业", 0.99)]
assert w.filter_dialogue_ocr_results(lone_left_wm, roi_w, roi_h) == [], "Lone left watermark must be dropped"

# 4. Single lone vertical text box (len == 1)
lone_vertical = [([[480, 10], [515, 10], [515, 190], [480, 190]], "角色名", 0.98)]
assert w.filter_dialogue_ocr_results(lone_vertical, roi_w, roi_h) == [], "Lone vertical text must be dropped"

# 5. Centered bottom dialogue (len == 1) must be preserved
centered_dlg = [([[320, 90], [680, 90], [680, 145], [320, 145]], "快走吧这里危险", 0.97)]
kept_center = w.filter_dialogue_ocr_results(centered_dlg, roi_w, roi_h)
assert len(kept_center) == 1 and kept_center[0]["text"] == "快走吧这里危险"

# 6. Credit & watermark keywords must be rejected even when centered
credit_samples = [
    "导演：王明",
    "编剧 李四",
    "剪辑",
    "后期制作",
    "分镜：AI",
    "提示词：测试",
    "脚本",
    "出品：万象",
    "制作",
    "监制",
    "主题曲",
    "片尾曲",
    "词: 张三",
    "曲: Suno AI",
    "Suno AI",
    "豆包",
    "豆包AI",
    "万象剧场",
    "万象短剧",
    "星辰影视",
    "下集预告",
]
for txt in credit_samples:
    box = [([[300, 90], [700, 90], [700, 145], [300, 145]], txt, 0.98)]
    res = w.filter_dialogue_ocr_results(box, roi_w, roi_h)
    assert res == [], f"Credit/watermark keyword should be rejected: {txt!r}, got {res!r}"

# 7. Real spoken dialogue mentioning a role word must NOT be false-positived
dialogue_safe = [
    "我明天去找导演谈谈！",
    "这首主题曲真好听吧",
]
for txt in dialogue_safe:
    box = [([[260, 90], [740, 90], [740, 145], [260, 145]], txt, 0.98)]
    res = w.filter_dialogue_ocr_results(box, roi_w, roi_h)
    assert len(res) == 1 and res[0]["text"] == txt, f"Real dialogue must be kept: {txt!r}"

print("PY_DUAL_GATE_OK")
`;

  const out = execFileSync(pyBin, ['-c', pyScript], { encoding: 'utf8', windowsHide: true });
  assert.ok(out.includes('PY_DUAL_GATE_OK'), `Unexpected Python output: ${out}`);

  // Also verify Node textEventClassifier agrees on credit/watermark vs real dialogue
  for (const credit of ['曲: Suno AI', '词: 张三', '导演：王明', '豆包', '万象短剧', '万象剧场', '星辰影视', '下集预告', '片尾曲', '后期制作']) {
    const cat = classifyTextEvent({ text: credit, position: 'bottom_subtitle' });
    assert.equal(isNonSpokenMetadataCategory(cat), true, `Node classifier must reject credit/watermark: ${credit} (got ${cat})`);
  }
  assert.equal(
    isNonSpokenMetadataCategory(classifyTextEvent({ text: '我明天去找导演谈谈！', position: 'bottom_subtitle' })),
    false,
    'Node classifier must preserve real dialogue mentioning 导演'
  );
});

test('OCR ROI Priority 1 custom ocrRegion overrides Blur box & aspect defaults, and Priority 3 resolves 16:9 vs 9:16 vs 1:1', () => {
  // Priority 3: 1920x1080 (16:9 landscape) -> 0.80..0.97, 0.12..0.88
  const landscape = resolveOcrRoi({ videoWidth: 1920, videoHeight: 1080 });
  assert.equal(landscape.aspectProfile, 'landscape');
  assert.equal(landscape.roiYMin, 0.80);
  assert.equal(landscape.roiYMax, 0.97);
  assert.equal(landscape.roiXMin, 0.12);
  assert.equal(landscape.roiXMax, 0.88);

  // Priority 3: 1080x1920 (9:16 portrait) -> 0.58..0.88, 0.04..0.96
  const portrait = resolveOcrRoi({ videoWidth: 1080, videoHeight: 1920 });
  assert.equal(portrait.aspectProfile, 'portrait');
  assert.equal(portrait.source, 'auto_portrait');
  assert.equal(portrait.roiYMin, 0.58);
  assert.equal(portrait.roiYMax, 0.88);
  assert.equal(portrait.roiXMin, 0.04);
  assert.equal(portrait.roiXMax, 0.96);

  // Priority 3: 1080x1080 (1:1 square) -> 0.70..0.96, 0.08..0.92
  const square = resolveOcrRoi({ videoWidth: 1080, videoHeight: 1080 });
  assert.equal(square.aspectProfile, 'square');
  assert.equal(square.source, 'auto_square');
  assert.equal(square.roiYMin, 0.70);
  assert.equal(square.roiYMax, 0.96);
  assert.equal(square.roiXMin, 0.08);
  assert.equal(square.roiXMax, 0.92);

  // Priority 2 on portrait allows bottom blur box at y >= 0.50 (rejected on landscape)
  const portraitBlur = resolveOcrRoi({
    videoWidth: 1080,
    videoHeight: 1920,
    blurRegion: { x: 0.08, y: 0.56, width: 0.84, height: 0.16 },
  });
  assert.equal(portraitBlur.source, 'blur_region');
  assert.equal(portraitBlur.roiYMin, 0.54);
  assert.equal(portraitBlur.roiYMax, 0.74);
  assert.equal(portraitBlur.roiXMin, 0.04);
  assert.equal(portraitBlur.roiXMax, 0.96);

  // Priority 1 custom ocrRegion overrides BOTH blur box AND aspect defaults (and clamps safely to [0, 1])
  const customOverride = resolveOcrRoi({
    videoWidth: 1080,
    videoHeight: 1920,
    seriesId: 'series_portrait',
    episodeId: 'ep_1',
    loadSeriesMetadataFn: () => ({
      id: 'series_portrait',
      ocrRegion: { enabled: true, ymin: 0.62, ymax: 0.84, xmin: -0.05, xmax: 1.08 },
      episodes: [
        {
          id: 'ep_1',
          delogoRegions: [{ x: 0.10, y: 0.72, width: 0.80, height: 0.12 }],
        },
      ],
    }),
  });
  assert.equal(customOverride.source, 'custom_ocr_region');
  assert.equal(customOverride.roiYMin, 0.62);
  assert.equal(customOverride.roiYMax, 0.84);
  assert.equal(customOverride.roiXMin, 0);
  assert.equal(customOverride.roiXMax, 1);

  // Disabled custom ocrRegion falls through cleanly to aspect default
  const disabledCustom = resolveOcrRoi({
    videoWidth: 1080,
    videoHeight: 1920,
    ocrRegion: { enabled: false, ymin: 0.62, ymax: 0.84, xmin: 0.10, xmax: 0.90 },
  });
  assert.equal(disabledCustom.source, 'auto_portrait');
  assert.equal(disabledCustom.roiYMin, 0.58);
});

test('OCR cache key & checkpoint key bust on OCR_SCOPE_VERSION v6 and custom ocrRegion changes', () => {
  assert.equal(OCR_SCOPE_VERSION, 'v6_aspect_aware_custom_roi');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr_roi_cache_'));
  try {
    const vid = path.join(tmpDir, 'drama_9_16.mp4');
    fs.writeFileSync(vid, 'dummy-video-bytes');

    const roiA = resolveOcrRoi({ videoWidth: 1080, videoHeight: 1920 });
    const roiB = resolveOcrRoi({
      videoWidth: 1080,
      videoHeight: 1920,
      ocrRegion: { enabled: true, ymin: 0.63, ymax: 0.82, xmin: 0.06, xmax: 0.94 },
    });

    const cacheA = getOcrCachePath(vid, 0, 120, 'gemini-3.5-flash-lite', tmpDir, 'hybrid', roiA);
    const cacheB = getOcrCachePath(vid, 0, 120, 'gemini-3.5-flash-lite', tmpDir, 'hybrid', roiB);
    const ckptA = getOcrCheckpointPath(vid, 0, 120, tmpDir, roiA);
    const ckptB = getOcrCheckpointPath(vid, 0, 120, tmpDir, roiB);

    assert.ok(path.basename(cacheA).includes('v6_aspect_aware_custom_roi'));
    assert.ok(path.basename(cacheA).includes('roi_y0p58_0p88_x0p04_0p96'));
    assert.ok(path.basename(cacheB).includes('roi_y0p63_0p82_x0p06_0p94'));
    assert.notEqual(cacheA, cacheB, 'Changing ocrRegion must produce a distinct OCR cache key');
    assert.notEqual(ckptA, ckptB, 'Changing ocrRegion must produce a distinct OCR checkpoint key');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Python OCR portrait-safe center filter keeps short portrait subtitles (我不去, 嗯) while rejecting side watermarks (<0.22 or >0.78)', () => {
  const pyBin = resolvePythonBinary();
  const workerDir = path.resolve(__dirname, '../workers');
  const pyScript = `
import sys
sys.path.insert(0, ${JSON.stringify(workerDir)})
import local_chinese_ocr_worker as w

roi_w, roi_h = 1000, 300

# Short portrait subtitles near 0.25..0.75 must survive
short_leftish = [([[200, 110], [340, 110], [340, 165], [200, 165]], "我不去", 0.95)]
res1 = w.filter_dialogue_ocr_results(short_leftish, roi_w, roi_h)
assert len(res1) == 1 and res1[0]["text"] == "我不去", f"Short portrait subtitle dropped: {res1}"

short_single = [([[460, 110], [540, 110], [540, 165], [460, 165]], "嗯", 0.92)]
res2 = w.filter_dialogue_ocr_results(short_single, roi_w, roi_h)
assert len(res2) == 1 and res2[0]["text"] == "嗯", f"Single-char portrait subtitle dropped: {res2}"

# Lone side watermarks (x_center < 0.22 or x_center > 0.78) still rejected
side_left = [([[40, 110], [220, 110], [220, 165], [40, 165]], "星辰角标", 0.99)]
side_right = [([[780, 110], [960, 110], [960, 165], [780, 165]], "官方水印", 0.99)]
assert w.filter_dialogue_ocr_results(side_left, roi_w, roi_h) == []
assert w.filter_dialogue_ocr_results(side_right, roi_w, roi_h) == []

print("PY_PORTRAIT_FILTER_OK")
`;
  const out = execFileSync(pyBin, ['-c', pyScript], { encoding: 'utf8', windowsHide: true });
  assert.ok(out.includes('PY_PORTRAIT_FILTER_OK'), `Unexpected Python output: ${out}`);
});
