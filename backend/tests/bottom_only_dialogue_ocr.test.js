const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolvePythonBinary } = require('../services/audioSeparationService');
const {
  isLocalChineseOcrAvailable,
  PersistentChineseOcrWorker,
} = require('../services/ocr/localChineseOcrService');
const {
  getOcrCachePath,
  getOcrCheckpointPath,
  parseVisionResponseFrames,
  buildVisionBatchContents,
  isBottomDialogueOcrCue,
  scopeBottomOcrObservation,
  OCR_SCOPE_VERSION,
} = require('../services/pipeline/stages/stage3VisionBatchRunner');

function renderChineseTestPng(outPath, commands) {
  const pyBin = resolvePythonBinary();
  const script = `
import cv2, numpy as np
from PIL import Image, ImageDraw, ImageFont
img = Image.new("RGB", (640, 360), (18, 22, 28))
draw = ImageDraw.Draw(img)
font_path = None
for cand in [
    r"C:\\Windows\\Fonts\\msyh.ttc",
    r"C:\\Windows\\Fonts\\simhei.ttf",
    r"C:\\Windows\\Fonts\\simsun.ttc",
]:
    import os
    if os.path.exists(cand):
        font_path = cand
        break
font = ImageFont.truetype(font_path, 22) if font_path else ImageFont.load_default()
small_font = ImageFont.truetype(font_path, 14) if font_path else ImageFont.load_default()
${commands}
img.save(${JSON.stringify(outPath)})
`;
  execFileSync(pyBin, ['-c', script], { windowsHide: true });
}

