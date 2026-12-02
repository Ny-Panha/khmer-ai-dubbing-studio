# Khmer AI Dubbing Studio — Agent State

## Last Session
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-02 ~13:38 (UTC+7)
- **Branch:** `chore/full-project-cleanup`

## Summary

### Fix: `EP1` Step 2 (`2. សំឡេង AI`) Showing `0/29` Instead of `1/29` Due to Uncleaned Non-Speech Laughter Cue ✅

**Root Cause:**
- `ep_1` (`រឿងនេះ៖_«ឆ្លងភពដើម្បីការពារប្អូនស្រី»`) already had `127/128` spoken clips + `ep_1_narration_khmer.mp3` (`audioGenerated: true, audioOutdated: false`), with only 1 non-speech cue (`seg #108` `"ហាហាហា!"`, no audio file on disk) left as `ttsStatus: 'pending'`.
- `checkEpisodeHasAudioReady()` rejected the entire episode whenever any non-speech cue had `ttsStatus !== 'skipped_non_speech'`, even when it had zero stale audio and `ep.audioGenerated && !ep.audioOutdated`, causing Step 2 to show `0/29` and `BatchEpisodeCard` to fall back to `នៅខ្វះ 128 ឃ្លា`.

**What Changed:**
- **`frontend/src/components/dashboard/geminiRouteHelpers.js` (`checkEpisodeHasAudioReady`):** Still rejects stale non-speech audio (`audioPath || audioUrl || audioFile`), while allowing pending non-speech cues with no audio when `ep.audioGenerated && !ep.audioOutdated && (ep.hasAudio || ep.fullAudioUrl)`.
- **`frontend/src/components/dashboard/BatchEpisodeCard.jsx` (`missingAudioCount`):** Computes actual missing/outdated/failed segment counts instead of falling back to total `segmentCount`.
- **Verification:** `non_speech_tts` (6/6), `clean_unified_3step_batch_pipeline` (7/7), `series_persist_and_sync` PASS; `npm --prefix frontend run build` PASS (`768ms`); `oxlint`: **0 errors**; live `series.json` check confirmed `ep_1 ready: true, total ready: 1/29`.

### Previous: UX Fix: Clear `ChatGPT` vs `Gemini` vs `រង់ចាំ ChatGPT` Badges on Batch Cards ✅

**What Changed:**
- **`frontend/src/components/dashboard/BatchEpisodeCard.jsx`:**
  - Added `isChatGptTranslated` & `isImportedKhmer` detection on Stage 1 cards.
  - Top-right status pill & body text now clearly distinguish **`✓ ChatGPT`** (`ChatGPT បកប្រែរួច 100%`, cyan), **`✓ Gemini`** (`Gemini បកប្រែរួច 100%`, green), **`✓ Import SRT`**, and **`📄 SRT ចិន`** (`SRT ចិន (N ឃ្លា) • រង់ចាំ ChatGPT`).
- **Verification:** `npm --prefix frontend run build` PASS (`712ms`), `oxlint` **0 errors**, `clean_unified_3step_batch_pipeline` + `ocr_only_srt_mode`: **14/14 PASS**.

### Previous: Fix: Step 2 (`2. សំឡេង AI`) 5.5-Min Stall in `autoShortenOverflowingSegments` & `0%` Progress Drop ✅

**Root Cause Verified Live on `test / ep_2` (`97` segments):**
- Edge TTS completed `95/97` clips by `12:43:51 PM` (`2` clips `#38`, `#84` hit Edge `1006`), then `POST /api/generate-audio` spent **5m 46s (`12:43:51 → 12:49:37 PM`)** inside `autoShortenOverflowingSegments()` (`stage9_generateSegmentTTS.js`) trying up to 5 Gemini models at `180s` HTTP timeout each.
- Meanwhile `generateBatchSegmentsAudio()` had already removed `activeTtsJobs` while `activeBatchStages` remained `'synthesizing'` with `completed: 0`, causing `/api/tts/progress` and `EpisodeTtsProgressCard` (which also lacked `seriesId`, defaulting to `'drama_project'`) to fall back from `95%` to `0% (0 / 97)`.

**What Changed:**
1. **`backend/services/pipeline/stages/stage9_generateSegmentTTS.js` (`autoShortenOverflowingSegments`):**
   - Capped `modelsToTry` to **2 models** and added a strict **20s per-model `Promise.race` timeout** (`autoShortenTimeoutMs`), preventing multi-minute hangs when Gemini stalls/throttles.
2. **`backend/routes/audioRoutes.js`:**
   - Recorded `synthesizedCompleted` on `activeBatchStages.set(batchKey, { stage: "shortening", completed: synthesizedCompleted, total: segments.length })` and read `batchStage?.completed` in `GET /tts/progress` so progress stays accurate (`95%+`) between synthesis and master narration sync.
3. **`frontend/src/components/dashboard/BatchEpisodeCard.jsx`, `EpisodeTtsProgressCard.jsx`, & `singleEpisodeRunners.js`:**
   - Passed `seriesId` into `<EpisodeTtsProgressCard>`, handled `stage === 'syncing'` (`96–98%`), and enforced monotonic `cur` / `percent` so Step 2 never drops back to `0%`.
4. **Verification:**
   - `stage9_tts_findings`, `python_edge_tts`, `interactive_tts`, `tts_queue_and_storage`: **36/36 PASS** (`934ms`).
   - `npm --prefix frontend run build`: **PASS (831ms)**; `oxlint`: **0 errors**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000`
- Frontend Vite Dev Server: `http://localhost:5175`

**Next Steps:**
- Refresh Browser (`F5`) and click **`ជួសជុល (2)`** or **`▶ Run 1-by-1`** on `EP1` (`test / ep_2`): the `95` already-synthesized clips are reused in `<1s`, only `#38` and `#84` will synthesize, and Master Narration finishes cleanly without the 5.5-minute stall.

### Previous: Upgrade: 10-Step Chinese `.SRT` Extraction (`ocr_only`: OCR + SenseVoice ASR + Reconcile + Speaker ID, Skip Translate) ✅

**What Changed:**
1. **`backend/services/pipeline/pipelineTypes.js`:**
   - Added shared `buildOcrOnlySegments(segments, narratorGender)` helper preserving `audio_asr`/`audio_and_ocr`/`visual_ocr` cues, real identified `speakerName`/`speaker` (falling back to `តួប្រុស 1`/`តួស្រី 1`), and gender-matched `voiceId`, while clearing `khmerText: ''` and setting `status: 'ocr_ready'` / `source: 'ocr_only_srt'`.
2. **`backend/services/pipeline/dubbingPipeline.js` & `backend/services/pipeline/chunkOrchestrator.js`:**
   - Routed `isOcrOnly` (`ocr_only`) through `GENERATION_MODES.MODE_A_DIALOGUE` (full Stage 3 OCR + Stage 4 SenseVoice ASR + Stage 5 `reconcileTimelineEvidence` + Acoustic F0 Pitch + `identifySpeakersForCues` + `stitchAndDeduplicateSegments`) instead of skipping Stage 4–5 via `FAST_OCR`, then stops right before Stage 6 Khmer translation and saves `verified_chinese.srt` + `ocr_ready` segments for ChatGPT / `Merge All .SRT`.
   - Updated `chunkHash` (`ocr_only_10step_...`) so old no-ASR `ocr_only` chunk caches are automatically bypassed when re-running.
3. **`backend/routes/jobRoutes.js` & `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`:**
   - Mapped `ocrOnly` to `'dialogue'`/`MODE_A_DIALOGUE` while keeping `generationMode: 'ocr_only'` and `ocrOnly: true`.
4. **`frontend/src/components/dashboard/BatchScriptSetupPanel.jsx`, `GeminiRouteModal.jsx`, `EpisodeTranslateProgressCard.jsx`, `singleEpisodeRunners.js`, `DubbingModeTab.jsx`, `MediaLibrary.jsx`, & `useScriptWorkflow.js`:**
   - Updated Batch Studio labels, milestones (`Ingest | OCR | ASR+Spk | Save .SRT`), and console drawer copy to reflect `10-Step OCR+ASR · ChatGPT`, and aligned `GeminiRouteModal.jsx` (`handleRetryEpisode` & `handleStartBatchTranslate`) to send `'dialogue'`/`'recap'` with `ocrOnly: true`.
   - Added matching **`Subtitle ចិន (.SRT)` (`10-Step OCR+ASR · ChatGPT (Skip Translate)`)** button, State A **`SRT ចិន (10-Step)`** badge, and single-episode `ocrOnly` forwarding in the Studio **`AI ផលិត`** tab (`DubbingModeTab.jsx`, `MediaLibrary.jsx`, `useScriptWorkflow.js`).
5. **`backend/tests/ocr_only_srt_mode.test.js`:**
   - Verified `normalizeDubbingOptions` routes `ocr_only` via `'dialogue'` with `ocrOnly: true` and verified `buildOcrOnlySegments` preserves `audio_asr` + `audio_and_ocr` + named speakers (**35/35 PASS** across all 5 SRT/Pipeline suites).
   - `npm --prefix frontend run build`: **PASS (908ms)**; `oxlint`: **0 errors**; live `http://127.0.0.1:5000/api/health`: **200 OK**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running, `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active)

**Next Steps:**
- Click **`ធ្វើឡើងវិញ`** (or **`▶ Run 1-by-1`** for unextracted episodes) on Batch Studio (`1. Script ខ្មែរ`) to generate 10-Step Chinese `.SRT` (OCR + SenseVoice ASR + Reconcile + Speaker ID), then use **`Merge All .SRT`** / **`ChatGPT`** as usual.

### Previous: Feature: Batch `Merge All .SRT` Bridge (Copy/Download All → Paste/Import File → Auto-Split Every Episode 1:1) ✅

**What Changed:**
1. **`frontend/src/utils/batchSrtMerge.js` (new):**
   - Pure multi-episode SRT merge & auto-split engine supporting `'all'` (default: 1 merged block/file for all selected/SRT episodes) as well as `3`, `5`, `10` episode groups.
   - Generates `=== EP# ===` section-marked SRT + Master Prompt (both full Copy-All body and dedicated short Upload-File prompt for ChatGPT).
   - Smart multi-strategy Auto-Split import (`parseMergedEpisodesImport`): splits by flexible `=== EP# ===` / `### EP#` / `ភាគទី #` markers, single/multi-file filename matching (`EP6_khmer.srt`), timestamp-reset boundary detection, or sequential cue-count fallback; supports multi-turn paste accumulation (`mergeAccumulatedEpisodeTranslations`) and 1:1 lossless Male/Female voice + timecode preservation (`buildMergedEpisodeSegmentsForSave`).
2. **`frontend/src/components/dashboard/BatchSrtMergeModal.jsx` (new):**
   - Darkroom modal with scope toggles (`SRT ចិន`, `គ្រប់ភាគមាន Script`, `តាមភាគដែលធីក`), group size selector (`ទាំងអស់ (1 ដុំ)`, `ម្ដង 3/5/10 ភាគ`), 1-click **`Copy All + Prompt`**, **`Download 1 File (.srt)`**, **`Copy Prompt (Upload File)`**, **`Paste All`**, **`Import File (.srt / .txt)`** (supports 1 merged file OR multiple individual files), live per-episode Auto-Split status grid, `localStorage` draft persistence, and 1-click **`Save ចូលគ្រប់ភាគ (0 Gemini API)`** via `applyBridgeScriptApi`.
3. **`frontend/src/components/dashboard/BatchStageFocusBar.jsx` & `GeminiRouteModal.jsx`:**
   - Added emerald **`Merge All .SRT`** button on both Stage 1 (`translate`) and Overview (`all`) top bars, opening `BatchSrtMergeModal`.
4. **`backend/tests/batch_srt_merge.test.js` (new):**
   - Verified 24-episode merge, full/upload prompts, marker Auto-Split with Male/Female voice preservation, timestamp-reset & filename fallbacks, and multi-turn accumulation (**27/27 PASS** across all 4 SRT/Bridge suites).
   - `oxlint`: **0 errors** (0 warnings on `batchSrtMerge.js`); `vite build`: **PASS (1.09s)**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active)

**Next Steps:**
- Click **`Merge All .SRT`** in Batch Studio (`1. Script ខ្មែរ` or Overview top bar) to Copy All or Download 1 `.srt` file, translate in ChatGPT, then Paste All or Import File back to Auto-Split & Save across all episodes in 1 click.

### Previous: Bug Fix: Stage 1 Sidebar Card (`1. Script ខ្មែរ: 5/29 · 17%`) Synced With `SRT ចិន` Progress (`26/29 · 90%`) ✅

