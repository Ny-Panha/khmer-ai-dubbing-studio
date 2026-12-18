const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const {
  resolveSubtitleOcrRoi,
  buildFfmpegRoiCropFilter,
} = require('../services/ocr/ocrRoiResolver');
const {
  buildVisionBatchContents,
  parseVisionResponseFrames,
} = require('../services/pipeline/stages/stage3VisionBatchRunner');

test('resolveSubtitleOcrRoi accepts ocrZone in ymin/ymax/xmin/xmax and x/y/width/height formats while respecting enabled:false', () => {
  const fromBounds = resolveSubtitleOcrRoi({
    videoWidth: 1920,
    videoHeight: 1080,
    ocrZone: { ymin: 0.76, ymax: 0.93, xmin: 0.25, xmax: 0.77 },
  });
  assert.equal(fromBounds.source, 'custom_ocr_region');
  assert.equal(fromBounds.roiYMin, 0.76);
  assert.equal(fromBounds.roiYMax, 0.93);
  assert.equal(fromBounds.roiXMin, 0.25);
  assert.equal(fromBounds.roiXMax, 0.77);

  const fromBox = resolveSubtitleOcrRoi({
    videoWidth: 1920,
    videoHeight: 1080,
    ocrZone: { x: 0.25, y: 0.76, width: 0.52, height: 0.17 },
  });
  assert.equal(fromBox.source, 'custom_ocr_region');
  assert.equal(fromBox.roiYMin, 0.76);
  assert.equal(fromBox.roiYMax, 0.93);
  assert.equal(fromBox.roiXMin, 0.25);
  assert.equal(fromBox.roiXMax, 0.77);

  const disabled = resolveSubtitleOcrRoi({
    videoWidth: 1920,
    videoHeight: 1080,
    ocrZone: { enabled: false, ymin: 0.76, ymax: 0.93, xmin: 0.25, xmax: 0.77 },
  });
  assert.equal(disabled.source, 'default');
  assert.equal(disabled.roiYMin, 0.80);
});