test('Bottom-center OCR captures centered & multiline dialogue while rejecting car license plates, side props, nameplates, and vertical overhangs', async () => {
  if (!(await isLocalChineseOcrAvailable())) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bottom_only_ocr_'));
  const worker = new PersistentChineseOcrWorker({ detLimitSideLen: 480 });
  await worker.start();
  try {
    const fEmptyWithSideAndName = path.join(dir, 'empty_bottom_nameplate.png');
    const fBothNameAndBottom = path.join(dir, 'both_nameplate_and_bottom.png');
    const fCarPlateRight = path.join(dir, 'car_plate_right.png');
    const fCarPlateCenter = path.join(dir, 'car_plate_center.png');
    const fSidePropFarRight = path.join(dir, 'side_prop_far_right.png');
    const fMultiline = path.join(dir, 'multiline.png');
    const fVerticalProtruding = path.join(dir, 'vertical_protruding.png');

    renderChineseTestPng(fEmptyWithSideAndName, `
for i, ch in enumerate("女主·姜薇"):
    draw.text((115, 80 + i * 24), ch, fill=(255, 255, 255), font=font)
for i, ch in enumerate("内容虚构切勿带进现实"):
    draw.text((615, 20 + i * 16), ch, fill=(220, 220, 220), font=small_font)
`);

    renderChineseTestPng(fBothNameAndBottom, `
for i, ch in enumerate("女主·姜薇"):
    draw.text((115, 80 + i * 24), ch, fill=(255, 255, 255), font=font)
for i, ch in enumerate("内容虚构切勿带进现实"):
    draw.text((615, 20 + i * 16), ch, fill=(220, 220, 220), font=small_font)
draw.text((210, 298), "放心什么都没有发生", fill=(255, 255, 255), font=font)
`);

    renderChineseTestPng(fCarPlateRight, `
draw.rectangle([505, 285, 630, 322], fill=(20, 95, 195))
draw.text((512, 292), "闽A·52360", fill=(255, 255, 255), font=font)
`);

    renderChineseTestPng(fCarPlateCenter, `
draw.rectangle([255, 288, 385, 326], fill=(20, 95, 195))
draw.text((262, 294), "闽A·52360", fill=(255, 255, 255), font=font)
`);

    renderChineseTestPng(fSidePropFarRight, `
draw.text((525, 300), "停车场入口", fill=(255, 255, 255), font=font)
`);

    renderChineseTestPng(fMultiline, `
draw.text((220, 282), "咱俩昨晚没发生啥吧", fill=(255, 255, 255), font=font)
draw.text((230, 314), "放心什么都没有发生", fill=(255, 255, 255), font=font)
`);

    renderChineseTestPng(fVerticalProtruding, `
for i, ch in enumerate("姜薇小姐"):
    draw.text((40, 256 + i * 24), ch, fill=(255, 255, 255), font=font)
`);

    const res = await worker.processBatch([
      { id: 'empty_np', filePath: fEmptyWithSideAndName, timestampSec: 1.0, cueIndex: 1 },
      { id: 'both', filePath: fBothNameAndBottom, timestampSec: 2.0, cueIndex: 2 },
      { id: 'plate_right', filePath: fCarPlateRight, timestampSec: 3.0, cueIndex: 3 },
      { id: 'plate_center', filePath: fCarPlateCenter, timestampSec: 4.0, cueIndex: 4 },
      { id: 'side_prop', filePath: fSidePropFarRight, timestampSec: 5.0, cueIndex: 5 },
      { id: 'multi', filePath: fMultiline, timestampSec: 6.0, cueIndex: 6 },
      { id: 'vert', filePath: fVerticalProtruding, timestampSec: 7.0, cueIndex: 7 },
    ], 'bottom_only_suite');

    assert.equal(res.results[0].hasText, false, 'Empty bottom with nameplate & disclaimer must return hasText=false');
    assert.equal(res.results[1].hasText, true);
    assert.ok(res.results[1].chineseText.includes('放心什么都没有发生'), `Got: ${res.results[1].chineseText}`);
    assert.ok(!res.results[1].chineseText.includes('姜薇'), 'Nameplate must not leak into bottom dialogue');
    assert.equal(res.results[2].hasText, false, 'Car license plate on far right (闽A·52360) must be rejected');
    assert.equal(res.results[3].hasText, false, 'Car license plate even in bottom center (闽A·52360) must be rejected');
    assert.equal(res.results[4].hasText, false, 'Isolated far-right prop sign must be rejected');
    assert.equal(res.results[5].hasText, true, 'Multiline bottom dialogue must be captured');
    assert.ok(res.results[5].chineseText.includes('咱俩昨晚没发生啥吧') && res.results[5].chineseText.includes('放心什么都没有发生'), `Got: ${res.results[5].chineseText}`);
    assert.equal(res.results[6].hasText, false, 'Vertical text protruding into bottom ROI must be rejected');
  } finally {
    await worker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini Vision parser rejects title_card, vertical, and non-bottom regions and versions cache paths', () => {
  const obs = parseVisionResponseFrames({
    text: JSON.stringify({
      frames: [
        { timestampSec: 1.0, hasText: true, textZh: '女主·姜薇', chineseText: '女主·姜薇', position: 'title_card', orientation: 'vertical', textRegion: 'left_vertical' },
        { timestampSec: 2.0, hasText: true, textZh: '内容虚构切勿带进现实', chineseText: '内容虚构切勿带进现实', position: 'bottom_subtitle', orientation: 'vertical', textRegion: 'right_vertical' },
        { timestampSec: 3.0, hasText: true, textZh: '放心什么都没有发生', chineseText: '放心什么都没有发生', position: 'bottom_subtitle', orientation: 'horizontal', textRegion: 'center_bottom', secondaryCard: { chineseText: '女主·姜薇', textCategory: 'character_introduction' } },
      ],
    }),
  }, [{ timestampSec: 1.0 }, { timestampSec: 2.0 }, { timestampSec: 3.0 }]);

  assert.equal(obs[0].hasText, false);
  assert.equal(obs[0].ocrStatus, 'verified_empty');
  assert.equal(obs[1].hasText, false);
  assert.equal(obs[1].ocrStatus, 'verified_empty');
  assert.equal(obs[2].hasText, true);
  assert.equal(obs[2].chineseText, '放心什么都没有发生');
  assert.equal(obs[2].secondaryCard, undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr_cache_ver_'));
  try {
    const f = path.join(tmpDir, 'ep_1.mp4');
    fs.writeFileSync(f, 'x');
    const cPath = getOcrCachePath(f, 0, 300, 'gemini-3.5-flash-lite', tmpDir, 'hybrid');
    const ckPath = getOcrCheckpointPath(f, 0, 300, tmpDir);
    assert.ok(path.basename(cPath).includes(OCR_SCOPE_VERSION), `Cache path must include the current OCR scope version: ${cPath}`);
    assert.ok(path.basename(ckPath).includes(OCR_SCOPE_VERSION), `Checkpoint path must include the current OCR scope version: ${ckPath}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Vision OCR sends physical full-width bottom 30% JPEG, not the original frame', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bottom_vision_crop_'));
  try {
    const sourcePath = path.join(dir, 'source.ppm');
    const width = 64, height = 40;
    const rgb = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        rgb[(y * width + x) * 3 + (y < 28 ? 0 : 1)] = 255;
      }
    }
    const original = Buffer.concat([Buffer.from('P6\n64 40\n255\n'), rgb]);
    fs.writeFileSync(sourcePath, original);
    const parts = await buildVisionBatchContents([{ filePath: sourcePath, timestampSec: 12.59 }]);
    const cropped = Buffer.from(parts.find(p => p.inlineData).inlineData.data, 'base64');
    const decoded = execFileSync(require('@ffmpeg-installer/ffmpeg').path, [
      '-hide_banner', '-loglevel', 'error', '-threads', '1', '-filter_threads', '1',
      '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1', '-f', 'rawvideo',
      '-pix_fmt', 'rgb24', 'pipe:1',
    ], { input: cropped, windowsHide: true });
    assert.equal(decoded.length, width * 12 * 3);
    for (let i = 0; i < decoded.length; i += 3) {
      assert.ok(decoded[i] < 15 && decoded[i + 1] > 240, 'Only bottom green pixels may reach Vision OCR');
    }
    assert.deepEqual(fs.readFileSync(sourcePath), original, 'Full-frame source must remain unchanged');
    await assert.rejects(buildVisionBatchContents([{ filePath: path.join(dir, 'missing.jpg'), timestampSec: 1 }]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Final OCR scope excludes vertical and introduction metadata without rejecting off-center dialogue', () => {
  const dialogue = { chineseText: '放心什么都没有发生', position: 'bottom_subtitle', orientation: 'horizontal' };
  for (const textRegion of ['left_bottom', 'center_bottom', 'right_bottom']) {
    assert.equal(isBottomDialogueOcrCue({ ...dialogue, textRegion }), true);
  }
  assert.equal(isBottomDialogueOcrCue({ ...dialogue, chineseText: '女主·姜薇', orientation: 'vertical' }), false);
  assert.equal(isBottomDialogueOcrCue({ ...dialogue, position: 'title_card' }), false);
  assert.equal(isBottomDialogueOcrCue({ ...dialogue, textRegion: 'top_center' }), false);
  const scoped = scopeBottomOcrObservation({ ...dialogue, chineseText: '女主·姜薇', position: 'title_card',
    hasText: true, isVerified: true, secondaryCard: { chineseText: '姜薇' } });
  assert.equal(scoped.hasText, false);
  assert.equal(scoped.chineseText, '');
  assert.equal(scoped.ocrStatus, 'verified_empty');
  assert.equal(scoped.secondaryCard, undefined);
  assert.equal(isBottomDialogueOcrCue({ ...dialogue, chineseText: '嗯' }), true);
});