**What Changed:**
1. **`frontend/src/features/dubbing-runner/useDubbingFeature.js`:**
   - Added `stage1DoneCount = scriptedCount + ocrReadyCount` and `stage1Percent` to `stats` (while preserving `scriptedCount` and `translatePercent` for Khmer-only checks).
2. **`frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx` & `frontend/src/components/dashboard/BatchStageFocusBar.jsx`:**
   - Updated left sidebar card `1. Script ខ្មែរ` (count, badge %, progress bar width, icon) and Overview Mode Stage 1 tab to display `stage1DoneCount/total` (`26/29`, `90%`) + `SRT 21` pill whenever `ocrReadyCount > 0`, matching `មិនទាន់ធ្វើ (3)` cleanly (`26 + 3 = 29`).
3. **Verification:**
   - `29/29` tests PASS, `vite build` PASS (3.62s), `oxlint` **0 errors**, live `/api/series` verified `{ total: 29, scriptedCount: 5, ocrReadyCount: 21, stage1DoneCount: 26, stage1Percent: 90, todo: 3 }`.

### Previous: Bug Fix: Stage 1 (`1. Script ខ្មែរ`) `មិនទាន់ធ្វើ` Count Stuck at 24 When Extracting Chinese `.SRT` (`ocr_only`) ✅

**Root Cause:**
- Episodes completed in `ocr_only` mode (`EP6–EP23`, `status: 'ocr_ready'`, Chinese `.SRT` only with empty `khmerText`) had `textBrokenCount > 0`.
- `stageSummary`, `visibleEpisodeEntries`, `BatchStageFocusBar`, `DubbingStepCardsBar`, and repair queues lumped `ocr_ready` episodes together with unextracted episodes (`EP24–EP29`), keeping `មិនទាន់ធ្វើ (24)` stuck even as `.SRT` extraction progressed.

**What Changed:**
1. **`frontend/src/components/dashboard/geminiRouteHelpers.js`:**
   - Added `getEpisodeTranslateBucket(ep)` classifying Stage 1 episodes into 3 clean buckets: `'done'` (valid Khmer script), `'ocr_ready'` (Chinese `.SRT` awaiting ChatGPT translation), and `'todo'` (no `.SRT`/script yet or genuinely broken Khmer).
2. **`frontend/src/components/dashboard/GeminiRouteModal.jsx` & `BatchStageFocusBar.jsx`:**
   - Updated `stageSummary`, `visibleEpisodeEntries`, and `effectiveTargetEpisodes` to use `getEpisodeTranslateBucket(ep)` so `មិនទាន់ធ្វើ` counts ONLY truly unfinished episodes (`6` for `EP24–EP29` instead of `24`), and added a dedicated **`SRT ចិន (18)`** filter tab (`stage-filter-ocr-ready`) right between `មិនទាន់ធ្វើ` and `ធ្វើរួច`.
   - Updated `Run 1-by-1` ready dialog, `ធ្វើឡើងវិញ` confirmation breakdown, empty state messages, and overview tab (`SRT N` pill).
   - Excluded `isEpisodeOcrOnlyPending(ep)` from Gemini repair counts/queues (`repairableSelectedTextBrokenCount`, `repairableSeriesTextBrokenCount`, `handleRepairBrokenSegments`, `handleStartBatchTranslate`, `handleRunAll3Steps`).
3. **`frontend/src/features/dubbing-runner/useDubbingFeature.js`, `DubbingStepCardsBar.jsx`, & `DubbingRunnerContext.jsx`:**
   - Exposed `stats.ocrReadyCount` and displayed `SRT N` pill on the Step 1 sidebar card while excluding `ocr_only` episodes from false `ខូច N` counts and Gemini `repair` queues.
4. **`backend/tests/ocr_only_srt_mode.test.js`:**
   - Added regression test for `getEpisodeTranslateBucket` covering unextracted `'todo'`, Chinese `.SRT` `'ocr_ready'`, broken Khmer `'todo'`, and valid Khmer `'done'`.

**Verification:**
- `node --test backend/tests/ocr_only_srt_mode.test.js backend/tests/clean_unified_3step_batch_pipeline.test.js backend/tests/chatgpt_srt_bridge.test.js backend/tests/khmer_srt_zero_gemini.test.js`: **29/29 PASS**
- `npm --prefix frontend run build`: **PASS (1.56s)**
- `oxlint` on all 6 modified frontend files: **0 errors**
- Live 29-EP series verification (`/api/series`): `{ total: 29, todo: 6, ocr_ready: 18, done: 5 }`, `todoIds: ['ep_24'..'ep_29']` ✅

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running)
- Frontend Vite Dev Server: `http://localhost:5175` (HMR active)

**Next Steps:**
- Reload/check Batch Studio (`1. Script ខ្មែរ`) — tabs now show `ទាំងអស់ (29) | មិនទាន់ធ្វើ (6) | SRT ចិន (18) | ធ្វើរួច (5)` and click `▶ Run 1-by-1` to finish `EP24–EP29`.

### Previous: Bug Fixes: `PIPELINE_STATUS is not defined` in `chunkOrchestrator.js` + `ធ្វើឡើងវិញ` Selection Flow Fix ✅

**What Changed:**
1. **`backend/services/pipeline/chunkOrchestrator.js`:**
   - Imported missing `PIPELINE_STATUS` from `./pipelineTypes` — fixed the crash at `72%` (`PIPELINE_STATUS is not defined`) right after EP6 extracted 218 Chinese subtitle segments in 32s. Verified `safeWatch.js` auto-reloaded backend (`200 OK`).
2. **`frontend/src/components/dashboard/BatchStageFocusBar.jsx`:**
   - Fixed `ធ្វើឡើងវិញ` (`top-btn-retranslate`) flow: previously when user selected a mix of done + unfinished episodes (e.g. 28 selected = 4 done EP2–EP5 + 24 unfinished EP6–EP29), it refused to re-run the 4 done ones and forced only 24. Now `ធ្វើឡើងវិញ` honors ALL selected episodes (`28/28`) with a clear confirmation message (and mode-aware `.SRT` wording), while `▶ Run 1-by-1` continues to skip done episodes and run only the 24 unfinished ones.
3. **Verification:**
   - `chunkOrchestrator` module load OK, `21/21` unit tests PASS, `vite build` PASS (701ms), live `/api/health` **200 OK**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (auto-reloaded by `safeWatch.js`, `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active)

### Previous: Streamlined Step 1 `▶ Run 1-by-1`: Default Chinese Subtitle Only (Local OCR + Gemini Vision Check + Pitch) ✅

**What Changed:**
1. **Backend Chinese-SRT-Only Pipeline (`dubbingPipeline.js`, `chunkOrchestrator.js`, `stage3_extractChineseSubtitles.js`):**
   - `ocrOnly` mode now keeps **only** the steps needed for accurate Chinese `.SRT` + Male/Female voices:
     - **KEEP:** Stage 1 (Ingest) → Stage 2 (FFprobe) → Stage 3 (Local RapidOCR + **Gemini Vision verification** on uncertain Chinese subtitle frames when keys are available, with graceful local RapidOCR fallback on quota errors or zero keys) → Stage 4B (0.2s local Acoustic F0 Pitch Male/Female) → Save `verified_chinese.srt` + persist `ocr_ready` segments.
     - **SKIP:** Stage 4A (SenseVoice ASR), Stage 5 (Reconcile & Gemini Speaker ID), Stage 6–7 (Gemini Khmer Translation & Validation), Stage 8–10 (Timing/TTS/Export).
   - Fixed `chunkOrchestrator.js` OCR API call sum (`chunkResults`) and distinct Gemini-verified cache key (`ocr_only_gemini_${effectiveModelName}`).
2. **Frontend Single-Button Default (`GeminiRouteModal.jsx`, `BatchScriptSetupPanel.jsx`, `EpisodeTranslateProgressCard.jsx`, `BatchEpisodeCard.jsx`, `singleEpisodeRunners.js`, `DubbingRunnerContext.jsx`):**
   - Set default `pipelineMode` in Batch Studio to `'ocr_only'` (`📄 Subtitle ចិន (.SRT · OCR+Gemini)`) so clicking the single **`▶ Run 1-by-1`** button runs Chinese Subtitle Only automatically (while `⚡ Fast OCR` and `🎯 Standard Mode` remain selectable in Setup anytime).
   - Updated progress card milestones to **`Ingest | OCR+G | Pitch | Save .SRT`** and console header to **`CONSOLE LOGS (Subtitle ចិន · OCR+Gemini)`**.
3. **Verification:**
   - `node --test backend/tests/ocr_only_srt_mode.test.js backend/tests/chatgpt_srt_bridge.test.js backend/tests/khmer_srt_zero_gemini.test.js`: **21/21 PASS**.
   - Backend syntax check (`node --check`): **PASS**.
   - `npm --prefix frontend run build`: **PASS (735ms)**; live `/api/health`: **200 OK**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running, `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active)

**Next Steps:**
- Refresh browser (`F5`) on Batch Studio (`1. Script ខ្មែរ`) and click **`▶ Run 1-by-1`** to run Chinese `.SRT` extraction (Local OCR + Gemini Vision check + Pitch) across EP6 → EP29 cleanly.

### Previous: Cleanup: Removed `▶ Run 1-by-1 SRT (0 API)` Button from Stage 1 Focus Bar ✅

**What Changed:**
- `frontend/src/components/dashboard/BatchStageFocusBar.jsx` & `GeminiRouteModal.jsx`: Removed `top-btn-run-ocr-only` (`Run 1-by-1 SRT (0 API)`) and restored the single clean **`▶ Run 1-by-1`** button on Stage 1 (`1. Script ខ្មែរ`). Kept `ChatGPT` Bridge, `⬇ SRT`, and `Import .SRT` intact.
- `npm --prefix frontend run build`: **PASS (694ms)**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active)

### Previous: UX Polish & State Sync: Step 1 `▶ Run 1-by-1 SRT (0 API)` Honest Progress Card, Queue Labels & Clean Bridge Handoff ✅

**What Changed:**
1. **`frontend/src/components/dashboard/route-runners/EpisodeTranslateProgressCard.jsx`:**
   - Added `isOcrOnlyJob` detection so OCR-only jobs NEVER show misleading `Gemini` or `CONSOLE LOGS (Gemini AI Key #...)` labels.
   - Displays honest title (`📄 1. កំពុងចាប់ Chinese .SRT (0 API)...`), 4 milestones (`Ingest | Local OCR | Pitch | Save .SRT`), `CONSOLE LOGS (Local RapidOCR · 0 API)`, and hides Gemini `ជួសជុល` on OCR-only failure.
2. **`frontend/src/components/dashboard/BatchStageFocusBar.jsx`, `BatchEpisodeCard.jsx`, `GeminiRouteModal.jsx`, `geminiRouteHelpers.js`:**
   - Renamed Stage 1 primary green button prominently to **`▶ Run 1-by-1 SRT (0 API)`** (placed first) and blue button to **`▶ Run 1-by-1 (Gemini)`** so both buttons match their exact behavior; clicking `Run 1-by-1 SRT (0 API)` automatically syncs `pipelineMode` to `'ocr_only'`.
   - Added shared `isEpisodeOcrOnlyPending(ep)` helper so OCR-only episodes show emerald `SRT ចិន` pill + `SRT ចិនរួច (N ឃ្លា) • ចុច ChatGPT` (no scary red `ជួសជុល` Gemini button), queued cards show `1. ចាប់ .SRT (0 API) — រង់ចាំ Queue`, and unscripted cards show emerald `ចាប់ .SRT` (`0 API`).
3. **`backend/routes/jobRoutes.js`, `backend/routes/scriptRoutes.js`, `singleEpisodeRunners.js`, `DubbingRunnerContext.jsx`:**
   - Exposed top-level `ocrOnly` + `generationMode` on serialized jobs (`/api/jobs`, `/api/jobs/:id`) and propagated `ocrOnly` through `runnerStates.translate` & `runnerLiveStats.translate` (preventing Gemini repair fallback on OCR-only runs).
   - Fixed `POST /api/dubbing/apply-bridge-script` to clear `ocrOnly: false` and upgrade `generationMode` (`ocr_only` → `fast_ocr`) when saving ChatGPT Khmer translations.