test('Stage 3 buildVisionBatchContents crops strictly to custom ocrZone (Y:76%-93%, X:25%-77%) and uses OCR-only prompt without face/gender fields', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage3_ocr_zone_only_'));
  try {
    // Build a 200x100 RGB PPM image where:
    // - Inside ocrZone (X: 50..154, Y: 76..93) is bright GREEN (0, 255, 0)
    // - Everywhere outside ocrZone (faces/top/sides/bottom margin) is bright RED (255, 0, 0)
    const width = 200;
    const height = 100;
    const rgb = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const insideZone = x >= 50 && x < 154 && y >= 76 && y < 93;
        const idx = (y * width + x) * 3;
        if (insideZone) {
          rgb[idx] = 0;
          rgb[idx + 1] = 255;
          rgb[idx + 2] = 0;
        } else {
          rgb[idx] = 255;
          rgb[idx + 1] = 0;
          rgb[idx + 2] = 0;
        }
      }
    }
    const sourcePath = path.join(dir, 'full_frame.ppm');
    fs.writeFileSync(sourcePath, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), rgb]));

    const ocrRoi = resolveSubtitleOcrRoi({
      videoWidth: width,
      videoHeight: height,
      ocrZone: { ymin: 0.76, ymax: 0.93, xmin: 0.25, xmax: 0.77 },
    });

    const parts = await buildVisionBatchContents([{ filePath: sourcePath, timestampSec: 12.5 }], { ocrRoi });
    assert.ok(Array.isArray(parts) && parts.length === 3);

    const inlinePart = parts.find((p) => p.inlineData);
    assert.ok(inlinePart, 'Expected cropped inlineData JPEG');
    const croppedJpeg = Buffer.from(inlinePart.inlineData.data, 'base64');

    const decoded = execFileSync(ffmpegInstaller.path, [
      '-hide_banner', '-loglevel', 'error', '-threads', '1', '-filter_threads', '1',
      '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1', '-f', 'rawvideo',
      '-pix_fmt', 'rgb24', 'pipe:1',
    ], { input: croppedJpeg, windowsHide: true });

    // Expected dimensions: floor(200 * 0.52) = 104, floor(100 * 0.17) = 17 => 104 * 17 = 1768 px (91.16% smaller than 200x100!)
    const expectedPixels = 104 * 17;
    assert.equal(decoded.length, expectedPixels * 3, 'Cropped JPEG must match exact ocrZone dimensions');
    for (let i = 0; i < decoded.length; i += 3) {
      assert.ok(decoded[i] < 20 && decoded[i + 1] > 235, 'No red pixels from outside ocrZone may reach Gemini Vision');
    }

    // Verify prompt is strictly OCR-only (no face/gender/listener/scene-relation schema overhead)
    const promptPart = parts[parts.length - 1];
    assert.ok(promptPart && typeof promptPart.text === 'string');
    assert.ok(promptPart.text.includes('Y: 76%–93%, X: 25%–77%'), 'Prompt must state exact ocrZone bounds');
    assert.ok(!promptPart.text.includes('"visualGender"'), 'OCR-only prompt must not request visualGender');
    assert.ok(!promptPart.text.includes('"speakerGender"'), 'OCR-only prompt must not request speakerGender');
    assert.ok(!promptPart.text.includes('"speakerVisualHint"'), 'OCR-only prompt must not request speakerVisualHint');
    assert.ok(!promptPart.text.includes('"listenerVisualHint"'), 'OCR-only prompt must not request listenerVisualHint');
    assert.ok(!promptPart.text.includes('"sceneRelationHint"'), 'OCR-only prompt must not request sceneRelationHint');
    assert.ok(!promptPart.text.includes('"genderConfidence"'), 'OCR-only prompt must not request genderConfidence');

    // Verify pre-cropped fast path (alreadyCropped: true) reads JPEG directly without re-cropping
    const preCroppedPath = path.join(dir, 'pre_cropped.jpg');
    fs.writeFileSync(preCroppedPath, croppedJpeg);
    const fastParts = await buildVisionBatchContents(
      [{ filePath: preCroppedPath, timestampSec: 12.5, alreadyCropped: true }],
      { ocrRoi }
    );
    const fastBuf = Buffer.from(fastParts.find((p) => p.inlineData).inlineData.data, 'base64');
    assert.deepEqual(fastBuf, croppedJpeg, 'Pre-cropped OCR-zone JPEG must be sent as-is without double-cropping');

    // Verify pre-cropped fast path still fails closed on invalid non-JPEG data
    const badPath = path.join(dir, 'bad.jpg');
    fs.writeFileSync(badPath, 'not-a-jpeg');
    await assert.rejects(
      buildVisionBatchContents([{ filePath: badPath, timestampSec: 12.5, alreadyCropped: true }], { ocrRoi })
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseVisionResponseFrames handles slim OCR-only JSON with safe Stage 5/6 defaults', () => {
  const obs = parseVisionResponseFrames({
    text: JSON.stringify({
      frames: [
        { timestampSec: 1.5, hasText: true, textZh: '你好世界', isSharp: true, deliveryType: 'dialogue' },
        { timestampSec: 3.0, hasText: false, textZh: '', isSharp: true, deliveryType: 'dialogue' },
      ],
    }),
  }, [{ timestampSec: 1.5 }, { timestampSec: 3.0 }]);

  assert.equal(obs.length, 2);
  assert.equal(obs[0].isVerified, true);
  assert.equal(obs[0].hasText, true);
  assert.equal(obs[0].textZh, '你好世界');
  assert.equal(obs[0].chineseText, '你好世界');
  assert.equal(obs[0].visualGender, 'unknown');
  assert.equal(obs[0].speakerVisualHint, '');
  assert.equal(obs[0].listenerVisualHint, null);
  assert.equal(obs[0].sceneRelationHint, null);
  assert.equal(obs[0].position, 'bottom_subtitle');

  assert.equal(obs[1].isVerified, true);
  assert.equal(obs[1].hasText, false);
  assert.equal(obs[1].ocrStatus, 'verified_empty');
});

test('buildFfmpegRoiCropFilter produces exact crop expression for custom ocrZone', () => {
  const filter = buildFfmpegRoiCropFilter({ roiYMin: 0.76, roiYMax: 0.93, roiXMin: 0.25, roiXMax: 0.77 });
  assert.equal(filter, 'crop=w=max(2\\,floor(iw*0.52)):h=max(2\\,floor(ih*0.17)):x=floor(iw*0.25):y=floor(ih*0.76):exact=1');
});
