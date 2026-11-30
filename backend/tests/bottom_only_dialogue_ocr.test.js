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

test('Bottom-only OCR ignores vertical nameplate & side disclaimer, captures left/center/right/multiline bottom dialogue, and rejects vertical overhang', async () => {
  if (!(await isLocalChineseOcrAvailable())) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bottom_only_ocr_'));
  const worker = new PersistentChineseOcrWorker({ detLimitSideLen: 480 });
  await worker.start();
  try {
    const fEmptyWithSideAndName = path.join(dir, 'empty_bottom_nameplate.png');
    const fBothNameAndBottom = path.join(dir, 'both_nameplate_and_bottom.png');
    const fLeftAligned = path.join(dir, 'left_aligned.png');
    const fRightAligned = path.join(dir, 'right_aligned.png');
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

    renderChineseTestPng(fLeftAligned, `
draw.text((24, 300), "我先走了", fill=(255, 255, 255), font=font)
`);

    renderChineseTestPng(fRightAligned, `
draw.text((510, 300), "司机在楼下", fill=(255, 255, 255), font=font)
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
      { id: 'left', filePath: fLeftAligned, timestampSec: 3.0, cueIndex: 3 },
      { id: 'right', filePath: fRightAligned, timestampSec: 4.0, cueIndex: 4 },
      { id: 'multi', filePath: fMultiline, timestampSec: 5.0, cueIndex: 5 },
      { id: 'vert', filePath: fVerticalProtruding, timestampSec: 6.0, cueIndex: 6 },
    ], 'bottom_only_suite');

    assert.equal(res.results[0].hasText, false, 'Empty bottom with nameplate & disclaimer must return hasText=false');
    assert.equal(res.results[1].hasText, true);
    assert.ok(res.results[1].chineseText.includes('放心什么都没有发生'), `Got: ${res.results[1].chineseText}`);
    assert.ok(!res.results[1].chineseText.includes('姜薇'), 'Nameplate must not leak into bottom dialogue');
    assert.equal(res.results[2].hasText, true, 'Left-aligned bottom dialogue must be captured');
    assert.ok(res.results[2].chineseText.includes('我先走了'), `Got: ${res.results[2].chineseText}`);
    assert.equal(res.results[3].hasText, true, 'Right-aligned bottom dialogue must be captured');
    assert.ok(res.results[3].chineseText.includes('司机在楼下'), `Got: ${res.results[3].chineseText}`);
    assert.equal(res.results[4].hasText, true, 'Multiline bottom dialogue must be captured');
    assert.ok(res.results[4].chineseText.includes('咱俩昨晚没发生啥吧') && res.results[4].chineseText.includes('放心什么都没有发生'), `Got: ${res.results[4].chineseText}`);
    assert.equal(res.results[5].hasText, false, 'Vertical text protruding into bottom ROI must be rejected');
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
    assert.ok(path.basename(cPath).includes('v3_bottom30'), `Cache path must include v3_bottom30: ${cPath}`);
    assert.ok(path.basename(ckPath).includes('v3_bottom30'), `Checkpoint path must include v3_bottom30: ${ckPath}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