4. **Verification:**
   - `node --test backend/tests/ocr_only_srt_mode.test.js backend/tests/chatgpt_srt_bridge.test.js backend/tests/khmer_srt_zero_gemini.test.js`: **20/20 PASS**.
   - `npm --prefix frontend run build`: **PASS (1.35s)**; `oxlint`: **0 errors**.
   - Live `/api/health` (`200 OK`) & `/api/jobs` verified returning `ocrOnly: True, generationMode: "ocr_only"`.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running, `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active)

**Next Steps:**
- Refresh browser if needed, then click the green **`▶ Run 1-by-1 SRT (0 API)`** button once on Stage 1 (`1. Script ខ្មែរ`) to run EP6 → EP29 1-by-1 Chinese `.SRT` extraction with 0 Gemini calls.

### Previous: Feature: Batch `OCR Only (.SRT ចិន · 0 API)` 1-by-1 Mode + 1-Click `ChatGPT` Bridge & `.SRT` Download on Every Batch Card ✅

**What Changed:**
1. **Backend Zero-Gemini `ocrOnly` Pipeline Mode:**
   - `backend/services/pipeline/stages/stage3_extractChineseSubtitles.js`: Added `ocrOnly` flag — runs 100% local RapidOCR without requiring `aiClient` and finalizes remaining frames from local reads with **0 Gemini Vision calls**.
   - `backend/services/pipeline/dubbingPipeline.js` & `backend/services/pipeline/chunkOrchestrator.js`: Added `ocrOnly` fast-exit path — runs Ingest + FFprobe + Local RapidOCR + `deduplicateFastOcrCues` + Acoustic F0 Pitch (Male/Female voice assignment, ~0.15s), skips SenseVoice/Gemini Vision/Gemini SpeakerID/Stage 6 Translation, saves `verified_chinese.srt`, persists `ocr_only` segments into `series.json` (`status: 'ocr_ready'`), and marks the job `completed (100%)` so Batch `Run 1-by-1` advances cleanly across all episodes (~27 episodes, ~1 min/5-min EP, 0 Gemini calls).
   - `backend/routes/jobRoutes.js` & `backend/services/pipeline/jobWorker.js`: Accepts `ocrOnly` / `pipelineMode: 'ocr_only'` without requiring a Gemini API key and forwards `ocrOnly` to `runDubbingPipeline`.
2. **Frontend Batch Queue (`Run 1-by-1 យកតែ .SRT`) & Card Actions:**
   - `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js` & `singleEpisodeRunners.js`: Preserves `ocr_only` mode (`ocrOnly: true`) and forwards it to `/api/jobs/generate`.
   - `frontend/src/components/dashboard/BatchStageFocusBar.jsx`: Added 1-click **`▶ យកតែ .SRT (0 API)`** button (`top-btn-run-ocr-only`) right next to `Run 1-by-1` on Stage `1. Script ខ្មែរ`.
   - `frontend/src/components/dashboard/BatchScriptSetupPanel.jsx`: Added **`OCR Only (.SRT ចិន)` (`0 Gemini API · ChatGPT`)** mode option alongside Standard & Fast OCR.
   - `frontend/src/components/dashboard/BatchEpisodeCard.jsx` & `GeminiRouteModal.jsx`: Added clean emerald **`SRT ចិន (N ឃ្លា)`** badge for OCR-only episodes, plus 1-click **`ChatGPT`** (opens `ChatGptSrtBridgeModal` directly over the Batch Queue) and **`⬇ SRT`** download buttons on every scripted episode card.
3. **`backend/tests/ocr_only_srt_mode.test.js` (new):**
   - Verified `normalizeDubbingOptions`, zero-API-key `pipelineWorker` execution, and OCR-only → ChatGPT Bridge 1:1 merge preserving male/female voices (**19/19 PASS** across all 3 SRT/Bridge suites).
   - Frontend `vite build`: **PASS (723ms)**; `oxlint`: **0 errors**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running, `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active)

**Next Steps:**
- In Batch Queue (`1. Script ខ្មែរ`), click **`▶ យកតែ .SRT (0 API)`** to extract Chinese `.srt` + Male/Female voices across all remaining episodes with 0 Gemini calls, then click **`ChatGPT`** on each card (1-shot Copy → ChatGPT Web → Paste → Save), then run **`2. សំឡេង AI`** (`Run 1-by-1`).

### Previous: UX Fix: Clarify Voice-Only Pending Label (`ខ្វះសំឡេង` instead of scary red `ខូច/ខ្វះ`) + Clear Stale OCR Review Flags on Bridge Apply ✅

