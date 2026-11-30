# Khmer AI Dubbing Studio — Agent State

## Last Session
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-11-30 ~16:50 (UTC+7)
- **Branch:** `chore/full-project-cleanup`

## Summary

### P0 Fix: Bottom-Only Chinese Dialogue Subtitle OCR ✅

Completed and verified. Step 1 now captures ONLY horizontal Chinese dialogue subtitles in the bottom 30% of video frames (Y: 70%–100%, X: 0%–100%).

**Files Modified:**
1. `backend/workers/local_chinese_ocr_worker.py`
   - ROI defaults: `roi_ymin=0.70, roi_ymax=1.00, roi_xmin=0.00, roi_xmax=1.00`
   - `filter_dialogue_ocr_results()`: vertical text fragments rejected via `is_vertical` check
   - Removed `detect_top_center_subtitle()` and `detect_vertical_side_card()` fallback calls — empty bottom = record empty, no fallback

2. `backend/services/ocr/localChineseOcrService.js`
   - `PersistentChineseOcrWorker.start()` and `runLocalChineseOcr()` ROI defaults updated

3. `backend/services/pipeline/stages/stage3VisionBatchRunner.js`
   - Cache and checkpoint paths prefixed with `v3_bottom30` (auto-invalidates old caches)
   - Gemini Vision prompt rewritten to bottom-only instructions
   - Non-bottom regions (`title_card`, `vertical`, `top_center`, etc.) → `hasText=false, ocrStatus=verified_empty`

4. `backend/services/pipeline/stages/stage3_extractChineseSubtitles.js`
   - `expandedObservations` loop: filters `position=title_card`, `orientation=vertical`, non-bottom `textRegion`
   - Hybrid Router and dual-read cue pair verification: added `isLocNonBottom` guards

5. `backend/tests/bottom_only_dialogue_ocr.test.js` (new file)
   - 2/2 PASS

**Verified on real frames (`ep_1 00:00–00:32` including `00:12.59`):**
- 0 false positives (no nameplate, disclaimer, or location card captured)
- Target dialogue `放心什么都没有发生` captured at [12.6s→14.4s] ✅

**EP7 Cold-Cache Benchmark:**
- Total Wall Time: **272.4s (4.54 min)** ✅ (target: 3–5 min)
- Stage 3 OCR: 153.0s, **0 Gemini OCR calls** (433/433 locally verified)
- Stage 6: 32.0s (5 batches)
- 220 cues, 15/220 (6.8%) review warnings

**Full Regression:**
- 93 tests PASS, 0 FAIL (all test files)

### Previous: P0 Step 1 Speed & API Usage Optimization ✅
- EP7 benchmark: 4.54 min, 0 Gemini OCR calls
- Cache hit rate: 433/433 local OCR
- Cache versioning: `v3_bottom30` prefix

### Previous: Demucs Turbo Regression Investigation
- Root cause identified: audio routing issue post-cleanup
- Fix implemented for automatic Clean BGM activation

### Previous: UI Improvements (Home Dashboard)
- HomeDashboard.jsx and HomeDashboard.css updated per design spec

## Active Environment
- Backend API: `http://localhost:8080`
- Admin Manager UI: `http://localhost:5173`
- Admin/Cashier UI: `http://localhost:5174`

## Next Steps
- ✅ All committed and pushed — no pending tasks
- Monitor EP processing for false-positive OCR on new episodes
- If `p0_intro_dedup_and_classification` logic needs separate recovery path for intro/lore: preserved via `visualSegments` → `consolidateContinuousIntroductionCues` (not affected by expandedObservations filter)