**What Changed:**
1. **`frontend/src/components/media/ScriptReviewTab.jsx`:**
   - When `textBrokenCount === 0 && voiceBrokenCount > 0` (text is 100% translated, user just hasn't generated TTS yet), displays clear cyan **`បង្កើតសំឡេង AI (TTS) (N ឃ្លា)`** (`អត្ថបទ OK • រង់ចាំ TTS N`) and amber **`ខ្វះសំឡេង`** pill instead of scary red `ជួសជុលឃ្លាខូច / ខូច/ខ្វះ`.
2. **`backend/routes/scriptRoutes.js` (`POST /dubbing/apply-bridge-script`):**
   - Clears stale `reviewNeeded`, `uncertainOcr`, `ocrDisagreement` flags when overwriting cues via ChatGPT SRT Bridge.

### Previous: Enhancement: ChatGPT 1-Click SRT Bridge — All-in-One Single-Shot Mode (`ទាំងអស់ 1 ដុំ`) ✅

**What Changed:**
1. **`frontend/src/utils/chatgptSrtBridge.js`:**
   - Added `'all'` (`ទាំងអស់ (1 ដុំ — Copy ១ ដងចប់)`) + `150` / `200` options to `BRIDGE_CHUNK_SIZE_OPTIONS` and `AUTO_SINGLE_CHUNK_MAX_CUES = 200`.
   - Updated `buildBridgeChunks(cues, 'all')` to put all cues into 1 single chunk (`#1..#N`) and updated `buildChatGptChunkPrompt()` wording for single-shot translation (`សូមបកប្រែ SRT ទាំងអស់`).
2. **`frontend/src/components/media/ChatGptSrtBridgeModal.jsx`:**
   - Auto-selects **`ទាំងអស់ (1 ដុំ)`** for episodes `<= 200` cues (e.g. 131-cue episode = 1 Copy → ChatGPT → 1 Paste → 1 Save!), while auto-selecting `90 ឃ្លា/ដុំ` for long `> 200`-cue videos (with manual switch anytime).
   - Added 1-click **`រក្សាទុកចូលភាគឥឡូវនេះ`** button directly inside the green validation strip on the final/single chunk.
3. **`backend/tests/chatgpt_srt_bridge.test.js`:**
   - Added unit test verifying `chunkSize = 'all'` bundles all 131 cues into 1 chunk (**6/6 PASS**).
   - Frontend `vite build`: **PASS (684ms)**.

### Previous: UI Cleanup: Remove Auto-Compact Button (`បំព្រួញឃ្លាទាំងអស់ឱ្យខ្លីស្អាត [Compact]`) from `អត្ថបទ` Tab ✅

**What Changed:**
1. **`frontend/src/components/media/ScriptReviewTab.jsx`:**
   - Removed the `បំព្រួញឃ្លាទាំងអស់ឱ្យខ្លីស្អាត [Compact]` button (`btn-script-auto-compact`), its Auto-Compact state/handlers (`isAutoCompacting`, `compactProgress`, `compactBanner`, `showCompactConfirm`, `handleAutoCompactAllSegments`, `executeAutoCompact`), status banner (`script-compact-status-banner`), confirmation modal (`modal-auto-compact-confirm`), and now-unused imports/props (`retranslateAllSegmentsApi`, `Check`, `onUpdateScript`).
2. **`frontend/src/components/media/MediaLibrary.jsx`:**
   - Removed unused `onUpdateScript` prop passed to `<ScriptReviewTab>`.

**Verification:**
- `oxlint` (`ScriptReviewTab.jsx`, `MediaLibrary.jsx`): **0 errors**.
- Frontend production build (`npm --prefix frontend run build`): **PASS (681ms)**.
- Tests (`empty_text_guard.test.js`, `script_segment_search.test.js`, `full_project_master_upgrade.test.js` Phase 3b): **8/8 PASS (0 FAIL)**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000`
- Frontend Vite Dev Server: `http://localhost:5175` (HMR auto-updates UI)

**Next Steps:**
- Check the `អត្ថបទ` tab in the browser — the `បំព្រួញឃ្លាទាំងអស់ឱ្យខ្លីស្អាត [Compact]` row is gone between the filter pills and search box.

### Previous: Feature: "ChatGPT 1-Click SRT Bridge" UI & Zero-API Lossless Persistence + Import `.SRT` Button + Khmer SRT Backend Fix ✅

**What Changed:**
1. **`frontend/src/utils/chatgptSrtBridge.js` (new):**
   - Pure SRT Bridge engine splitting long scripts / `.srt` files (e.g., 700 cues / 1-hour video) into configurable chunks (`60 / 80 / 90 / 100 / 120` cues/chunk) with 2-line read-only previous context.
   - Generates ready-to-paste ChatGPT Master Prompts combining project dubbing rules (ខ្លីចំអត្ថន័យ, English Brand/Tech terms, Spaced Hanyu Pinyin names, romantic `បង/អូន` pronouns, auto-injected `SERIES GLOSSARY`, and strict 1:1 index & timecode lock).
   - Robust ChatGPT reply parser (`extractSrtFromChatGptOutput` + `parseBridgeSrt`) stripping markdown ` ```srt ` fences, BOM, commentary, ASS/HTML tags; smart timestamp/positional auto-recovery if ChatGPT renumbers Chunk 2+ starting from `#1`; live quality check via `validateKhmerTranslationQuality()`.
2. **`frontend/src/components/media/ChatGptSrtBridgeModal.jsx` (new):**
   - Darkroom Console 2-step workflow modal supporting BOTH current episode script (`sourceMode='episode'`, preserving speakers/voices) and external `.srt` upload (`sourceMode='external_srt'`), clickable chunk pills with live progress bar, 1-click Copy Prompt + SRT, 1-click Paste from Clipboard, instant validation + next-chunk jump, `localStorage` draft auto-save, merged `.srt` download, and 1-click Save to Episode.
3. **`backend/routes/scriptRoutes.js` & `frontend/src/services/api/subtitlesApi.js`:**
   - Added `POST /api/dubbing/apply-bridge-script` (`applyBridgeScriptApi`): auto-backups existing script/series, merges Khmer translations 1:1 onto existing segments (preserving speakers/voices) OR creates canonical Khmer segments for external `.srt`, clears stale master audio, **0 Gemini API calls**.
4. **`frontend/src/components/media/DubbingModeTab.jsx` & `frontend/src/components/media/MediaLibrary.jsx`:**
   - Added **1-Click `បញ្ចូល File SRT (Import .srt)` [`.SRT`]** and **`ChatGPT 1-Click SRT Bridge` [`0 API`]** buttons in State A (`AI ផលិត` Hub) & State B (empty/re-generate form); removed the unused `Compact` button from `DubbingModeTab.jsx`.
5. **`backend/utils/textEventClassifier.js`, `backend/utils/subtitleParser.js`, `backend/routes/scriptRoutes.js`:**
   - Fixed critical bug where `classifyTextEvent()` dropped all non-Hanzi (Khmer/English) `.srt` cues as `DECORATIVE`, hardened UTF-8 BOM / CRLF / ASS tags / trailing cue settings parsing, and cleared stale audio on overwrite.
6. **`backend/tests/chatgpt_srt_bridge.test.js` (new) & `backend/tests/khmer_srt_zero_gemini.test.js`:**
   - Added full bridge chunking/prompt/fenced-parse/renumber-recovery/metadata-preservation tests and BOM/ASS SRT parser tests.

**Verification:**
- Backend suites (`chatgpt_srt_bridge`, `khmer_srt_zero_gemini`, `p0_intro_dedup_and_classification`, `ocr_flicker_and_script_leak`, `bottom_only_dialogue_ocr`, `stage3_ocr_dedup_safety`): **30/30 PASS (0 FAIL)**.
- Frontend production build (`npm --prefix frontend run build`): **PASS (705ms)**; `oxlint`: **0 errors**.
- Live API checks (`POST http://127.0.0.1:5000/api/dubbing/import-subtitles` & `POST /api/dubbing/apply-bridge-script`): **200 OK** (`0 Gemini API`).

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running, auto-reloaded, healthy `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active, `200 OK`)

**Next Steps:**
- Open `AI ផលិត` tab → click **`ChatGPT 1-Click SRT Bridge`** → load `.srt` (or use current episode script) → Copy ដុំ 1 → Paste in ChatGPT Web → Paste reply back → click **`រក្សាទុកចូលភាគ`** → click **`បង្កើតសំឡេងខ្មែរ AI (TTS)`**.

### Previous: Feature & Fix: Add 1-Click Import `.SRT` Button + Remove Compact Button in `AI ផលិត` Hub + Fix Khmer/External SRT Drop Bug ✅

**What Changed:**
1. **`frontend/src/components/media/DubbingModeTab.jsx` & `frontend/src/components/media/MediaLibrary.jsx`:**
   - Added **1-Click `បញ្ចូល File SRT (Import .srt)` [`.SRT`]** button (`data-testid="btn-dubbing-import-srt"`) directly inside the **Script Ready Hub (State A)** card in the `AI ផលិត` tab (previously SRT import was hidden inside State B / Re-generate form).
   - Removed the `បំព្រួញឃ្លាទាំងអស់ឱ្យខ្លីស្អាត (1..N) [Compact]` button and its unused Auto-Compact state, banner, and duplicate confirmation modals from `DubbingModeTab.jsx` per user request (keeping the `អត្ថបទ` tab's Compact button untouched).
   - Hoisted the shared `<input type="file" accept=".srt,.json">` outside State A/B so both views share one reliable picker; added a clean Darkroom overwrite confirmation modal (`modal-dubbing-import-srt-confirm`) with Import Mode selector (`Auto-Detect`, `Khmer SRT 0 API`, `Chinese SRT ➜ Khmer`, `Import Only`) when replacing an existing script (empty episodes still import in 1 click).
   - Fixed `handleImportSubtitleFile` to pass `apiKey` & resolved `seriesId`/`episodeId`, call `onRefreshSeries` when persisted on disk (syncing episode badges, timeline, and cleared stale audio cleanly), display `SRT Import` badge + dismissible success/error feedback banners in State A, and reset feedback on episode switch.
2. **`backend/utils/textEventClassifier.js` (Critical Backend Bug Caught & Fixed):**
   - Previously `classifyTextEvent()` classified any non-Hanzi text (100% of Khmer & English `.srt` cues) as `DECORATIVE`, causing `consolidateContinuousIntroductionCues()` → `deduplicateFastOcrCues()` to drop ALL Khmer/external SRT cues (`0 segments`).
   - Fixed `classifyTextEvent()` to preserve Khmer dialogue (`[\u1780-\u17FF]`) and updated `consolidateContinuousIntroductionCues()` to read Khmer text fields and preserve `external_srt`/`external_json` cues without dropping them as decorative metadata.
3. **`backend/utils/subtitleParser.js` & `backend/routes/scriptRoutes.js`:**
   - Stripped UTF-8 BOM (`\uFEFF`), ASS brace tags (`{\an8}`), and trailing cue settings (`align:center`, `X1:000`) in `parseSrtContent` / `parseJsonContent`.
   - Updated `POST /api/dubbing/import-subtitles` to mark AI-translated Chinese SRT segments as `translationStatus: 'translated'`, clear stale episode audio fields (`audioGenerated`, `hasAudio`, `fullAudioUrl`, `fullAudioPath`, `audioOutdated: true`) on overwrite, surface warnings if translation skipped/failed, and return `{ persisted, updatedAt }`.
4. **`backend/tests/khmer_srt_zero_gemini.test.js`:**
   - Added UTF-8 BOM + CRLF + ASS tags + trailing cue settings tests.

**Verification:**
- Backend suites (`khmer_srt_zero_gemini`, `p0_intro_dedup_and_classification`, `ocr_flicker_and_script_leak`, `bottom_only_dialogue_ocr`, `stage3_ocr_dedup_safety`): **25/25 PASS (0 FAIL)**.
- Frontend production build (`npm --prefix frontend run build`): **PASS (842ms)**; `oxlint` on `DubbingModeTab.jsx` & `MediaLibrary.jsx`: **0 errors**.
- Live smoke test against running `POST http://127.0.0.1:5000/api/dubbing/import-subtitles` with BOM+CRLF Khmer `.srt`: **200 OK** (`count: 2`, `isKhmerDirect: true`, `geminiCallsCount: 0`).

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running, auto-reloaded, healthy `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, HMR active, `200 OK`)

**Next Steps:**
- Click **`បញ្ចូល File SRT (Import .srt)`** inside the `AI ផលិត` tab to import `.srt` (or `.json`) directly into the active episode, then click **`បង្កើតសំឡេងខ្មែរ AI (TTS)`** to synthesize voice.

### Previous: Fix: Sync `frontend/src/utils/translationQuality.js` 100% with Backend (Eliminates EP2/EP3 Pinyin/Brand False Positives + Syncs Greek Leak Detection) ✅

**Root Cause Verified from `backend/uploads/projects/រឿងនេះ៖_«ឆ្លងភពដើម្បីការពារប្អូនស្រី»/series.json`:**
- **EP2** (`125` cues): Backend `textBroken = 0`, old Frontend `textBroken = 12` (`11` `FOREIGN_LATIN_LEAK` on valid Pinyin/Brand names like `Chen`, `Xiyang`, `Zhao Lie`, `Su Xiu`, `AI`, `Zhang Kai`, `Da Jiang` + `1` `NO_KHMER_LETTERS_FOR_DIALOGUE` on `#117` `"沈念" -> "Shen Nian!"`) — **100% False Positives** (0 API/quota failures).
- **EP3** (`201` cues): Backend `textBroken = 0`, old Frontend `textBroken = 75` (`74` `FOREIGN_LATIN_LEAK` on valid Pinyin names like `Shen Nian`, `Chen Zhenfeng`, `Xiyang`, `Dajiang`, `Zhang Kai` + `1` `NO_KHMER_LETTERS_FOR_DIALOGUE` on `#162` `"沈念" -> "Shen Nian..."`) — **100% False Positives** (0 API/quota failures).
- **EP1** (`131` cues) bonus catch: Backend `textBroken = 1` (`#84` `"总不会错的" -> "σίγουρα មិនខុសទេ!"`, Greek leak `FOREIGN_SCRIPT_LEAK`), while old Frontend missed it (`0`) because `FOREIGN_SCRIPT_LEAK_REGEX` lacked Greek range `\u0370-\u03FF\u1F00-\u1FFF`.

**Files Modified:**
1. `frontend/src/utils/translationQuality.js`:
   - Synced 100% with `backend/utils/translationQuality.js`: added & exported `ALLOWED_ENGLISH_BRAND_TECH_TERMS`, `VALID_PINYIN_SYLLABLES`, `stripPinyinDiacritics`, `isValidPinyinWord`, `ENGLISH_BRAND_AND_PINYIN_NAME_RULES`, `isAllowedBrandOrTechTerm`, `findDisallowedLatinWords`, `isValidPureAllowedLatinCue`, `KHMER_TRANSLATION_POLICY_VERSION`, and `isSuspiciouslyShortKhmerTranslation`.
   - Synced `FOREIGN_SCRIPT_LEAK_REGEX` (added Greek `\u0370-\u03FF\u1F00-\u1FFF`), `LATIN_WORD_REGEX`, `EXPRESSIVE_KHMER_DUBBING_RULES`, and `validateKhmerTranslationQuality()` (using `isValidPureAllowedLatinCue` and `findDisallowedLatinWords`).
2. `backend/tests/brand_english_pinyin_translation.test.js`:
   - Added Test #7 verifying 100% parity between Backend CommonJS and Frontend ESM (`ALLOWED_ENGLISH_BRAND_TECH_TERMS`, `isValidPinyinWord`, `findDisallowedLatinWords`, `isValidPureAllowedLatinCue`, `validateKhmerTranslationQuality`, `isSuspiciouslyShortKhmerTranslation`, and `scanEpisodeBrokenSegments`).

**Verification:**
- `brand_english_pinyin_translation` (7/7), `khmer_semantic_fidelity` (9/9), `ocr_flicker_and_script_leak` (7/7), `non_speech_tts` (6/6): **29/29 PASS**.
- Real workspace parity check across all projects (`36` episodes, `4,546` segments): **0 mismatches (100% Backend/Frontend parity)** — `ep_1`: `1` (real Greek leak `#84`), `ep_2`: `0`, `ep_3`: `0`, `ep_4`: `0`.
- Frontend production build (`npm --prefix frontend run build`): **PASS (765ms)**; `oxlint` on `translationQuality.js`: **0 errors**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000`
- Frontend Vite Dev Server: `http://localhost:5175` (HMR auto-loads updated `translationQuality.js`)

**Next Steps:**
- Refresh browser UI (if Vite HMR didn't already update): EP2 & EP3 will immediately drop from `ខូច 12 / 75 ឃ្លា` to `0` (`បកប្រែរួចរាល់ 100%`) with no re-translation needed.
- On EP1, cue `#84` (`"总不会错的" -> "σίγουρα មិនខុសទេ!"`) is a real Greek-script leak and will now show `ជួសជុល (1)` accurately — click Repair or edit `#84` in Studio.

### Previous: Fix: BatchScriptSetupPanel Missing Icons, Pure Pinyin/Brand Short-Cue Validation (`Shen Nian`), & Accurate `review_needed` Status ✅

**Root Causes & Fixes:**
1. **`frontend/src/components/dashboard/BatchScriptSetupPanel.jsx`:**
   - Added missing `Check` and `BookOpen` imports from `lucide-react` (fixes `ReferenceError: Check is not defined` crashing `<GeminiRouteModal>` at line 187 and prevents `BookOpen` crash at line 410).
2. **`backend/utils/translationQuality.js`:**
   - Added and exported `isValidPureAllowedLatinCue(khmerText, sourceText, speaker)`.
   - Fixed regression where pure Spaced Hanyu Pinyin character-name callouts (e.g. EP2 `seg#117` `"沈念" -> "Shen Nian"`, `"林峰！" -> "Lin Feng!"`, `"欧阳靖宇" -> "Ouyang Jingyu"`) and pure Brand/Tech short cues (`"微信" -> "WeChat"`, `"WiFi"`, `"QR"`) were falsely rejected by `NO_KHMER_LETTERS_FOR_DIALOGUE` / `MEANINGLESS_FRAGMENT`.
   - Preserved strict guards rejecting accidental romanized dialogue sentences (`"你好吗" -> "Ni Hao Ma"`, `"我是林峰" -> "Wo Shi Lin Feng"`, `> 6` Hanzi without Khmer) and disallowed English/Romanized Khmer (`"Hello"`, `"Bong"`).
3. **`frontend/src/features/dubbing-runner/singleEpisodeRunners.js`:**
   - Updated `curStatus === 'review_needed'` error fallback (line 205) to display the actual backend `stageMsg` (e.g., `Review needed: 1 missing/untranslated cue(s), 0 unresolved OCR frame(s).`) instead of hardcoding the misleading `'OCR requires review'` message.
4. **502 Bad Gateway (`ep_30` MP3s) & `no_vocals.wav` timeout diagnosis:**
   - Verified both files exist on disk (`ep_30` MP3 = `20,660` bytes; `no_vocals.wav` = `52,928,556` bytes) and `vite.config.js` already has 30-min `/uploads` proxy timeouts; the earlier 502 burst occurred transiently while backend restarted after backend edits. Verified live `200 OK` on `/api/health`, `/uploads/.../ep_30/...mp3`, and `/uploads/.../no_vocals.wav` via `http://127.0.0.1:5175`.
5. **`backend/tests/brand_english_pinyin_translation.test.js`:**
   - Added Test #6 covering pure Pinyin callouts (`"沈念" -> "Shen Nian"`), pure Brand/Tech cues, negative guards, and Stage 7 end-to-end validation.

**Verification:**
- 5 regression test suites (`brand_english_pinyin_translation`, `pinyin_speaker_naming`, `retranslate_fallback`, `khmer_semantic_fidelity`, `ocr_flicker_and_script_leak`): **49/49 PASS (0 FAIL)**.
- Frontend production build (`npm --prefix frontend run build`): **PASS (961ms)**.
- Live server health & media proxy check (`127.0.0.1:5000` + `127.0.0.1:5175`): **200 OK** on `/api/health`, `ep_30` MP3, and `no_vocals.wav`.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running, healthy `200 OK`)
- Frontend Vite Dev Server: `http://localhost:5175` (running, healthy `200 OK`)

**Next Steps:**
- Hard-refresh browser (`Ctrl + Shift + R`) on `http://localhost:5175` to load the fixed `BatchScriptSetupPanel.jsx` and `ep_30` audio cleanly.
- Re-run / Repair **EP2** of `រឿងនេះ៖_«ឆ្លងភពដើម្បីការពារប្អូនស្រី»` so `seg#117` (`沈念 -> Shen Nian`) clears `review_needed` and reaches 100% completed.

### Previous: Upgrade: English Brand/Tech + Spaced Hanyu Pinyin Names + Compact Khmer Dialogue & TTS Spacing ✅

**Policy Implemented (`v14_brand_english_pinyin_names`):**
- Universal English App/Brand/Tech terms (`WeChat`, `TikTok`, `WiFi`, `VIP`, `CEO`, `App`, `Live`, `QR`, `Facebook`, `YouTube`, `Telegram`, `iPhone`, `CCTV`, `ICU`, `DNA`, `GPS`, `ATM`, `SMS`, `Email`, etc.) are preserved in English inside `khmerText`.
- Chinese character names inside `khmerText` are written in capitalized Spaced Hanyu Pinyin (`林峰 → Lin Feng`, `苏梅 → Su Mei`, `章菁菁 → Zhang Jingjing`) with Khmer titles/kinship (`林总 → លោកប្រធាន Lin`, `林峰哥哥 → បងប្រុស Lin Feng`, `师兄 → សិស្សច្បង`) and locked across episodes via `SERIES GLOSSARY`.
- General English sentences/words, Chinese Hanzi, Thai/Lao/Greek/Vietnamese script, and Romanized Khmer (`soursdey`, `Koman`, `bong`, `oun`) remain strictly blocked (`FOREIGN_LATIN_LEAK` / `FOREIGN_SCRIPT_LEAK`).

**Files Modified / Added:**
1. `backend/utils/pinyinSpeakerUtils.js` — added official Mandarin syllable table (`VALID_PINYIN_SYLLABLES`), DP validator `isValidPinyinWord()`, and `toSpacedAsciiPinyin()`.
2. `backend/utils/translationQuality.js` — bumped `KHMER_TRANSLATION_POLICY_VERSION = 'v14_brand_english_pinyin_names'`, added `ALLOWED_ENGLISH_BRAND_TECH_TERMS`, `ENGLISH_BRAND_AND_PINYIN_NAME_RULES`, `findDisallowedLatinWords()`, updated `validateKhmerTranslationQuality()` & `isSuspiciouslyShortKhmerTranslation()` so Brand/Tech terms and Spaced Pinyin character names pass cleanly with zero false warnings.
3. `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`, `backend/services/pipeline/chunkOrchestrator.js`, `backend/services/episodeService.js` — added `buildStage6SeriesGlossaryPrompt()` merging `seriesGlossary.characters` + `seriesSpeakerMap` into locked Spaced Pinyin glossary injected into main, retry, and single-line rescue prompts; persisted `pinyinName` in `series.glossary.characters`.
4. `backend/services/repairBrokenService.js`, `backend/services/geminiService.js`, `dub_pipeline.py` — updated repair, single/batch retranslate, Smart Compact, and standalone Python prompts to the Brand-English + Spaced-Pinyin rule; updated `FORBIDDEN_DIALOGUE_SCRIPT_RE` in `geminiService.js` so `validateKhmerTranslationQuality()` governs allowed Latin terms uniformly.
5. `backend/services/ttsService.js` & `backend/services/pipeline/stages/stage6PromptAndConsistency.js` — updated `cleanTextForTts()` and `cleanKhmerSpokenText()` to preserve English/Pinyin, strip Latin Pinyin tone marks (`Lín Chuān → Lin Chuan`) without altering any Khmer codepoint, and auto-space Khmer↔Latin boundaries (excluding Khmer punctuation `។៕៖`).
6. `backend/tests/brand_english_pinyin_translation.test.js` (new) — 5/5 PASS.

**Verification:**
- 8 translation/validator/TTS/phonetic test suites (`brand_english_pinyin_translation`, `pinyin_speaker_naming`, `retranslate_fallback`, `khmer_semantic_fidelity`, `ocr_flicker_and_script_leak`, `tts_question_ending`, `empty_text_guard`, `phonetic_normalization`): **58/58 PASS (0 FAIL)**.
- `python -m py_compile dub_pipeline.py`: **PASS**.

### Previous: Fix: Stage 6 OCR Auto-Heal + ខ្លីចំអត្ថន័យ + Model Lock & Eliminate Distorted/Choppy TTS Audio ✅

**1. Stage 6 Translation Upgrade (OCR Auto-Heal + Short Spoken Subtext + No `flash-lite` Fallback):**
- **`backend/services/geminiModelCatalog.js`:** Exported `isFlashLiteModel()` and `TRANSLATION_CASCADE_MODELS` (7 strong full Flash models only, strictly excluding all `flash-lite` models while keeping `DUBBING_CASCADE_MODELS` / `VISION_CASCADE_MODELS` intact for quota/OCR).
- **`backend/utils/translationQuality.js`:** Bumped `KHMER_TRANSLATION_POLICY_VERSION` to `v13_ocr_heal_compact_strong` (auto-invalidates stale `flash-lite` 50/50 cached translations) and added OCR Typo Auto-Correction + Short Spoken Subtext (`ខ្លីចំអត្ថន័យ`) rules at the top of `KHMER_SEMANTIC_FIDELITY_RULES`.
- **`backend/services/pipeline/stages/stage6PromptAndConsistency.js` & `stage6_generateModeSpecificScript.js`:** Locked `STAGE6_CASCADE_MODELS` to `TRANSLATION_CASCADE_MODELS`, auto-upgrading and stripping any `flash-lite` model even if passed by caller or quota tracker. Added **Section 0: MANDATORY OCR TYPO AUTO-CORRECTION** (`哦不我是望說 → 哦不我是想说`) and reinforced **Section 2 (`📝 ខ្លីចំអត្ថន័យ`)** (`你太物质了 → អ្នកឱ្យតម្លៃលុយពេកហើយ។`, 4–8 words natural spoken Khmer) in Mode A, retry, and single-segment prompts.

**2. TTS Distortion & Choppy Audio Fix (<=1.20x Cap + Zero Double Speed-up + 45ms Cushion + 44.1kHz Stereo Resample):**
- **`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js` & `backend/services/ffmpegService.js`:**
  - Exported `DEFAULT_AUTO_STRETCH_MAX_SPEED = 1.18`, `HARD_MAX_AUTO_STRETCH_SPEED = 1.20`, `DEFAULT_LEAD_IN_CUSHION_SEC = 0.045`, `DEFAULT_LEAD_OUT_CUSHION_SEC = 0.060`, `MIN_ACOUSTIC_CUSHION_SEC = 0.035`, `TTS_AUDIO_NORMALIZE_FILTER = "aresample=44100:async=1,aformat=sample_rates=44100:channel_layouts=stereo"`.
  - Applied `aresample=44100:async=1,aformat=sample_rates=44100:channel_layouts=stereo` + `-ar 44100 -ac 2` before `atrim` / `atempo` / `aecho` / Master Narration mix (`-q:a 2`) and `renderDubbedVideoWithDucking`.
  - Enforced 35ms hard floor (45ms lead-in / 60ms tail default) across `trimTtsSilence` and `autoStretchTtsAudio` to protect Khmer aspirated consonants (`ក ខ ច ឆ ត ថ ប ផ ស`).
- **`backend/services/ttsService.js`:** Fixed hidden `Math.max(1.50, maxSpeed || 1.50)` bug that forced auto-stretch up to `1.50x`; replaced with hard cap `<= 1.20x` (default `1.18x`), kept `edgeSynthRate = "+0%"` so Edge rate never stacks with FFmpeg `atempo`, updated silence trim cushions to `45ms/60ms`, and auto-invalidated legacy cached fit clips with `appliedSpeed > 1.205`.
- **`backend/services/pipeline/stages/stage9_generateSegmentTTS.js`:** Changed `maxSpeed` from `1.50`/`1.35` to `1.18` and excluded `flash-lite` from `autoShortenOverflowingSegments`.
- **`backend/routes/audioRoutes.js`:** Changed `/generate-audio` & `/audio/autofit-speed` default `maxSpeed` to `1.18` (hard-capped at `1.20`) and added double-stretch guard (prefers unstretched 1.0x `rawAudioPath`, else tracks remaining cumulative budget `<= 1.20x`).
- **`frontend/src/utils/audioSyncUtils.js`, `webAudioScheduler.js`, `audioApi.js`, `singleEpisodeRunners.js`:** Exported `ACOUSTIC_SAFETY_CUSHION_SEC = 0.045` & `MIN_ACOUSTIC_SAFETY_CUSHION_SEC = 0.035`, raised `findLeadingSilenceFromChannels` cushion to `45ms` (`>=35ms` floor), added `findTrailingSilenceFromChannels` with `45ms` cushion, defaulted frontend `maxSpeed` to `1.18` (`<=1.20`), and verified `WebAudioScheduler` never stacks segment `appliedSpeed` onto `playbackRate`.

**Verification:**
- New regression suite `backend/tests/stage6_ocr_heal_and_tts_clarity.test.js`: **3/3 PASS** (incl. real FFmpeg/ffprobe verifying 24kHz mono → **44100Hz Stereo** output & `<=1.20x` hard cap).
- Core & live Edge TTS suites (14 test files: `stage6_ocr_heal_and_tts_clarity`, `stage6_khmer_translation_quality_rules`, `khmer_semantic_fidelity`, `audio_crossfade_overlap`, `stage9_tts_findings`, `gemini_quota_tracker_and_routes`, `turbo_fast_script_generation`, `retranslate_fallback`, `interactive_tts`, `stage6_translation_fallback_and_tts_guard` Stage 6 Cascade, `clip_speed_tts`, `auto_fit_speech_speed`, `clip_speed_exact_accuracy`, `audio_sync_delay_fix` Tests 1–3): **80/80 PASS, 0 FAIL**.
- Frontend Vite production build (`frontend` `npm run build`): **PASS (948ms)**.

**Active Environment / Next Steps:**
- Backend (`http://localhost:5000`) & Frontend (`http://localhost:5173`): Restart backend if running without file watcher, then re-run a previously mis-translated / distorted Episode (with Re-translate + Re-generate TTS) to verify the 99% short spoken Khmer and crisp 44.1kHz stereo audio end-to-end.

### Previous: Optimization: Fast Node WebSocket Primary + 5s Interactive Timeout + Concurrency 5 (`EDGE_TTS_CONCURRENCY`) ✅

**Changes:**
1. **`backend/services/ttsService.js`:**
   - Switched `synthesizeWithEdgeNeural()` & `synthesizeInteractivePreferred()` to use fast **Node WebSocket (`msedge-tts` / `synthesizeInteractiveEdge`)** as primary transport (~0.6–1.0s, zero Python startup) with **Persistent Python `edge_tts_worker` / CLI** (`speech.platform.bing.com` + MUID) as automatic 1-retry fallback on timeout, transient error, or `429`.
   - Added per-host `msEdgeRateLimitCooldownUntil` (8s default / honors `Retry-After`) so a brief `429` burst on `api.msedgeservices.com` immediately rescues via Python (`speech.platform.bing.com`) without tripping global queue lockout, plus cross-host `msedge-tts` rescue if Python hits close-code `1006` (`TTS_EMPTY_STREAM`). Global `edgeTtsRateLimitCooldownUntil` still engages whenever Python also returns `429` or is absent.
   - Lowered single/interactive per-attempt timeout to **`5000ms`** (`interactiveBudgetMs = 5000`, Python interactive `perAttemptCapMs = 5000`, `maxAttempts = 2`, `totalBudgetMs = 11500`) so stalled calls fail over fast instead of hanging 14–22s.
   - Raised default `edgeQueue` concurrency from `4 → 5` (`EDGE_TTS_CONCURRENCY || 5`) and batch default from `4/3 → 5/4` (reserves 1 dedicated instant slot for interactive clicks while running 4 parallel batch workers).
   - Reused `natOutDur` in `generateSingleSegmentAudio()` to avoid a duplicate `ffprobe` call on newly synthesized clips.
2. **`backend/services/ttsQueue.js`, `backend/routes/audioRoutes.js`, `backend/services/repairBrokenService.js`:**
   - Raised default `concurrency` from `4 → 5` (`EDGE_TTS_CONCURRENCY || 5`).
3. **Unit Tests Updated (`backend/tests/interactive_tts.test.js`, `backend/tests/python_edge_tts.test.js`, `backend/tests/tts_queue_and_storage.test.js`):**
   - Verified **52/52 PASS** across all 8 TTS & voice-switch suites (`952ms`).

**Live Benchmarks (Backend auto-reloaded via `safeWatch.js` on `http://localhost:5000`):**
- Single interactive `POST /api/generate-audio` (`forceRegen: true`, full FFmpeg trim + auto-stretch): **880ms – 1456ms** (provider latency **684ms – 1028ms**).
- 5-segment batch (`generateBatchSegmentsAudio`, default concurrency=5 → 4 batch + 1 interactive slot): **5/5 (100%) in 3.32s**.

### Previous: Fix: `pinyinSpeakerUtils` End-to-End Speaker Naming, Unified IDs, Pinyin Gender Detection & Persistence ✅

**Root Causes Verified in Workspace (`backend/utils/pinyinSpeakerUtils.js` + `series.json`):**
1. **`toAsciiPinyinSlug()` never wired → split `speakerId`/`characterId` keys:** `getSpeakerId()` / `buildCharacterId()` kept Hanzi (`spk_老林`) and tone marks (`spk_lǎo_lín`) separately instead of unifying to ASCII slug (`spk_lao_lin`), causing duplicate character entries & gender mismatch in `seriesSpeakerMap`.
2. **`characterVoiceLocked` early return skipped Pinyin display normalization:** `syncSegmentsWithSpeakerRegistry()` returned `{ ...seg }` untouched when `characterVoiceLocked` was true, leaving raw Hanzi names (`林川`, `章菁菁`) on locked segments.
3. **Pinyin title gender loss + polyphonic surnames:** After Hanzi→Pinyin conversion (`姜大小姐 → Jiāng Dà Xiǎo Jiě`, `林先生 → Lín Xiānshēng`, `王夫人 → Wáng Fūrén`, `陆总 → Lù Zǒng`), `detectSpeakerGender()` on both backend and frontend had no diacritic-stripped Pinyin title markers. `pinyin-pro` also lacked `mode: 'surname'` (`曾 → Zēng`, `单 → Shàn`).
4. **Manual rename / persistence bugs (`seriesRoutes.js` + `useAudioDubbing.js` + `projectStorage.js`):**
   - `PATCH /api/series/:seriesId/speaker-identity` didn't normalize Chinese `newName` via `normalizeSpeakerName()` or purge stale name keys from `ep.speakerRegistry`.
   - `handleUpdateSpeakerIdentity()` passed 3 positional args to `saveTimelineOperationToLocalStorage()` (silently returning `null`), didn't call `suppressNextBackendSync()`, didn't apply the backend's normalized JSON response (or fall back to `persistTimelineOperationApi`), and unconditionally called `handleUpdateSpeakerVoice()` with stale closure `speakerRegistry` even when only renaming (corrupting the new name back to `spk_*`).

**Files Modified / Added:**
1. `backend/utils/pinyinSpeakerUtils.js` — enabled `mode: 'surname'` in `pinyin-pro`, exported `stripPinyinDiacritics()`.
2. `backend/models/speakerRegistry.js` — wired `toAsciiPinyinSlug()` into `getSpeakerId()` & `buildCharacterId()`, added diacritic-stripped Pinyin title gender cues to `detectSpeakerGender()`, added alias slug matching in `syncSegmentsWithSpeakerRegistry()`, normalized raw Hanzi on `characterVoiceLocked` segments without touching locked voice, and included `speakerName` on registry entries.
3. `backend/models/segmentModel.js` — normalized raw Hanzi speaker names via `normalizeSpeakerName()` in `createSegment()` while detecting title gender beforehand.
4. `backend/services/pipeline/speakerIdentificationService.js` — folded Hanzi/diacritics in `normalizeCharacterAliasKey()`, normalized `internalTurns` speaker names, and migrated legacy raw-Hanzi `existingSeriesMap` keys in `buildVerifiedSeriesSpeakerMapPatch()`.
5. `backend/routes/seriesRoutes.js` — normalized Chinese `newName` via `normalizeSpeakerName()`, inferred title gender when voice/gender omitted, cleaned superseded registry keys, and returned canonical `speakerId`, `characterId`, `speakerName`.
6. `backend/services/pipeline/stages/stage6PromptAndConsistency.js` — wired `toAsciiPinyinSlug()` into `buildSafeSpeakerId()` so brand-new uploaded series in both Fast OCR and Standard modes generate ASCII-Pinyin speaker IDs.
6. `frontend/src/utils/speakerUtils.js` — added `stripPinyinDiacritics()`, Pinyin title markers in `detectSpeakerGender()`, diacritic-stripped `getSpeakerId()`, Hanzi→Pinyin upgrade in `buildSpeakerRegistry()`, and alias/slug lookup in `applySpeakerVoiceToSegments()`.
7. `frontend/src/utils/projectStorage.js` — made `saveTimelineOperationToLocalStorage()` accept optional `speakerRegistry` and legacy 3-arg calls safely.
8. `frontend/src/hooks/useAudioDubbing.js` — added `speakerRegistryRef`, fixed `handleUpdateSpeakerIdentity()` to suppress stale backend sync, save object-form localStorage + sync PATCH response (with `persistTimelineOperationApi` fallback), and only invoke `handleUpdateSpeakerVoice()` when voice actually changed.
9. `backend/tests/pinyin_speaker_naming.test.js` (new) — 5/5 PASS covering all backend + frontend flows.

**Verification:**
- Speaker/registry/persistence regression suites (10 test files including `pinyin_speaker_naming.test.js`): **105/105 PASS, 0 FAIL**.
- Frontend build (`npm --prefix frontend run build`): **PASS (704ms)**.

### Previous: Fix: Single-Segment Voice Switch 504 Timeout & Backend Port 5000 Crash (502 / ECONNRESET) ✅

**Root Causes Fixed:**
1. **`edge_tts_worker.py` & `pythonEdgeTts.js` 14s Hang & Deadlock:**
   - `pythonEdgeTts.js` spawned `edge_tts_worker.py` with `stdio: ['pipe', 'pipe', 'pipe']` without draining `child.stderr` (4KB Windows pipe buffer fills -> Python blocks permanently on `stderr.write()`).
   - Node timeout (`timeoutMs + 1500`) never killed or respawned the stuck Python worker, leaving retries wedged on the same hung process.
   - `edge_tts_worker.py` called `comm.save(output_path)` with default `connect_timeout=10, receive_timeout=60, max_retries=2`, stacking retries inside Python and holding 0-byte `speech.mp3` open on Windows during timeout (evidenced by stale 0-byte files in `uploads/temp/tts/`).
2. **Backend Port 5000 Crash Vectors (EPIPE / Windows EBUSY / Unhandled Rejections):**
   - `pythonEdgeTts.js`: added `child.stdin.on('error')`, `child.stdout.on('error')`, `child.stderr.on('data')` drain, `rl.on('error')`, `readyPromise.catch(() => {})`, Windows `taskkill /T /F` worker kill/respawn on timeout/EPIPE, and `process.once('exit')` + `server.js` shutdown hook.
   - `uploadWorkspace.js`: added `safeRmDir()` handling Windows `EBUSY`/`EPERM`/`ENOTEMPTY`/`EACCES` without throwing or blocking, with deferred async retry.
   - `ttsService.js`: guarded `Promise.race` losing branch (`workPromise.catch(() => {})`) + stream error listeners in `synthesizeInteractiveEdge()`, hardened `atomicCommitFile()` unlink, tightened interactive Python attempt cap (`14.5s -> 8s`, total budget `22s`, up to 4 fast attempts).
   - `audioRoutes.js`: guarded `res.headersSent || res.writableEnded`, null-safe `err?.code`, safe HTTP status fallback (`Number(upstream.status) || ...`), and deferred `prePersistPromise` via `setImmediate` so TTS dispatches immediately without waiting on 23MB `series.json` stringify.
3. **Single-Segment Interactive Fast-Lane (No `msedge-tts` Fallback):**
   - `audioRoutes.js`: single-segment `POST /api/generate-audio` now defaults `isInteractiveSingle = req.body.batch !== true && req.body.interactive !== false` (routes directly to `synthesizeEditedTextWithPython` + `singleFlightInteractiveTts`, never cascading to slow `msedge-tts`).
   - `frontend/src/hooks/useAudioDubbing.js`: `handleUpdateSegmentVoice()` now also passes `interactive: true`.

**Verification:**
- Backend tests (`python_edge_tts`, `interactive_tts`, `tts_queue_and_storage`, `stage9_tts_findings`, `voice_switch_fast_path`, `voice_instant_visual_assignment`): **43/43 PASS**.
- Frontend `npm run build`: **PASS (778ms)**.
- Live 3x consecutive `POST http://127.0.0.1:5000/api/generate-audio` (alternating Sreymom/Piseth, `forceRegen: true`):
  - Call 1 (cold worker): **200 OK in 1838ms** (`23,492 B`)
  - Call 2 (warm worker): **200 OK in 1122ms** (`22,052 B`)
  - Call 3 (warm worker): **200 OK in 1080ms** (`23,540 B`)
  - `/api/health`, `/api/jobs`, and `/uploads/*`: **200 OK** after every call (0 crashes, 0 leftover temp dirs).

### Previous: Fix: Stage 9 Corrupt Cache Eviction, `batch: true` Queue Mode & Google TTS Khmer URL Chunking ✅

**Files Modified:**
1. `backend/services/pipeline/stages/stage9_generateSegmentTTS.js`
   - Added `validateCachedAudioFile()` (`size >= 500B` + `ffprobe` duration `>= 0.10s`) and `evictCorruptAudioFile()` (deletes corrupt MP3 + `.json` sidecar before re-synthesizing).
   - Fixed existing episode audio reuse, persistent disk cache reuse (`uploads/cache/tts_<sig>.mp3`), and post-synthesis validation so corrupt/HTML/0s files are evicted instead of marked `ready` or cached; disk cache writes are now atomic (`atomicCommitFile`).
   - Passed `batch: true` (and `signal`) from both `generateSegmentTTS` and `autoShortenOverflowingSegments` so Stage 9 uses the batch queue/yield-retry path and preserves the interactive UI fast-lane slot.
2. `backend/services/ttsService.js`
   - Added `segmentKhmerGraphemes()` and `splitTextForGoogleTts()` (`maxRawChars = 180`, `maxEncodedLen = 450`) so `synthesizeWithGoogleFallback()` splits long Khmer text safely without exceeding Google's URL limit or breaking Khmer coeng (`\u17D2`) clusters.
   - Added HTTP `content-type` validation (`audio|mpeg|octet-stream`) and `429` `TTS_RATE_LIMIT` classification in `fetchGoogleTtsChunk()`.
3. `backend/tests/stage9_tts_findings.test.js`
   - Added Tests 6–8 verifying corrupt existing MP3 eviction, corrupt disk cache eviction, `batch: true` propagation, and Khmer URL-length chunking + concatenation.
   - Verified: **43/43 PASS** (`stage9_tts_findings`, `python_edge_tts`, `interactive_tts`, `tts_queue_and_storage`, `tts_question_ending`, `non_speech_tts`).

### Previous: Fix: Stage 6 Truncated/Hallucinated Khmer Translation Auto-Retry (`EP 20 #12 ពិបាក?` & `EP 19 #74`) ✅

Root causes verified from Stage 6 checkpoint `tr_ckpt_*_ep_20_b92726527caf.json` and `series.json`:
- `EP 20` `#12` (`客气啥你想吃啥喝啥`, 9 Hanzi) had been translated as `ពិបាក?` (5 Khmer letters) in Step 1 (`gemini-3.5-flash-lite`), and `EP 19` `#74` (`我死都不知道怎么死的`, 10 Hanzi) had been translated as `លីន ឈ័ន!` (6 Khmer letters, inside a `#70–#74` batch line-shift).
- `isSuspiciouslyShortKhmerTranslation` only triggered at `hanziCount >= 12 && khmerLetterCount <= 5`, and Stage 6's auto-retry loop (`missingRetryIndices`) didn't retry `isSuspiciouslyShortKhmerTranslation` lines at all.
- Additionally, `stage6_generateModeSpecificScript.js` pasted huge multi-cue SenseVoice `spokenAudioText` paragraphs (36+ chars spanning 5 subtitles) into every cue's `surroundingAudioContext`, adding prompt noise and encouraging line drift in 45-cue batches.

**Files Modified:**
1. `backend/utils/translationQuality.js`
   - Widened `isSuspiciouslyShortKhmerTranslation()` to flag `hanziCount >= 12 && khmerLetterCount <= 8` or `hanziCount >= 8 && khmerLetterCount <= 6` (0 false positives across 698 segments of `ep_15..ep_20`, catches both `EP 20 #12` and `EP 19 #74`).
2. `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`
   - Trimmed bloated multi-cue `spokenAudioText` out of `surroundingAudioContext` when `audioTranscript.length > Math.max(targetToTranslate.length * 1.8, 22)` (`prevContext`/`nextContext` already supply clean neighbors).
   - Wired `needsStage6AutoRetry(seg)` (`isPlaceholderTranslationText || isSuspiciouslyShortKhmerTranslation`) into Stage 6's bounded auto-retry batch and single-line rescue, accepting replacement only when it is no longer suspiciously short and updating the Stage 6 checkpoint.
3. `backend/tests/ocr_flicker_and_script_leak.test.js`
   - Added regression test verifying Stage 6 auto-retries `客气啥你想吃啥喝啥 -> ពិបាក?` and omits bloated multi-cue `surroundingAudioContext`: **7/7 PASS** (plus `khmer_semantic_fidelity.test.js` **9/9 PASS**, `turbo_fast_script_generation.test.js` **3/3 PASS**).

### Previous: Fix: Acoustic Gender Override When Gemini Hallucinates Opposite Gender (`EP 20` Clip `#7` & `#2`) ✅

Root cause found from `EP 20` Clip `#7` (`我去切水果`) and `#2` (`我刚忙完没安排一起呗`):
- Clip `#7` had clean deep male acoustic pitch (`f0=123Hz, iqr=18, acC=0.71, male`), yet Gemini Pass 1 guessed `Zhāng Jīngjīng` (`FEMALE`, `conf=0.90`). The previous `strongMaleConflict` (`acC >= 0.74`) and `isStrongCleanTimbreMismatch` (`mm.confidence < 0.82 && acC >= 0.76`) / `cleanAudioContradiction` (`pitch <= 116Hz`) thresholds missed `123Hz / acC=0.71`, letting the wrong female voice pass through.
- Clip `#2` had clean high female pitch (`f0=231Hz, iqr=55, acC=0.89, female`) vs hallucinated `Lín Chuān` (`MALE`) and missed `iqr < 55` / `mm.confidence < 0.82`.

**Files Modified:**
1. `backend/services/pipeline/speakerIdentificationService.js`
   - Lines 681–697 (`findSuspectCuesForFocusedRecheck`): widened `strongFemaleConflict` (`iqr <= 60`, `p25 >= 180 || f0 >= 220`) and `strongMaleConflict` (`acC >= 0.68 && f0 >= 75 && f0 <= 135 && iqr <= 35`) so clean deep male (`123Hz`) and high female (`231Hz`) voices always trigger Pass 2 focused re-listen when Pass 1 Gemini contradicts them.
   - Lines 1702–1717 (`isStrongCleanTimbreMismatch`): added unambiguous deep male (`75–135Hz, iqr <= 35, acC >= 0.68`) and high female (`220–340Hz, iqr <= 60, acC >= 0.84`) acoustic override guards (unless `mm.rechecked && mm.confidence >= 0.92`) so clean vocal physics wins and strips the wrong opposite-gender character name.
2. `backend/tests/ocr_flicker_and_script_leak.test.js`
   - Added end-to-end regression test covering both `EP 20` `#7` (`123Hz` male) and `#2` (`231Hz` female) override paths: **6/6 PASS**.

**Verification:**
- `tests/ocr_flicker_and_script_leak.test.js`: **6/6 PASS**.
- Speaker ID / voice consistency / bugfix exploration & preservation suites (`accurate_speaker_detection_and_voice_assignment`, `active_speaker_recheck`, `p0_speaker_id_and_voice_consistency`, `p0_persistent_character_recognition`, `speaker_identity_and_series_voice_memory`, `character_voice_lock`, `bugfix_speaker_assignment_exploration`, `bugfix_speaker_assignment_preservation`): **all speaker/gender tests PASS (0 regressions)**.

### Previous: Batch Completed `ep_15 → ep_20` (100% Text + Voice) + `EDGE_TTS_CONCURRENCY = 4` Speedup ✅

**Changes:**
- `backend/services/ttsService.js` (line 582): raised default `edgeQueue` concurrency from `3 → 4` (`process.env.EDGE_TTS_CONCURRENCY || 4`, auto-backoff on 429 preserved).
- `backend/services/repairBrokenService.js` (line 774): updated `repair_tts` batch concurrency to `Number(process.env.EDGE_TTS_CONCURRENCY) || 4`.
- Verified `tests/python_edge_tts.test.js`, `tests/interactive_tts.test.js`, `tests/tts_queue_and_storage.test.js`: **26/26 PASS**.
- Backend restarted cleanly on `http://localhost:5000` with `concurrency = 4` + persistent Python `edge_tts_worker.py` + OCR+ASR corroboration + universal Pinyin naming.

**Completed Episodes (`«សង្សារតាំងពីក្មេងបោះបង់ខ្ញុំ»`):**
- `ep_15`: 130 segs | TTS **130/130 (100%)** | `hanziSpk=0`, `dupes=0`, `leaks=0`
- `ep_16`: 110 segs | TTS **108/108 (100%)** | `hanziSpk=0`, `dupes=0`, `leaks=0`
- `ep_17`: 99 segs | TTS **99/99 (100%)** | `hanziSpk=0`, `dupes=0`, `leaks=0`
- `ep_18`: 111 segs | TTS **111/111 (100%)** | `hanziSpk=0`, `leaks=0`
- `ep_19`: 138 segs | TTS **138/138 (100%)** | `hanziSpk=0`, `dupes=0`, `leaks=0`
- `ep_20`: 124 segs | TTS **124/124 (100%)** | `hanziSpk=0`, `dupes=0`, `leaks=0`
- `ep_32`: 75 segs | TTS **75/75 (100%)**
- `ep_21 → ep_31`: stopped cleanly per user request (`tver job 20 hxx baj tver t tt jam nh run vinh mk`).

### Previous: Fix: Interactive Voice-Switch 503/504 Starvation During Background Batch TTS ✅

Root cause verified live while `process_ep16_to_31.js` (batch Step 2 TTS on `ep_18`) was running:
- `edgeQueue` had `concurrency: 2` total, and batch TTS occupied both slots while holding each slot across all 3 internal retries (up to 52s). Interactive UI voice-switch clicks queued up to 28–30s+ and hit `503 TTS_BUSY` / `504 TTS_TIMEOUT`.
- `handleUpdateSegmentVoice()` also passed `maxAttempts: 2` while wrapped in `retryEditedClipTts`, causing 4x stacked retries on `503`.

**Files Modified:**
1. `backend/services/ttsService.js`
   - Raised `edgeQueue` default `concurrency` from `2` → `3` (`EDGE_TTS_CONCURRENCY || 3`) while capping batch workers to `maxBatchSlots = maxConcurrency - 1` (`2`), reserving 1 instant fast-lane slot for interactive UI clicks.
   - `synthesizeWithEdgeNeural()`: batch retries now release the `edgeQueue` slot between attempts (`pythonMaxAttempts: 1` per turn, up to 3 queue turns) so stalled batch segments never starve interactive clicks.
2. `backend/services/pythonEdgeTts.js`
   - Added `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` when spawning `edge_tts_worker.py`.
3. `frontend/src/hooks/useAudioDubbing.js`
   - `retryEditedClipTts()`: also retries `503 TTS_BUSY` once after `retryAfterSec`.
   - `handleUpdateSegmentVoice()`: reduced inner `audioApi` `maxAttempts` from `2` → `1` to prevent double-retrying on top of `retryEditedClipTts`.
4. `backend/utils/translationQuality.js` & `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`
   - Added Romantic / Couple Pronoun Rule (`បង / អូន` instead of `ខ្ញុំ / អ្នក` for lovers/couples) to shared `EXPRESSIVE_KHMER_DUBBING_RULES` and Stage 6 `RULE 4`.
5. `frontend/src/hooks/useSourceProxy.js`, `frontend/src/components/timeline/TimelineEditor.jsx`, `frontend/src/components/timeline/TimelineTracksCanvas.jsx`
   - Allowed immediate read-only `GET /source-proxy` cache check on episode switch so cached 480p fast-seek proxies load immediately instead of staying stuck on raw 1080p `Original Source` during playback (still defers new transcode/polling while playing).
   - Reset timeline `scrollLeft` to `0` (or `currentTime`) when switching to a next episode with no saved view state (fixes timeline staying stuck at `04:57` on `EP 17`).
   - Added overscan coverage guard in `TimelineTracksCanvas` `visibleRange` so zoomed `Auto-Cut by Subs` playback stops re-rendering the entire filmstrip DOM every 2 seconds.
   - Verified: 19/19 playback/proxy tests PASS, `frontend` build PASS (704ms).
6. `backend/workers/local_chinese_ocr_worker.py`, `backend/services/ocr/localChineseOcrService.js`, `backend/services/pipeline/stages/stage3VisionBatchRunner.js`, `backend/tests/bottom_only_dialogue_ocr.test.js`
   - Narrowed default bottom OCR horizontal ROI to `0.08–0.92`, rejected isolated far-left (`x_max <= 0.30`) and far-right (`x_min >= 0.70`) non-centered props, and added explicit Chinese car license plate (`LICENSE_PLATE_RE`, e.g. `闽A·52360`) + pure Latin/numeric prop rejection in both local OCR and Vision scope.
   - Verified: `bottom_only_dialogue_ocr.test.js` 4/4 PASS.

### Previous: Fix: OCR+ASR Corroboration, `20方/20万` Dedup, Universal Pinyin Speaker Names & `ep_15` 100% Verified ✅

**Files Added / Modified:**
1. `backend/services/pipeline/stages/stage3VisionBatchRunner.js` & `stage3_extractChineseSubtitles.js`
   - Replaced flat `FLICKER_GUARD_CHARS` with paired semantic guards (`NEGATION`, `PRONOUN`, `NUMBER`, `ANTONYM`) + `shouldPreferFlickerReplacement()` so `20方` vs `20万`, `生目` vs `生日`, `憨` vs `憋` always collapse into 1 clean cue (preferring `20万` / `生日`) while still protecting `一/二`, `我/他`, `不/没`.
2. `backend/services/pipeline/stages/stage5_reconcileTimelineEvidence.js`, `chunkOrchestrator.js`, `dubbingPipeline.js`
   - Added subtitle-grounded `corroborateOcrCuesWithAsr()` wired into `fast_ocr` mode using local SenseVoice-Small ASR ($0.00 API cost, ~16s) to match OCR cues against real spoken Chinese (`spokenChineseText`) + acoustic Boy/Girl gender without adding phantom ASR-only cues (100/130 matched on `ep_15`).
3. `backend/utils/pinyinSpeakerUtils.js` (new, using `pinyin-pro`), `backend/models/speakerRegistry.js`, `frontend/src/components/timeline/TimelineTracksCanvas.jsx`, `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`
   - Universal Chinese-to-Pinyin speaker naming for ALL series (`林川 → Lín Chuān`, `章菁菁 → Zhāng Jīngjīng`, `老林 → Lǎo Lín`), preserving original Chinese in `chineseName`/`aliases` for cross-episode ID matching.
   - Replaced raw hex unnamed labels (`មិនស្គាល់:850ae634`) with clean numbered labels (`តួប្រុស 1`, `តួស្រី 1..6`).
   - Added strict single-spelling Khmer character transliteration consistency rule in Stage 6.
4. `backend/tests/ocr_flicker_and_script_leak.test.js`
   - Expanded to 5/5 PASS covering `20方/20万`, `corroborateOcrCuesWithAsr`, `chineseNameToPinyin`, `syncSegmentsWithSpeakerRegistry`, and Greek script leak rejection.

**Live End-to-End Verification (`ep_15`):**
- Step 1: 130 clean segments, **0** raw Chinese speaker names (`Lín Chuān`, `Zhāng Jīngjīng`, `Lǎo Lín`), **0** hex unnamed IDs, `#5` (`姐怪不得林川管你要20万`) merged to 1 clean cue `[15.0s → 17.2s]` with male voice (`km-KH-PisethNeural`), consistent Khmer spelling `លីន ឈ័ន`.
- Step 2 (`repair-broken` + persistent Python `edge_tts_worker.py`): **130/130 (100%, 0 remaining broken)** in 1 click with live progress (`62% → 86% → 88% → 100%`) and rebuilt `ep_15_narration_khmer.mp3`.
- Backend tests: **26/26 PASS**; Frontend `npm run build`: **PASS (774ms)**.

### Previous: Fix: Repair Broken Voice Silent Playback, 30-Min Freeze, OCR Flicker Dedup & Greek Leak ✅

**Root Causes Fixed:**
1. **Silent playback after partial Repair Broken (`backend/services/repairBrokenService.js`):**
   - Previously `ep.fullAudioUrl` and `ep.hasAudio` were ONLY persisted when `finalScan.totalBrokenCount === 0`, leaving `fullAudioUrl: null` (100% silent!) even when 125/133 segments succeeded and `ep_XX_narration_khmer.mp3` was rebuilt.
   - Now ALWAYS persists `fullAudioUrl`, `fullAudioPath`, and `hasAudio: true` whenever `narrationSynced && voiceFixed > 0`, adds automatic **Pass 2 retry** for transient Edge TTS failures, and streams live TTS segment progress (`62% -> 86%` with `current/total`) via `getTtsJobProgress()`.
2. **Persistent Python `edge_tts` Worker (`backend/workers/edge_tts_worker.py` & `backend/services/pythonEdgeTts.js`):**
   - Eliminates per-segment `python.exe` cold-start overhead (~2s/clip) by serving concurrent `edge_tts.Communicate` requests over JSON stdin/stdout (benchmarked 6 clips at concurrency=3 in 13.55s, ~3–4x faster than CLI), with transparent fallback to `edge-tts` CLI and idle auto-shutdown.
3. **ScriptReviewTab Repair UX (`frontend/src/components/media/ScriptReviewTab.jsx`):**
   - Auto-reattaches to active `repair_broken` jobs on mount/episode-switch instead of resetting button state.
   - Polls `/api/tts/progress` + passes `{ seriesId, episodeId }` to `fetchJobStatusApi` so the button shows live `current/total (%)` progress instead of looking frozen.
4. **Step 1 OCR Flicker Dedup + Greek Script Leak + TTS Cancel Safety:**
   - `backend/services/pipeline/stages/stage3VisionBatchRunner.js` & `stage3_extractChineseSubtitles.js`: added `isSingleCharOcrFlickerMatch()` to merge 1-char OCR visual flicker splits (`憋`/`憨`, `生日`/`生目`) while protecting negations/pronouns/numbers/short lines.
   - `backend/utils/translationQuality.js`: added Greek Unicode range (`\u0370-\u03FF\u1F00-\u1FFF`) to `FOREIGN_SCRIPT_LEAK_REGEX`.
   - `backend/services/ttsService.js`: cleared `{ error: null, _failed: false }` on successful retry and prevented undefined-hole truncation on early cancel/abort.
   - Added `backend/tests/ocr_flicker_and_script_leak.test.js` (3/3 PASS).

**Episode State (`«សង្សារតាំងពីក្មេងបោះបង់ខ្ញុំ»`):**
- `ep_32`: Fresh Step 1 + 75/75 TTS complete.
- `ep_15`: Fresh Step 1 (`dupes=0, leaks=0`) + **133/133 (100%) TTS complete**, `audioGenerated: true`, `audioOutdated: false`, `fullAudioUrl` set.
- `ep_14`, `ep_16`, `ep_17`, `ep_24`: Fresh Step 1 complete (`dupes=0, leaks=0`); paused before `ep_16..ep_31` per user request (`tver 15 hxx job sin kom tan tver`).

**Verification:**
- `backend` tests (`python_edge_tts`, `interactive_tts`, `tts_queue_and_storage`, `ocr_flicker_and_script_leak`, `repair_broken_segments`): 37/38 PASS (1 pre-existing Stage 4 ASR test untouched).
- `frontend`: `npm run build` PASS (904ms).
- Live `POST /api/jobs/repair-broken` on `ep_15` (8 remaining segments): **8/8 fixed → 133/133 (100%)**, `fullAudioUrl` populated.

### Previous: Test & Voice Generation: `«សង្សារតាំងពីក្មេងបោះបង់ខ្ញុំ» / ep_32` + Stale `_failed` Fix ✅

1. **Step 1 (`fast_ocr`) Live Test on `ep_32` (`job_1796113284823_8a14dd2e`):**
   - Completed in **116.7s** (`75` segments, `100%` translation completeness, `0` false positives from the vertical right-side disclaimer `内容虚构切勿带进现实 无不良引导`).
   - Verified directly against extracted video frames (`00:00.3`, `00:06.2`, `00:33.5`, `00:34.8`, `00:36.0`, `00:43.6`, `00:44.9`, `01:31.0`, `02:13.5`, `02:14.5`, `02:15.6`, `02:25.0`, `02:28.5`).
   - **Step 1 Issues Found (4 minor items out of 75):**
     - OCR 1-char flicker duplicate splits: `#24/#25/#26` (`憋`/`憨`, 1 line split into 3) and `#51/#52` (`生日`/`生目`, 1 line split into 2).
     - Khmer translation typos (`gemini-3.5-flash-lite`): `#58` leaked Greek chars (`កុំមក δελεាខ្ញុំអី។`), `#46` garbled ending (`ឯងជាអ្នកនិយាយវាគ្ហសស!`).
     - Minor speaker gender swaps: `#25` (inside duplicate), `#30`, `#32`, plus `#60` phantom speaker `លី ស៊ាវ` (still male voice).
     - Minor timing lead on `#70` (`亲` starts ~02:14.2 vs `02:12.80`).
2. **Bug Fixed in `backend/services/ttsService.js` (line 1921):**
   - `generateSingleSegmentAudio()` now explicitly clears `{ error: null, _failed: false }` when `voiceMatchesRequested` is true (previously stale `_failed: true` and `error` from an earlier failure stayed stuck even after retry succeeded).
   - Verified `tests/python_edge_tts.test.js`: 6/6 PASS.
   - Note: running backend PID `27952` (started 14:58) should be restarted to load the latest `ttsService.js` / `pythonEdgeTts.js` / `audioRoutes.js` changes in memory.
3. **Voice Generation (`ep_32`):**
   - **75/75 (100%)** segments synthesized & verified (`39` `km-KH-PisethNeural`, `36` `km-KH-SreymomNeural`, `0` failed).
   - Master narration rebuilt and persisted in `series.json`: `ep_32_narration_khmer.mp3` (`857.5 KB`, `audioGenerated: true`, `audioOutdated: false`).

### Previous: Fix: Edge TTS `1006 (ConnectionClosedBeforeAudio)` 500 & `504` Gateway Timeout Auto-Recovery ✅

Root cause verified via live probes against Microsoft Edge TTS (`speech.platform.bing.com`):
- Microsoft's free Khmer neural voices (`km-KH-PisethNeural` / `km-KH-SreymomNeural`) complete healthy/warm calls in ~0.8–3.2s, slow cold calls in ~8.5–12.6s, and randomly stall ~13.2s before dropping with WebSocket close code `1006` (`ConnectionClosedBeforeAudio`).
- Previous `synthesizeEditedTextWithPython()` ONLY retried `1006` when text lacked ending punctuation (`!/[។!?？.,]$/`), so ~95% of punctuated Khmer lines got 0 retries and crashed with HTTP 500 or hit the 14s timeout (HTTP 504).

**Files Modified:**
1. `backend/services/ttsService.js`
   - `isTransientTtsError()`: classifies `TTS_EMPTY_STREAM`, `TTS_TIMEOUT`, `connection closed before audio`, and `1006` as transient.
   - `synthesizeEditedTextWithPython()`: added bounded retry loop (up to 3 attempts; 27.5s interactive budget / 52s batch budget; 14.5s interactive / 16s batch per-attempt cap) on `TTS_EMPTY_STREAM`, `TTS_TIMEOUT`, and transient socket drops — works on punctuated AND unpunctuated Khmer text (still appends `។` if unpunctuated), while never retrying `429` or missing CLI.
   - `synthesizeInteractivePreferred()`: prevents `TTS_EMPTY_STREAM` from cascading into `msedge-tts` (which trips HTTP 429).
2. `backend/services/pythonEdgeTts.js`
   - Also maps `IncompleteAudio` and `NoAudioReceived` to `TTS_EMPTY_STREAM` without tripping `429`.
3. `backend/routes/audioRoutes.js`
   - Maps exhausted `TTS_EMPTY_STREAM` to HTTP `503` with `code: 'TTS_EMPTY_STREAM'` and `Retry-After: 2` instead of raw HTTP `500`.
4. `frontend/src/hooks/useAudioDubbing.js`
   - `retryEditedClipTts()`: retries confirmed `503` `TTS_EMPTY_STREAM` once after cooldown in addition to `429` (still never retries ambiguous timeouts).
5. `backend/tests/python_edge_tts.test.js` & `backend/tests/interactive_tts.test.js`
   - Added regression tests for punctuated `1006` retry, `TTS_TIMEOUT` retry, no-retry on `429`, and frontend `503` `TTS_EMPTY_STREAM` auto-retry.

**Verification:**
- `backend` TTS unit tests: **51/51 PASS**, 0 FAIL.
- `frontend`: `npm run build` PASS (1.43s).
- Live end-to-end test on real failing Khmer sentences: recovered live `TTS_EMPTY_STREAM (1006)` automatically on retry.

### Previous: Fix: Edge TTS Persistent 429 Error + Concurrency=2 Queue & Voice-Switch Auto-Retry ✅

Root cause verified via live testing against Microsoft Edge TTS endpoints:
- `node-edge-tts@1.2.11` (`api.msedgeservices.com`, `Sec-MS-GEC-Version=1-143.0.3650.75`) failed with HTTP `429` on 100% of calls.
- `msedge-tts@2.1.0` (`api.msedgeservices.com`, `Sec-MS-GEC-Version=1-143.0.3650.96`) failed with HTTP `429` on ~60% of calls (2/5 OK).
- Python `edge-tts@7.4.2` (`speech.platform.bing.com`, `Sec-MS-GEC-Version=2-143.0.3650.75` + `MUID` cookie) succeeded 11/11 (100% OK, including 6/6 at concurrency=2 in 5.5s).

**Files Modified:**
1. `backend/services/ttsService.js`
   - `edgeQueue`: default `concurrency` lowered from `4` → `2` (`EDGE_TTS_CONCURRENCY || 2`), `interactiveWaitMs` raised to `30000` so rapid sequential voice/clip clicks wait in queue smoothly.
   - `synthesizeInteractivePreferred()`: switched primary transport to Python `edge-tts` (`synthesizeEditedTextWithPython`) when CLI is installed, with `msedge-tts` (`synthesizeInteractiveEdge`) fallback only when CLI is missing or on non-429/non-timeout transient errors; bypassed broken `node-edge-tts`.
   - `synthesizeInteractiveEdge()`: safely defaulted `rate || '+0%'` and `pitch || '+0Hz'`.
   - `synthesizeEditedTextWithPython()`: auto-retries once with Khmer sentence stop (`។`) if Microsoft closes with `1006` (`TTS_EMPTY_STREAM`) on short unpunctuated Khmer phrases.
2. `backend/services/pythonEdgeTts.js`
   - Prevented `ConnectionClosedBeforeAudio` (close code 1006) help text (`"...or rate limiting"`) from being misclassified as HTTP `429` (`TTS_EMPTY_STREAM` instead).
3. `frontend/src/hooks/useAudioDubbing.js`
   - Wrapped `generateSingleSegmentAudio` in `handleUpdateSegmentVoice`, `handleUpdateSegmentSpeed`, and `handleUpdateSegmentDelivery` with `retryEditedClipTts` (waits out confirmed 429 cooldown and auto-retries once instead of immediately reverting voice; cancels cleanly if superseded).
   - Increased `handleUpdateSegmentVoice` `timeoutMs` from `25000` → `35000` for queued switches.
4. `backend/tests/interactive_tts.test.js` & `backend/tests/python_edge_tts.test.js`
   - Updated preferred-provider rate-limit/fallback test and added regression coverage for `ConnectionClosedBeforeAudio` not triggering `429`.

**Verification:**
- `frontend`: `npm run build` PASS (1.00s)
- `backend` TTS tests (`interactive_tts`, `python_edge_tts`, `tts_queue_and_storage`, `tts_smart_skip_and_progress`, `clip_speed_tts`, `non_speech_tts`, `tts_question_ending`): 0 HTTP 429 errors, all passing.

### Previous: P0 Fix: Bottom-Only Chinese Dialogue Subtitle OCR ✅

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
- Backend API: `http://localhost:5000` (user-managed terminal)
- Frontend Studio UI: Vite dev server (`frontend/`)

## Next Steps
- Restart backend terminal if running `npm start` (auto-reloads if running `npm run dev`) so the `speakerIdentificationService.js` acoustic override fix is live.
- User will run `ep_21 → ep_31` directly with the updated voice gender accuracy fix.
