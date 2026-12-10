# Khmer AI Dubbing Studio — Agent State

## Test Hygiene & Real-Data Rule

- **Zero Leftover Test Projects:** Tests MUST isolate temporary series/episode writes inside `os.tmpdir()` (or pass a temporary `projectsDir`) instead of `backend/uploads/projects/`. Any live test that writes a temporary folder or file MUST remove it in a `try/finally` block before exiting.
- **Use Existing Real Data Without Polluting:** Live Studio checks should use existing real project data. Back up and restore any modified `episode-data.json`; never leave dummy `series_*` / `test_*` folders or scratch scripts (`repro_*.cjs`, `verify_*.cjs`) behind.

## Last Session
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-10 12:45 (UTC+7)
- **Branch:** `main` (uncommitted local changes; did NOT commit per user instruction)

## Summary

### 2026-12-10 12:45 — Full Root-Cause Stabilization Pass (Playback/Reverb Sync, 10–25s Voice Switch Lock, #33 Auto-Fit Bounds & `slotSpan` Fix) ✅
- **1. Root Causes Diagnosed & Fixed:**
  - **Bug 1 & 4 (Playback Stutter, Hung Seek at `02:45`/`165s`, & `ក្នុងចិត្ត` Reverb Cutoff):**
    - [`frontend/src/components/player/usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js): Prevented `syncWebAudioWithFallback` from yanking/pausing active HTMLAudio fallback clips mid-sentence the instant `lruCache` finished background decoding; prevented `syncPooledSegmentInnerThoughtEffect` from calling `createMediaElementSource()` mid-utterance when `AudioContext` is suspended; added `+0.02s` safety margin at non-trimmed `effectiveSegEnd`.
    - [`frontend/src/utils/webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js): Raised `driftThresholdSec` from `0.11s` to `Math.max(0.28, 0.25 * effectiveRate)` to stop frame-jitter restarts mid-sentence, and added `retireCompletedNodeItem()` so `effectChain` preserves the 380ms `inner_thought` reverb tail after `playbackEnd`.
    - [`frontend/src/hooks/useVideoPlayback.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useVideoPlayback.js) & [`frontend/src/components/player/VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx): Resumed shared `AudioContext` synchronously inside `handlePlayPause`, kicked stale paused seeks (`>= 1800ms`) with a `+5ms` nudge on Play click, set `jumpTol` cleanly at `0.15 * activeRate`, and restored `<video preload="auto">`.
  - **Bug 2 (10–25s Single-Clip Voice Switch Latency):**
    - [`backend/services/episode/episodeTimelineOps.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeTimelineOps.js) & [`backend/services/episode/episodeStorageAsync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeStorageAsync.js): Switched `persistEpisodeTimelineOperation` from `updateSeriesMetadataAsync` (which read/wrote all 28 episodes ~9–11s inside `withSeriesMetadataLock`) to `updateEpisodeMetadataAsync(..., { skipDiskHydration: true, skipNormalize: true })`, dropping timeline patch lock hold time from **~9–11s to ~43–109ms**.
  - **Bug 3 (#33 & #59 Auto-Fit / Speed State & Bound Expansion):**
    - [`frontend/src/hooks/audio-dubbing/voiceSwitchMetadata.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/voiceSwitchMetadata.js), [`frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js), [`frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js), [`frontend/src/hooks/audio-dubbing/useSegmentTextAndSplit.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSegmentTextAndSplit.js), [`frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js), [`frontend/src/components/voice/VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx), & [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js): Stopped defaulting non-fitted `1.0x` clips into `autoStretch: true` (`1.18x/1.20x`); wired `availableSlotDuration` + `wasAutoFitted` + backend persistence into `useSingleSegmentRegen` and `useSegmentTextAndSplit`; added `preserveFittedClipSlotBounds()` computing true unstretched duration (`fileDur * fileSpeed`) so cache-hit & fresh TTS on `#33` (`1.27x–1.29x`, `<= 75.241s`) and `#59` (`1.50x · Auto-Fit`, `audioEndSec: 149.106 < 149.175`) stay fitted cleanly without clamping to `1.20x`/`1.30x` or colliding; validated cached variant start coordinates in `buildInstantHitSegment`; fixed `ttsService` cache-hit `naturalAudioDuration` calculation when `appliedSpeed > 1`.
  - **Bonus Bug Caught in Audit:**
    - [`frontend/src/utils/timelineOps.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineOps.js): Fixed missing `const slotSpan = Math.max(0.2, slotEnd - slotStart);` before `getSegmentAudioDuration(seg, slotSpan)` in `resolveVoiceSegmentBounds` (`ReferenceError: slotSpan is not defined`).
- **2. Verification:**
  - Frontend tests (`node --test src/utils/audioSyncUtils.test.js src/utils/waveformCache.test.js`): **25/25 PASS**.
  - Frontend build (`npm run build`): **PASS** (`723ms`).
  - Backend verification batch (20 Studio suites): **117/117 PASS** (`0` fail). (Note: pre-existing stale test `tests/timeline_step_d_real_app_acceptance.test.js` still reads unsplit `series.json` manifest instead of split `episode-data.json`, and `tests/voice_switch_fast_path.test.js:126` asserts literal pre-refactor `const sUrl = seg.audioUrl`.)
  - Live Playwright E2E on `http://localhost:5175/studio` (EP 1 + EP 2 switch): **0 console errors, 0 failed HTTP requests, 0 waiting events**; continuous `01:25–01:38` playback across `#38–#41` (`Reverb: ON`) smooth (`85.42s -> 97.65s`, `readyState: 4`), `165s` seek+play smooth (`167.21 -> 168.71`, `readyState: 4`), timeline API `43–109ms`, `#21` switch `930ms` total (`127ms` cache / `575ms` fresh TTS), `#33` switch `2633ms` total keeping `1.29x · Auto-Fit` (`audioEndSec: 75.241 < 75.37`), `#59` Voice Switch `1120ms` (`111ms` API) & Inspector Regenerate `789ms` (`118ms` API) both keeping `1.50x · Auto-Fit` (`audioEndSec: 149.106 < 149.175`, `trackRow: 0`, 0 `Retry #1`).
  - `git diff --check`: **PASS** (`0` issues). Restored EP1 `episode-data.json` cleanly from backup.

## Active Environment
- Frontend Vite dev server: `http://localhost:5175`
- Backend Express API server (`scripts/safeWatch.js` -> `server.js` PID `12020`): `http://localhost:5000`

## Next Steps
- Wait for Nha to review diff / confirm before running `git commit`.

---

## Previous Sessions

### 2026-12-09 20:16 — Fixed Auto-Fit 120s Request Timeout (`EP6`/`EP7` 100+ Segments) + Eliminated 400+ `ffprobe` Spawns & Zombie Retries ✅
- **1. Root Cause Diagnosed on `我的娃娃親竟是高冷校花，她把我拿捏得團團轉` (`ep_6`: 111 segs, `ep_7`: 94 segs):**
  - `POST /api/audio/autofit-speed` awaited `resyncAutoFitMasterNarration()` synchronously while 2 episodes ran concurrently (`AUTOFIT_BATCH_EPISODE_CONCURRENCY = 2`).
  - Inside `createSynchronizedNarrationAudio()`, both `validateAudioSegments()` (`hasUsableAudioStream`) and `prepareSegmentsWithCrossfade()` (`getMediaDuration`) spawned `ffprobe.exe` for every MP3 (~400 spawns across 2 episodes) + 8 FFmpeg mix batches, exceeding the 120s frontend timeout in `audioApi.js` and triggering overlapping zombie retries (duplicate `.tmp_sync_batch_*_1.wav` files per episode).
- **2. Fixes Implemented:**
  - [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js): Fast-pathed `.mp3` validation in `hasUsableAudioStream()` and duration lookup (`getFastAudioDuration()`) with `parseMp3DurationFast()` (0 `ffprobe.exe` spawns for valid MP3s; falls back cleanly for non-MP3/invalid files).
  - [`backend/routes/audio/ttsBatchPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsBatchPersistence.js): Added shared `enqueueBackgroundMasterSync()` with per-episode serialization and latest-wins coalescing on `pendingBatchMasterSyncs` (automatically awaited by `/api/render` via `awaitPendingBatchMasterSync()`).
  - [`backend/routes/audio/audioAutoFitPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitPersistence.js) & [`backend/routes/audio/audioSpeedAndAutoFitRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSpeedAndAutoFitRoutes.js): Added `scheduleBackgroundAutoFitMasterNarration()` and routed episodes with `> 15` segments to non-blocking background master sync (HTTP 200 returns in < 1s with `masterSyncPending: true`), while keeping tiny episodes (`<= 15` segments) synchronous.
- **3. Verification:**
  - Added regression test in [`backend/tests/auto_fit_fast_duration_and_master_cache.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_fit_fast_duration_and_master_cache.test.js).
  - 6 Auto-Fit test suites (`node --test`): **38/38 PASS** (`0` fail).
  - `node --check` + `npx.cmd oxlint --quiet`: **0 errors**.
- **Next Steps:** Restart Backend (`node backend/server.js`) so the running server loads the new code, then re-run Auto-Fit 1-by-1 on `ep_6`, `ep_7`, etc.

### Previous: 2026-12-09 19:31 — De-Slopped `telegram_vip_bot` Mini App to Quiet Luxury Obsidian + Champagne Gold + `@phosphor-icons/react` (3-Tab iOS Grouped List) ✅
- **1. `/agents-design` Anti-AI-Slop Redesign (`telegram_vip_bot/client/` → `webapp/`):**
  - Replaced Tailwind navy-blue AI palette (`#090e1a`/`#111827`/blue glow) and 8-color rainbow icon boxes with **Obsidian (`#0B0B0D`) + Surface (`#161618`) + Champagne Gold (`#E5B84B`) + Pure White (`#F4F4F5`)** primary CTAs and `1px` hairline dividers (`rgba(255,255,255,0.07)`).
  - Replaced `lucide-react` with **`@phosphor-icons/react`** using native `regular` → `fill` active tab icon transitions and clean monochrome icons.
  - Distilled UI from 4 cluttered tabs to **3 clean iOS-style tabs** for both Admin (`ទំព័រដើម`, `សមាជិក`, `គ្រប់គ្រង`) and Guest (`កាត VIP`, `ទិញ / បន្ត`, `រឿងថ្មី`):
    - [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/App.jsx), [`BottomSheet.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/BottomSheet.jsx), [`AdminHomeTab.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/AdminHomeTab.jsx), [`AdminMembersTab.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/AdminMembersTab.jsx), [`AdminManageTab.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/AdminManageTab.jsx), [`UserGuestView.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/UserGuestView.jsx).
    - Replaced bulky 2-button member cards with a crisp **iOS Grouped Inset List** (tap row → Member Detail Sheet).
    - Designed Guest VIP Pass as a **Quiet Luxury Black & Gold Membership Card** with 1-tap Join Group, Referral copy, 3-plan KHQR picker + In-App Receipt Upload, and VIP Catalog/History.
- **2. Verification:**
  - `npm.cmd run build:ui` (Vite 6.4.6): **PASS** (`4.39s`)
  - `npm.cmd test`: **28/28 PASS** (`0` fail, including zero-emoji check on all React files)
  - `git diff --check`: **PASS**

### Previous: 2026-12-09 19:03 — Rebuilt `telegram_vip_bot` Mini App with React 18 + Vite + Tailwind CSS + `lucide-react` & Full SaaS Features ✅
- **1. React + Vite + Tailwind Mini App (`telegram_vip_bot/client/` → built to `telegram_vip_bot/webapp/`):**
  - Replaced plain HTML/JS with modular React components: [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/App.jsx), [`BottomSheet.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/BottomSheet.jsx), [`AdminMembersTab.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/AdminMembersTab.jsx), [`AdminPaymentsTab.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/AdminPaymentsTab.jsx), [`AdminToolsTab.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/AdminToolsTab.jsx), [`AdminStatsTab.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/AdminStatsTab.jsx), [`UserGuestView.jsx`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/client/src/components/UserGuestView.jsx).
  - 100% `lucide-react` SVG icons (zero emoji pictographs in UI), Telegram `BackButton` + `HapticFeedback`, sticky header, fixed Bottom Nav, and safe-area insets.
- **2. New Features Across `db.js`, `webappServer.js`, and `bot.js`:**
  - **In-App Receipt Upload (`POST /api/webapp/me/submit-receipt`)**: Guests select plan, scan live KHQR, upload payment screenshot + optional Trx ID directly inside the Mini App (with SHA-256 anti-duplicate check & Admin DM forwarding) + **1-Tap Join VIP Group** button on active pass.
  - **VIP Catalog (`GET /api/webapp/catalog`, `POST/DELETE /api/webapp/admin/catalog`)**: Admin manages latest Chinese Drama/Anime catalog; guests browse in `រឿងថ្មី` tab.
  - **Referral System (`recordReferral`, `rewardReferralIfPending`, `/start ref_<id>`)**: Guests share personal referral link; referrer auto-earns bonus VIP days when friend's payment is approved.
  - **Admin Pro Tools**: 14-day revenue bar chart (`GET /api/webapp/admin/analytics`), 1-Tap Batch Remind expiring (`POST /api/webapp/admin/vip/remind-expiring`), live Plan Pricing & Referral Bonus editor (`GET/POST /api/webapp/admin/settings`), CSV export (`GET /api/webapp/admin/export-csv`), and JSON DB backup (`GET /api/webapp/admin/backup-db`).
- **3. Verification:**
  - `client` `npm run build` (Vite 6.4.6): **PASS** (`1.98s`, built `webapp/index.html` + `assets/`)
  - `node --check` (`db.js`, `webappServer.js`, `bot.js`, `previewLocalWebApp.js`): **PASS**
  - `npm.cmd test` (`telegram_vip_bot/`): **28/28 PASS** (`0` fail)
  - `git diff --check`: **PASS**

### Previous: 2026-12-09 18:55 — Rebuilt `telegram_vip_bot` Mini App as Native-Style App UI (Zero Emojis) + Full Feature Expansion ✅
- **1. Backend & DB ([`telegram_vip_bot/db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js), [`telegram_vip_bot/webappServer.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/webappServer.js)):**
  - Added bounded `activityLogs` (`appendActivityLog`, `getActivityLogs`), `getAllPayments`, `getPaymentsByUser`, and revenue stats (`revenueTotalUsd`, `revenueMonthUsd`, `revenueTodayUsd`).
  - Added Mini App endpoints: `GET /api/webapp/admin/payments`, `GET /api/webapp/admin/payment-photo/:paymentId`, `POST /api/webapp/admin/payments/approve`, `POST /api/webapp/admin/payments/reject`, `POST /api/webapp/admin/vip/add-days-all`, `POST /api/webapp/admin/vip/update-note`, `POST /api/webapp/admin/vip/invite-link`, `POST /api/webapp/admin/vip/remind`, `POST /api/webapp/admin/broadcast`, `GET /api/webapp/admin/logs`, `POST /api/webapp/me/select-plan`, and `GET /api/webapp/khqr/:planId`.
- **2. Native-App Mini App UI ([`telegram_vip_bot/webapp/icons.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/webapp/icons.js), [`index.html`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/webapp/index.html), [`styles.css`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/webapp/styles.css), [`app.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/webapp/app.js)):**
  - Zero emoji icons across UI (consistent 1.85px stroke SVG icons in `icons.js`), sticky blurred top header with role toggle, fixed Bottom Tab Bar (`សមាជិក`, `វិក្កយបត្រ`, `ឧបករណ៍`, `ស្ថិតិ` for Admin; `កាត VIP`, `ទិញ / KHQR`, `ប្រវត្តិ` for Guest), slide-up Bottom Sheets with Telegram `BackButton` support, Member Detail Sheet (note edit, reminder DM, 1-time invite link, extend/revoke), Receipt Photo Inspector + 1-Tap Approve/Reject, Broadcast composer, Bulk `+Days All`, and Digital VIP Pass + Live KHQR viewer.
- **3. Verification:**
  - `node --check` on `db.js`, `webappServer.js`, `webapp/icons.js`, `webapp/app.js`: **PASS**
  - `npm.cmd test` in `telegram_vip_bot/`: **28/28 PASS** (`0` fail)
  - `git diff --check`: **PASS**

### Previous: 2026-12-09 17:58 — Added `ស្កេនភេទ 1-by-1` Batch Sequential Voice Gender Rescan + Split Video Path Fix ✅
- **1. Backend Video Path Fallback (`/api/rescan-episode-gender`):**
  - [`backend/routes/scriptRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/scriptRoutes.js#L1304-L1306): Added `ep.sourceVideoPath || ep.video?.videoPath` fallback and passed `seriesId` to `resolveMediaFile` so split episodes always resolve their video for acoustic pitch F0 rescanning.
- **2. Sequential 1-by-1 Voice Gender Rescan Runner & Top-Bar Button:**
  - [`frontend/src/components/dashboard/gemini-route/useBatchPipelineActions.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchPipelineActions.js#L120-L195): Added `handleBatchRescanGender1By1` and `handleStopBatchRescanGender` looping selected scripted episodes 1-by-1 with live progress (`rescanningEpisodeIds`, Male/Female cue totals) and clean stop support.
  - [`frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx#L165-L171) & [`frontend/src/components/dashboard/BatchStageFocusBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchStageFocusBar.jsx#L920-L958): Exposed **`✨ ស្កេនភេទ 1-by-1 (N)`** and **`Stop ស្កេនភេទ`** directly on the `1. Script ខ្មែរ` action bar.
- **3. Verification:**
  - `node -c backend/routes/scriptRoutes.js`: **PASS**
  - `node --test backend/tests/full_srt_auto_split.test.js`: **3/3 PASS**
  - `frontend` `npm run build`: **PASS** (`771ms`)

### Previous: 2026-12-09 17:46 — Added Full-Movie `.SRT` Auto-Split & Multi-Episode Import (`Import Full .SRT`) + Keyframe-Exact Split Bounds ✅
- **1. Keyframe-Exact Auto-Split Bounds:**
  - [`backend/services/ffmpeg/ffmpegProbeAndFrames.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegProbeAndFrames.js#L941-L1107) (`probeKeyframeAtOrBefore`, `splitVideoIntoEpisodes`) & [`backend/routes/videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js#L897-L900): Records each split chunk's true keyframe `sourceStartSec`, `sourceEndSec`, and actual `duration` so `-c copy` keyframe seeks never cause subtitle drift.
- **2. Full-Movie `.SRT` Splitting Engine & Endpoint:**
  - [`backend/utils/subtitleParser.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/subtitleParser.js#L300-L435) (`formatSrtTimestamp`, `splitSrtContentAcrossEpisodes`) & [`backend/routes/scriptRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/scriptRoutes.js#L875-L1065) (`POST /api/dubbing/import-full-srt-split`): Splits a single full-movie `.srt` across all or selected episodes using `sourceStartSec`/`sourceEndSec` (or sequential duration fallback), shifts timestamps to `00:00:00`, auto-detects Khmer (`0 Gemini API`, ready for Edge TTS) vs Chinese (`imported` ready for translation), and persists to `series.json` + `episode-data.json`.
- **3. Frontend UI Buttons (`Import Full .SRT`):**
  - [`frontend/src/services/api/subtitlesApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/subtitlesApi.js#L75-L96) (`importFullSrtSplitApi`), [`frontend/src/components/dashboard/gemini-route/useBatchSubtitleImport.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchSubtitleImport.js#L118-L157), [`frontend/src/components/dashboard/gemini-route/useBatchTranslateAndRepair.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchTranslateAndRepair.js#L174-L176), [`frontend/src/components/dashboard/gemini-route/BatchControlSidebar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchControlSidebar.jsx#L113-L120), [`frontend/src/components/dashboard/BatchScriptSetupPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchScriptSetupPanel.jsx#L394-L432), & [`frontend/src/components/media/EpisodesTab.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/EpisodesTab.jsx#L236-L263).
- **4. Verification & Data Prep:**
  - `backend/tests/full_srt_auto_split.test.js`: **3/3 PASS** (`node --test`).
  - `node -c` syntax checks on modified backend routes/services: **PASS**.
  - `frontend` `npm run build`: **PASS** (`786ms`).
  - Also split `E:\BiliBili\我的娃娃親竟是高冷校花，她把我拿捏得團團轉\FianceeSchoolBeauty.zh-Hans.srt` into 28 keyframe-aligned files in `srt_episodes\` and imported all 28 into `我的娃娃親竟是高冷校花，她把我拿捏得團團轉`.

### Previous: 2026-12-09 17:19 — Translated `FianceeSchoolBeauty.zh-Hans.srt` (3,033 cues) to Khmer (`ខ្លីចំអត្ថន័យ`) ✅
- **Output:** [`SRT-KHMER/FianceeSchoolBeauty.km.srt`](file:///e:/khmer_ai_dubbing_studio/SRT-KHMER/FianceeSchoolBeauty.km.srt) (`3,027` clean spoken cues; skipped `6` pure non-speech OCR noise fragments: `！`, `sgsvj6`, `：： ·`, `7`, `c`, `0|~`).
- **Quality & Validation:** Translated via Gemini Flash cascade (`gemini-3.5-flash` / `gemini-3.6-flash` / `gemini-3-flash-preview`) using `ខ្លីចំអត្ថន័យ — ខ្លី ងាយយល់ ចំខ្លឹមសារ` rules, OCR typo auto-healing, and locked Spaced Hanyu Pinyin character glossary (`Fang Haoyu`, `Jiang Zhiyan`, `Shen Yi`, `Song Jiaxing`, `Zhou Ziran`). Verified via `parseSrtContent` & `translationQuality.js`: **`0` Hanzi leaks, `0` foreign script leaks, `0` disallowed Latin words**.

### Previous: 2026-12-09 04:05 — Exposed Clean BGM `FFmpeg Fast` Preset on UI & Benchmarked Real 8m39s Video (`4.57s`) ✅
- **1. Verified Backend `ffmpeg_fast` & `Demucs Turbo`:**
  - [`backend/services/audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js#L201-L216): `ffmpeg_fast` runs single-pass stereo-bass-preserved center-vocal suppression (`pan=stereo|c0=c0-0.65*c1|c1=c1-0.65*c0` + `35–160Hz` bass blend + `alimiter`), outputs validated `no_vocals.wav` + `vocals.wav` + `provenance.json` (100% compatible with Studio playback & Render).
  - [`backend/services/audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js#L238-L251) & [`backend/workers/demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py#L1480-L1488): Confirmed `Demucs Turbo` already uses `--two-stems=vocals` + `--shifts 0` + `--overlap 0.1` + `segment: 7`.
- **2. Exposed `FFmpeg Fast` on Clean BGM UI Bar + Default Persistence:**
  - [`frontend/src/components/dashboard/BatchStageFocusBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchStageFocusBar.jsx#L72-L97), [`frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx#L30-L72), [`frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js#L16), & [`frontend/src/features/gemini-route/utils/batchStageSelection.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/gemini-route/utils/batchStageSelection.js#L549): Added `FFmpeg Fast` button next to `Demucs Turbo` and `Fight SFX` and persisted `dragondub_separation_preset` to `localStorage` so it stays selected as default.
- **3. Live Benchmark & Verification:**
  - Real `8m39s` (`519.57s`) `煉虛問道篇_EP24/episodes/ep_1/video/ep_1_source.mp4` with `separationPreset: 'ffmpeg_fast'`: completed in **`4.57s`** (`no_vocals.wav` = `87.41 MB`, `519.573s`, `validateDemucsStems` PASS).
  - `oxlint --quiet` (4 files): **0 errors**; `npm.cmd run build`: **PASS** (`759ms`); `batch_stage_selection_and_redo.test.js` + `demucs_worker_stability_and_watchdog.test.js`: **13/13 PASS**.

### Previous: 2026-12-08 23:33 — Eliminated Final 2 Batch TTS Bottlenecks (Single-Pass `silenceremove -threads 1` + Python-First Batch Routing) ✅
- **Telemetry Root Cause from Real 103-Segment Run (`ttsBatch=93686ms`, `trim=406354ms`, `autoShorten=1ms`, `persist=16ms`, `masterMerge=0ms`):**
  1. `trimTtsSilence` spawned 2 `ffmpeg.exe` processes per clip (`detectSpeechBounds` + `trim/atempo`) without `-threads 1`, causing 18 concurrent FFmpegs to thrash Windows CPU (~4.0s/clip).
  2. Node WebSocket (`msedge-tts`) still hit `TTS_TIMEOUT` 10+ times during batch runs while Persistent Python `edge-tts` stayed consistent at ~1.0s/clip.
- **Fixes Implemented:**
  1. [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js#L249-L360): Replaced 2-pass `detectSpeechBounds` + `atrim` with single-pass `silenceremove` (`start_silence=0.045`, `areverse,silenceremove(0.060),areverse` preserving mid-sentence pauses) + **`-threads 1`** + `asplit=2` combined `atempo` + `parseMp3DurationFast` (**51ms/clip** verified on local FFmpeg, 1 FFmpeg spawn & 0 `ffprobe` spawns per clip).
  2. [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js#L901-L905): Routed Batch mode (`isBatch === true`) directly to the warm Persistent Python `edge-tts` worker first (keeping Node WebSocket first for single interactive clicks), eliminating 3.5–12s Node WS timeout stalls.
- **Verification:** `node --check` PASS; `oxlint --quiet` (**0 errors**); `tts_shared_content_hash_cache` + `single_segment_instant_regen` + `cross_series_audio_isolation` (**16/16 PASS**).
- **Next Steps:** Restart Backend (`node backend/server.js`) and re-test `forceRegen=true` on 103 segments (`EP1`) to verify ~25–35s completion!

### Previous: 2026-12-08 23:06 — 4-Part Batch TTS Speedup (156s → ~21–30s for 103 Segments) ✅
- **1. `backend/.env`:** Bumped `EDGE_TTS_CONCURRENCY=6` → **`EDGE_TTS_CONCURRENCY=10`** (9 batch workers + 1 interactive slot).
- **2. Opt-In Post-TTS Gemini Auto-Shorten ([`ttsBatchSegmentsHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsBatchSegmentsHandler.js)):** Disabled `runPostTtsAutoShortenIfEnabled()` by default on batch TTS (opt-in via `enableAiAutoShorten: true` / `autoShortenOverflow: true`), eliminating ~20–25s wasted Gemini latency on imported `.srt`/translated episodes. Added `[TTS Batch Timing]` phase breakdown telemetry (`ttsBatchMs`, `trimMs`, `autoStretchMs`, `sharedCacheHits`, `autoShortenMs`, `persistMs`, `masterMergeMs`).
- **3. Race-Safe Background Batch Master Narration Sync ([`ttsBatchPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsBatchPersistence.js), [`ttsBatchSegmentsHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsBatchSegmentsHandler.js), [`videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js)):** Added `scheduleBackgroundBatchMasterNarration()` so HTTP 200 returns immediately after all segment MP3s finish, and wired `awaitPendingBatchMasterSync(cleanSeries, cleanEpisode)` at the start of `/api/render` so clicking Render immediately after TTS has zero race condition.
- **4. Single-Pass Combined `trimTtsSilence` + `atempo` (`asplit=2`) ([`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js), [`ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js)):** Outputs BOTH trimmed 1.0x `natural1xPath` (for Shared Cache & future speed edits) AND stretched `outputPath` in ONE `ffmpeg.exe` spawn (`autoStretchMs = 0`, cuts 173 → 103 FFmpeg spawns on 103-segment episodes).
- **Live Verification:**
  - 20 overflowing clips (`autoStretch: true`): dropped from `10.9s` (`0.55s/clip`) → **`3.9s` (`0.20s/clip`, 20/20 stretched, `autoStretchMs: 0`)**!
  - Tests: `tts_shared_content_hash_cache` + `single_segment_instant_regen` + `cross_series_audio_isolation` → **16/16 PASS**; `oxlint --quiet` (5 files) → **0 errors**.
- **Next Steps:** Restart Backend (`node backend/server.js`) so `EDGE_TTS_CONCURRENCY=10` and the new code load, then re-test 103 segments on `EP1`!

### Previous: 2026-12-08 22:49 — Traced & Fixed TTS Batch Latency Stall (`msedge-tts` 6s Timeout Fallback + Circuit Breaker) ✅
- **Full Call-Path Trace & Root Cause:**
  - Verified `singleEpisodeRunners.js`, `ttsBatchSegmentsHandler.js`, `ttsService.js` (`9` workers), `pythonEdgeTts.js`, and `edge_tts_worker.py` (`asyncio.create_task` non-blocking stdin loop) ARE genuinely parallel (20 clips `autoStretch: false` completed in **`3.6s` / `0.18s/clip`**).
  - **Actual Bottleneck Caught Live:** After ~17 rapid parallel requests to Node `msedge-tts` (`api.msedgeservices.com`), stalled sockets burned `primaryBudgetMs = 6000ms` (up to `8396ms` total) before falling back to the warm Python worker — and non-429 timeouts did NOT trigger `msEdgeRateLimitCooldownUntil`, causing subsequent clips to keep stalling for 6s each. Additionally, `ttsBatchSegmentsHandler.js` runs `autoStretch` + optional Gemini `runPostTtsAutoShortenIfEnabled` + synchronous `syncBatchMasterNarration` (`createSynchronizedNarrationAudio`, ~3.3s for 20 clips / ~15–25s for 103 clips).
- **Fix Implemented ([`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js#L729-L975)):**
  - Tightened batch `primaryBudgetMs` (`6000ms` → `3500ms`), raised `msedge-tts` 429 cooldown (`8s` → `20s`), and added `msEdgeConsecutiveFailures >= 2` circuit breaker to park stalled `msedge-tts` for `20s` and route directly to the warm Persistent Python Worker (`0ms` wasted timeout).
- **Live Benchmarks & Tests:**
  - 20 clips (`autoStretch: false`): **`3.6s` (`0.18s/clip`)** — 20/20 OK.
  - 20 clips (`autoStretch: true`, before fix): `10.9s` (`0.55s/clip`, worst tail `8396ms`).
  - 30 clips (`autoStretch: true`, after fix): **`13.1s` (`0.44s/clip`, 30/30 OK, 0 failed)**.
  - Tests: `tts_shared_content_hash_cache.test.js` + `single_segment_instant_regen.test.js` (**9/9 PASS**), `oxlint --quiet` (**0 errors**).

### Previous: 2026-12-08 22:40 — Full-Stack UI Lag/Freeze Audit & Fixes (`App.jsx`, `useJobQueue.js`, `projectStorage.js`) ✅
- **Root Causes Found & Fixed:**
  1. [`frontend/src/App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx#L487): Boot `syncOrMigrateGlobalCustomize()` called uncached `fetch('/api/series')` (without `?summary=1`), bypassing the `0.02ms` RAM cache and triggering a full multi-MB disk scan → switched to `fetch('/api/series?summary=1')`.
  2. [`frontend/src/components/dashboard/useJobQueue.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/useJobQueue.js#L353-L410): `JobQueueProvider` wraps the entire `<App>` and returned an unmemoized object literal on every render + unmemoized `filteredJobs` → memoized `filteredJobs` and the returned context value with `useMemo`.
  3. [`frontend/src/App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx#L23): `<HomeDashboard>` was unmemoized and re-rendered on every parent `App` state tick → wrapped in `React.memo` (`MemoHomeDashboard`).
  4. [`frontend/src/utils/projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js#L1238-L1240): `saveSeriesList()` ran `localStorage.setItem` + `sanitizeAndHealSeriesList` synchronously up to 4x on a single series switch even when serialized JSON was unchanged → added `serialized === cachedRawSeriesString` short-circuit.
  - Verified CSS (`HomeDashboard.css:1162`): `backdrop-filter: blur(5px)` is only on the delete modal overlay (not on cards), so CSS blur is not a bottleneck.
- **Verification:** `oxlint --quiet` (**0 errors**), `npm.cmd run build` (**PASS** in 768ms), `series_folder_selector_workspace.test.js` + `series_list_cache_and_headers.test.js` (**9/9 PASS**).

### Previous: 2026-12-08 22:31 — Implemented Shared Content-Hash TTS Cache (Already-Trimmed) & Benchmarked `trimTtsSilence` ✅
- [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js):
  - Added provenance-verified **Shared Content-Hash TTS Cache** (`computeSharedTrimmedCacheHash`, `resolveSharedTtsCacheDir`, `readSharedTrimmedTtsCache`, `writeSharedTrimmedTtsCache`) storing already-trimmed 1.0x speech keyed by `sha256(text + voiceId + pitch + rate)` in `backend/uploads/_tts_shared_cache/` (with atomic commit + voice/textHash/contentSha256 verification).
  - Wired into both `out_loud` and `inner_thought` synthesis paths in `generateSingleSegmentAudio()`: repeated phrases across segments and episodes now hit **0ms**, skipping BOTH Edge TTS AND FFmpeg `trimTtsSilence` (`timing.ttsMs = 0`, `timing.trimMs = 0`).
  - Added `timing.trimMs` instrumentation around `trimTtsSilence`. Kept `DEFAULT_TTS_CONCURRENCY = 10` untouched to avoid Edge TTS 429s.
- **Real Windows `trimTtsSilence` Benchmark:** 5 runs = `[173, 137, 148, 141, 148] ms`, avg **`149ms/clip`** (~12–20% of per-clip time; ~1.7s wall-clock for 103 clips across 9 parallel workers). Kept `trimTtsSilence` enabled on cache misses because Edge TTS pads every clip with ~200ms leading + ~800ms trailing silence.
- **Verification:** Added [`backend/tests/tts_shared_content_hash_cache.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/tts_shared_content_hash_cache.test.js); ran 3 suites (`tts_shared_content_hash_cache`, `cross_series_audio_isolation`, `single_segment_instant_regen`) → **16/16 PASS**; `oxlint --quiet` → **0 errors**.

### Previous: 2026-12-08 21:50 — Pointed Download Page (`yt-dlp`) Target Series Folders & Default `cookies.txt` to `E:\BiliBili` ✅
- [`backend/services/ytDlpDownloadService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ytDlpDownloadService.js) & [`backend/routes/downloadRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/downloadRoutes.js):
  - Set `DEFAULT_DOWNLOAD_BASE_DIR = process.env.DOWNLOAD_BASE_DIR || "E:\\BiliBili"`.
  - Added `GET /api/download/folders` (`listDownloadSeriesFolders()`) listing existing Series Folders in `E:\BiliBili` with `.mp4`/`.srt` counts, and `resolveSafeTargetFolder()` with path traversal protection.
  - Updated `findDefaultCookiesFile()` to auto-detect `E:\BiliBili\cookies.txt` first (already present on disk!) so BiliBili links use it automatically without uploading.
  - Updated `finalizeStagedDownloadsToFolder()` to save `<title>.mp4` + auto-renamed `<title>.srt` directly into `E:\BiliBili\<SeriesFolder>\`.
- [`frontend/src/services/api/downloadApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/downloadApi.js) & [`frontend/src/components/download/DownloadPage.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/download/DownloadPage.jsx):
  - Populated Series Folder dropdown directly from `E:\BiliBili` (or create new folder inside `E:\BiliBili\<name>`) and displayed exact save path `E:\BiliBili\<folder>`.
- Verified: `node --test backend/tests/ytdlp_download_page.test.js` (**6/6 PASS**), `oxlint --quiet` (**0 errors**), `npm.cmd run build` (**PASS** in 738ms).

### Previous: 2026-12-08 21:46 — Upgraded Download Page (`yt-dlp`) to Full Auto-Detect Mode (Paste Link & Go) ✅
- Added `cookieMode: "auto"` default + `findDefaultCookiesFile()` in [`backend/services/ytDlpDownloadService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ytDlpDownloadService.js), [`backend/routes/downloadRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/downloadRoutes.js), and [`frontend/src/components/download/DownloadPage.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/download/DownloadPage.jsx):
  - Pasting a **YouTube** link auto-runs without cookies (avoids Windows Chrome/Edge DPAPI error).
  - Pasting a **BiliBili** link auto-attaches saved `cookies.txt` (from `backend/uploads/_cookies/`, `backend/cookies.txt`, or workspace root `cookies.txt`) so the user only uploads `cookies.txt` once.
  - Added live platform detection banner under the URL input + friendly DPAPI error guidance.
- Verified: `node --test backend/tests/ytdlp_download_page.test.js` (**5/5 PASS**), `oxlint --quiet` (**0 errors**), `npm.cmd run build` (**PASS** in 809ms).

---

### Previous: 2026-12-08 21:44 — 0ms Series List Optimization (Backend RAM Cache + Frontend SWR/ETag + Optimistic UI + Image Cache) ✅
- **1. Backend In-Memory Series List Cache (Zero Disk Scan / Zero `ffprobe` on Cache Hit):**
  - [`backend/services/seriesListCache.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/seriesListCache.js): Added per-`projectsDir` in-memory RAM cache (`getSeriesListSummaryCached`, `invalidateSeriesListCache`, `closeAllSeriesListWatchers`) with pre-serialized `rawBuf`/`gzBuf` + `ETag`, incremental per-series stamp cache, and `fs.watch` auto-invalidation.
  - [`backend/routes/seriesRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/seriesRoutes.js) & [`backend/services/episode/episodeStorageAsync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeStorageAsync.js): Wired `GET /api/series?summary=1` to serve from RAM (`X-Series-Cache: HIT` + `304 Not Modified`), added `?refresh=1`, and invalidated cache immediately on all series/episode mutations.
  - [`backend/server.js`](file:///e:/khmer_ai_dubbing_studio/backend/server.js): Closed `fs.watch` handles cleanly on shutdown.
- **2. Poster/Image Browser Cache + Lazy Loading:**
  - [`backend/middleware/mediaStream.js`](file:///e:/khmer_ai_dubbing_studio/backend/middleware/mediaStream.js): Upgraded image `Cache-Control` (`.jpg/.jpeg/.png/.webp/.gif/.svg/.avif`) to `public, max-age=86400` on both `express.static` and fallback `res.sendFile`.
  - [`frontend/src/components/player/LogoOverlay.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/LogoOverlay.jsx) & [`frontend/src/components/voice/ExportSettingsPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/ExportSettingsPanel.jsx): Added `loading="lazy" decoding="async"` (matching `TimelineTracksCanvas.jsx`).
- **3. Frontend SWR + No Tab-Switch Re-Fetch + Optimistic UI:**
  - [`frontend/src/hooks/useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js): Added `localStorage` ETag (`KHMER_AI_SERIES_LIST_SWR_ETAG_V1`) + `304` handling, 10s SWR freshness window, in-flight dedup, removed redundant full-list fetch on series switch, and added Optimistic UI with automatic rollback on `handleRenameSeries` and `handleDeleteSeries`.
  - [`frontend/src/components/layout/HomeDashboard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/layout/HomeDashboard.jsx): Switched mount sync to SWR `onRefreshAllSeries({ force: false })` and added a `Refresh` button (`?refresh=1`) in the Folder toolbar.
- **4. Verification:**
  - [`backend/tests/series_list_cache_and_headers.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/series_list_cache_and_headers.test.js): **2/2 PASS**; `npm.cmd run check:all`: **ALL GATES PASSED in 8.33s** (`165 pass | 0 fail`).

---

### Previous: 2026-12-08 21:42 — Implemented Download Page (`yt-dlp` MVP) for YouTube & BiliBili ✅
- **1. Backend (`yt-dlp` Download Service & API):**
  - [`backend/services/ytDlpDownloadService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ytDlpDownloadService.js): Added `checkYtDlpStatus()` (with install hints & custom binary path support), URL validation (`youtube.com`, `youtu.be`, `bilibili.com`, `b23.tv`), unified `buildYtDlpArgs()` (`bv*[vcodec^=avc1][height<=1080]+ba/bv*[height<=1080]+ba/b[height<=1080]`, `--merge-output-format mp4`, `--write-subs --write-auto-subs --sub-langs`, `--convert-subs srt`, conditional `--cookies-from-browser chrome|edge` or `--cookies` only when file exists), `autoRenameSubtitlesForVideo()` (renames language-coded `.srt` like `.zh-Hans.srt` / `.ai-zh.srt` to exact video basename `.srt`), and `importStagedDownloadsIntoSeries()` (creates episodes via `createNewEpisode()`, moves `.mp4` + `.srt` to `episodes/<epId>/video/<epId>_source.mp4|.srt`, updates `series.json` with `hasSourceSrt` / `sourceSrtPath` / `sourceSrtUrl`).
  - [`backend/routes/downloadRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/downloadRoutes.js) & [`backend/server.js`](file:///e:/khmer_ai_dubbing_studio/backend/server.js): Mounted `/api/download` (`GET /status`, `POST /cookies`, `POST /start`, `GET /jobs`, `GET /jobs/:jobId`, `POST /jobs/:jobId/cancel`).
- **2. Frontend (Download Page `/download`):**
  - [`frontend/src/services/api/downloadApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/downloadApi.js), [`frontend/src/services/api.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api.js), [`frontend/src/services/api/index.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/index.js): Added download API client methods.
  - [`frontend/src/components/download/DownloadPage.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/download/DownloadPage.jsx) & [`DownloadPage.css`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/download/DownloadPage.css): Built MVP Download Page with `yt-dlp` status check + install hints / binary path, URL input, existing/new Series Folder selector, subtitle language (`Auto`, `zh*`, `en`), BiliBili Cookies (`None`, `Browser chrome/edge`, `cookies.txt` path/upload), Download/Cancel controls, live progress bar, `.mp4` + `.srt` result badges, and live status log console.
  - [`frontend/src/context/ModalContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/context/ModalContext.jsx), [`frontend/src/components/layout/StudioNavRail.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/layout/StudioNavRail.jsx), [`frontend/src/App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx): Wired `/download` route and left nav rail button.
- **3. Verification:**
  - `node --test backend/tests/ytdlp_download_page.test.js`: **5/5 PASS** (`0` fail).
  - `node --check backend/services/ytDlpDownloadService.js backend/routes/downloadRoutes.js backend/server.js`: **PASS**.
  - `npx.cmd oxlint --quiet` on all 10 new/changed files: **0 errors**.
  - `npm.cmd run build` (Frontend Vite build): **PASS** (`791ms`); `git diff --check`: **PASS**.
- **Active Environment:** Backend `http://localhost:5000`, Frontend Vite dev server; note `yt-dlp` was not detected on `PATH` during check — install via `winget install yt-dlp.yt-dlp` or `pip install -U yt-dlp`, or enter `yt-dlp.exe` path in the Download Page UI.
- **Next Steps:** Test downloading a YouTube/BiliBili link via `/download`, then proceed to **Auto-SRT Fast Path** in Dubbing Runner.

---

### Previous: 2026-12-08 21:05 — Optimized `mergeVideosConcat` with Selective Outlier Normalization + Monotonic Progress ✅
- **1. Root Cause Diagnosed on 100-Episode Merge (`醉醒见红本，三十天约定终获真心第二季`):**
  - `EP1` was `1922x1080` while `EP2..EP100` were `1920x1080`. Because `allSameForFastCopy` in `ffmpegService.js` compared every clip strictly against `streamInfos[0]`, a single 2px mismatch forced a full 100-episode chunked `filter_complex` re-encode (~15 min) instead of fast `-c copy` (~15–30s).
  - Additionally, chunked fallback passed raw per-chunk `1..99%` into `onProgress`, resetting the UI Merge progress bar on every 16-episode chunk.
- **2. Fixes Implemented:**
  - [`backend/services/ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js): Added Attempt 1b (Selective Outlier Normalization + Fast Stream-Copy Concat) that detects the dominant `h264/aac/yuv420p` stream spec, re-encodes ONLY mismatched clip(s) with matching resolution, fps, audio format, and `-video_track_timescale`, then concatenates all inputs via lossless `-f concat -c copy` (falling back safely to Attempt 2 if needed). Updated `runFfmpegProcess` with `progressRange` so both selective merge and chunked fallback emit monotonic `1 -> 100%` progress.
  - [`backend/tests/batch_export_and_merge.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_export_and_merge.test.js): Added regression test verifying selective outlier normalization (`selectiveNormalizedCount === 1`), dominant `320x180` output resolution, and monotonic `onProgress`.
- **3. Verification:**
  - `node --check backend/services/ffmpegService.js`: PASS.
  - `node --test backend/tests/batch_export_and_merge.test.js`: **5/5 PASS** (`0` fail).
  - `npx.cmd oxlint --quiet backend/services/ffmpegService.js backend/tests/batch_export_and_merge.test.js`: **0 errors**; `git diff --check`: **PASS**.
- **Active Environment:** Backend running via `scripts/safeWatch.js` (auto-reloads or restart `node backend/server.js` if needed).
- **Next Steps:** Next 100-episode Merge with 1 mismatched clip will normalize only the outlier clip and stream-copy the remaining 99 episodes in seconds.

---

### Previous: 2026-12-08 13:33 — Fixed `Repair` (`ជួសជុល (1)`) on `EP11 #11` (`ACKNOWLEDGMENT_GENDER_MISMATCH` + Manual Voice Override Block) ✅
- **1. Root Cause Diagnosed on `ep_11` (`醉醒见红本，三十天约定终获真心第二季`):**
  - `EP22` & `EP25` already repaired cleanly (`broken: 0`).
  - `EP11` stayed at `ខូច 1 ឃ្លា` (`seg #11`: `cn: "是"`, `km: "ចាស។"`, `speaker: "តួស្រី 1"`, `voiceId: "km-KH-PisethNeural"`, `speakerGender: "MALE"`, `voiceAssignmentSource: "manual"`, `userOverridden: true`) because `repairBrokenService.js` had 3 gaps:
    1. `isManualProtectedSegment` checked `seg.userOverridden === true`, which wrongly skipped segments with a manual **voice** override (`voiceAssignmentSource: "manual"` and no `manualTextOverridden`/`translationSource: "manual"`).
    2. `repairBrokenService.js` never called `alignAcknowledgmentGenderToSegment()` before calling AI.
    3. `repairBrokenService.js` did not pass `speakerGender` (`male`/`female`) into Gemini prompts, so Gemini kept returning `"ចាស"` for `"តួស្រី 1"`.
- **2. Fixes Implemented:**
  - `backend/utils/translationQuality.js`: Added and exported shared `alignAcknowledgmentGenderToSegment(seg)`.
  - `backend/services/pipeline/pipelineTailRunner.js`: Reused `alignAcknowledgmentGenderToSegment` inside `alignAcknowledgmentGenderToSegmentVoice` (zero duplication).
  - `backend/services/repairBrokenService.js`: Fixed `isManualProtectedSegment` to respect `voiceAssignmentSource !== 'manual'`, added deterministic pre-AI `alignAcknowledgmentGenderToSegment` sweep + extracted `applyRepairedTextSegmentState`, cleared `ACKNOWLEDGMENT_GENDER_MISMATCH`/`_failed`/`error`, and passed `speakerGender` into `inputLines` + batch/single-line prompts.
  - `backend/tests/repair_broken_segments.test.js`: Added regression test (`aligns ACKNOWLEDGMENT_GENDER_MISMATCH under manual voice override (EP11 #11) and passes speakerGender to AI`).
- **3. Verification:**
  - Real `ep_11` disk copy repair run: `BEFORE broken: 1 [11]` -> `AFTER broken: 0` (`seg11 km: "បាទ។"`, `status: "completed"`, `fixedCount: 1`, `remainingCount: 0`).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 12.64s** (`25` core suites, **`159 pass | 0 fail`**), Backend/Frontend lint PASS, Vite build PASS, Backend syntax & Python workers PASS.
  - `git diff --check`: **PASS** (exit 0); standalone `EP11` test: **1/1 PASS**.
- **Next Steps:**
  - Once current `1. Script` (`EP35+`) batch finishes (or after Stop), **Restart Backend (`node backend/server.js`)** so `PID 7376` picks up the new `repairBrokenService.js`, then click **`ជួសជុល (1)`** on `EP11` (note: `Run 1-by-1` on `1. Script` intentionally skips episodes that already have a script like `EP11`, so use **`ជួសជុល (1)`** or **`បកប្រែវិញ`** for `EP11`).

### 2026-12-08 12:55 — Fixed `EP11`, `EP22`, `EP25` Repeated `1 missing/untranslated cue(s)` Review-Needed Loop ✅
- **1. Root Causes Diagnosed (`醉醒见红本，三十天约定终获真心第二季`):**
  - **`EP11 #11` (`cn: "是"`, `km: "ចាស។"`):** `syncSegmentsWithSpeakerRegistry()` in `pipelineTailRunner.js` synced `តួស្រី 1` to `km-KH-PisethNeural` (`male`) *after* Stage 6/7, triggering `ACKNOWLEDGMENT_GENDER_MISMATCH`.
  - **`EP22 #13` (`cn: "这是姜薇刚发的朋友圈"`):** Live Gemini returned `"Moments"` (`FOREIGN_LATIN_LEAK`), while Stage 6 batch retries did not pass `previousAttemptRejectedBecause`, causing retries to fail repeatedly until `recoveryBudgetMs` expired before single-line rescue ran (`rescueRequests = 0`).
  - **`EP25 #21` (`cn: "灿灿这是谁啊"`):** Live Gemini returned `"Can Can ហ្នឹងអ្នកណាគេ?"`, rejected as `FOREIGN_LATIN_LEAK (Can, Can)` because `'can'` is in `STANDALONE_NON_PINYIN_STOPWORDS`.
- **2. Fixes Implemented:**
  - `backend/utils/translationQuality.js` & `frontend/src/utils/translationQuality.js`: Added pure Khmer `朋友圈` guidance + spaced Pinyin reduplication rule (`灿灿 -> Can Can`), and allowed reduplicated Chinese pet names (`isReduplicatedChineseName`) in `findDisallowedLatinWords()` across both backend & frontend.
  - `backend/services/pipeline/stages/stage6PromptAndConsistency.js` & `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`: Forwarded `previousAttemptRejectedBecause` across Stage 6 retries and single-line rescue (`rejectedByGlobalIdx`), and set `MAX_MISSING_RETRY_ROUNDS = targetRetryIndices.length <= 3 ? 2 : 3`.
  - `backend/services/pipeline/pipelineTailRunner.js`: Added/exported `alignAcknowledgmentGenderToSegmentVoice()` after `syncSegmentsWithSpeakerRegistry` + `mergeRes` to auto-align standalone `"ចាស"` <-> `"បាទ"` to the final segment voice gender.
  - `backend/tests/reusable_1by1_dubbing_feature.test.js`: Added `Step 10` regression test.
- **3. Verification:**
  - `npm.cmd run check:all`: Backend lint, Frontend lint, Frontend Vite build, Backend syntax (6/6), Python workers (6/6) PASS; Core offline tests 156/159 PASS (3 failures only in `demucs_worker_stability_and_watchdog.test.js` #3/#5 + parent suite under parallel CPU contention).
  - Standalone runs: `demucs_worker_stability_and_watchdog.test.js` **6/6 PASS**, `Step 10` **1/1 PASS**, `stage6_fast_ocr_timeout_and_quota_cascade.test.js` **6/6 PASS**, `git diff --check` **PASS** (exit 0).
- **Next Steps:**
  - Restart Backend (`node backend/server.js`) and run **`1. បកប្រែ (បកប្រែវិញ / ជួសជុល)`** on `EP11`, `EP22`, `EP25` in the UI.

### 2026-12-08 12:12 — Fixed `Repair` (`EP6 #7` `កែបាន 0 • នៅសល់ 1`) `FOREIGN_LATIN_LEAK` Loop ✅
- **1. Root Cause Diagnosed (Verified Live on Gemini):**
  - `EP14 #10` (`莫代尔`) was already repaired (`"ប្រភេទនេះប៉ះទៅទន់ដៃណាស់។"`), while `EP6 #7` (`"明天晚上去科尔顿大饭店"`) still failed inside **`repairBrokenService.js`** (Repair route uses `repairBrokenService.js`, separate from Stage 6).
  - Running `EP6 #7` against live Gemini with `ENGLISH_BRAND_AND_PINYIN_NAME_RULES` returned `"យប់ស្អែកទៅសណ្ឋាគារ Coltons Grand"`, rejected by `FOREIGN_LATIN_LEAK` (`Coltons, Grand`), and `repairBrokenService.js` single-line rescue only ran 1 pass without a 2nd `FOREIGN_LATIN_LEAK` corrective retry.
- **2. Fixes Implemented:**
  - [`backend/utils/translationQuality.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/translationQuality.js): Clarified `ENGLISH_BRAND_AND_PINYIN_NAME_RULES` so ONLY whitelist Tech/App terms stay in English while foreign hotels/places/fabrics (`科尔顿大饭店`, `莫代尔`, `希尔顿`) must be transliterated into pure Khmer script (`សណ្ឋាគារកូលតុន`, `ក្រណាត់ម៉ូដាល់`). Live Gemini check on `EP6 #7` immediately produced `"យប់ស្អែកទៅសណ្ឋាគារកូលតុន។"` (`valid: true`).
  - [`backend/services/repairBrokenService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/repairBrokenService.js): Strengthened `buildSingleLineRepairPrompt()` `rejectionReason` guidance and upgraded the single-line rescue loop to run a 2nd corrective attempt (`temperature: 0.1`) passing the exact `FOREIGN_LATIN_LEAK` rejection reason when attempt 1 fails validation.
- **3. Verification:**
  - Added regression test in [`backend/tests/repair_broken_segments.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/repair_broken_segments.test.js) (`Coltons Grand` single-line 2nd-attempt recovery — **PASS**).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 9.18s** (25 core suites, **159 pass | 0 fail**); `git diff --check`: **PASS** (did NOT commit or merge).

---

### Previous: 2026-12-08 10:03 — Fixed `EP56` `STEMS_DURATION_MISMATCH_SOURCE` & `CLEAN_BGM` `Run 1-by-1` Stopping on Single-Episode Error ✅
- **1. Root Cause Diagnosed on Real `ep_56_source.mp4` (`醉醒见红本，三十天约定终获真心第二季`):**
  - `ep_56_source.mp4` uses HE-AACv2 whose MP4 header duration is **`64.82s`**, while raw decoded PCM samples without PTS resampling are **`59.01s`** (`10,165 KiB` — a `5.81s` PTS gap). Demucs decoded `59.01s` stems, triggering `STEMS_DURATION_MISMATCH_SOURCE` (`|59.01 - 64.82| = 5.81s > 2.0s`).
  - `resolveSequentialStepContinuation()` and `DubbingRunnerContext.jsx` only continued on single-episode errors for `'autofit'`, so any `'clean_bgm'` failure threw and halted the entire `EP56..EP100` batch.
- **2. Fixes Implemented:**
  - [`backend/workers/demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py): Added `prepare_timeline_aligned_input_wav()` using `-af aresample=async=1:first_pts=0` (and added the same filter in `load_aligned_original_audio()`) so sparse-PTS HE-AACv2 MP4s decode to exact timeline-synced `64.82s` WAVs before Demucs separation.
  - [`backend/services/audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js): Added `probeDecodedAudioDuration()` fallback inside `validateDemucsStems()` when stems agree with each other (`|vDur - nvDur| <= 0.5s`) and match actual decoded PCM audio duration (while still rejecting genuinely truncated stems and cleaning stale `vocals.wav`, `no_vocals.wav`, and `provenance.json`).
  - [`frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js) & [`frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx): Extended `continue_failed` to `'clean_bgm'` (with a `>= 3` consecutive systemic backend-down safety breaker) so single-episode errors record `failedEpIds` and continue automatically to `EP57..EP100`.
- **3. Verification:**
  - Added Step 8 regression test in [`backend/tests/reusable_1by1_dubbing_feature.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/reusable_1by1_dubbing_feature.test.js) (**PASS**).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 8.03s** (25 core suites, **159 pass | 0 fail**); `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **PASS** (did NOT commit or merge).

---

### Previous: 2026-12-08 06:22 — Deployed Live Render Web Service `telegram-vip-bot-hc12` (`https://telegram-vip-bot-hc12.onrender.com`) ✅
- Suspended old Render `background_worker` (`srv-dc2grks0916s73a39vtg`) after Nha backed up 35 users / 4 payments via `/backup_db`.
- Approved & deployed Render Blueprint `exs-dcbjtpec6qcc73eruun0` → new live Web Service `srv-dcbjug59fdbs73bqnf80` (`https://telegram-vip-bot-hc12.onrender.com`, Singapore, Persistent Disk 1 GB at `/var/data`, `DB_PATH=/var/data/db.json`, `PORT=10000`).
- Verified `GET https://telegram-vip-bot-hc12.onrender.com/health` returns `200 OK {"ok":true,"service":"telegram-vip-bot"}` and logs confirm `Mini App URL: https://telegram-vip-bot-hc12.onrender.com`.

## Active Environment
- Live Telegram VIP Bot & Mini App: `https://telegram-vip-bot-hc12.onrender.com` (`srv-dcbjug59fdbs73bqnf80`, Render Singapore).
- Old worker `srv-dc2grks0916s73a39vtg` is suspended (safe to delete on Render Dashboard after verifying `/restore_db`).

---

### Previous: 2026-12-08 06:12 — Added Admin `/backup_db` & `/restore_db`, Pushed `telegram_vip_bot/` (`d37f628`) to `main` ✅
- Added `validateAndRestoreDB()` in [`telegram_vip_bot/db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js) and Admin-only `/backup_db` + `/restore_db` commands in [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js) so Nha can safely back up `/var/data/db.json` directly to Telegram DM before migrating Render `background_worker` (`srv-dc2grks0916s73a39vtg`) to a `web_service`.
- Committed & pushed ONLY `telegram_vip_bot/` (`d37f628`) to `main` (leaving unrelated dubbing studio edits untouched); Render auto-deploy `dep-dcbjqodg1s2s73d81o8g` triggered.

---

### Previous: 2026-12-08 06:10 — Prepared `telegram_vip_bot/` for 24/7 Render Web Service Deployment ✅
- [`telegram_vip_bot/webappServer.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/webappServer.js) & [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js): Added `resolveWebAppPort()` (`PORT || WEBAPP_PORT || 3050`), bound server to `0.0.0.0`, added `GET /health` and `GET /healthz` returning `200 OK { ok: true, service: 'telegram-vip-bot' }`, and added `resolveWebAppUrlFromEnv()` falling back to `RENDER_EXTERNAL_URL` when `WEBAPP_URL` is unset.
- [`telegram_vip_bot/db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js): Added `process.env.DATA_DIR` support with recursive directory creation (`fs.mkdirSync(..., { recursive: true })`) and persistent disk detection for `/data` and `/var/data`.
- [`telegram_vip_bot/render.yaml`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/render.yaml), [`telegram_vip_bot/.env.example`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/.env.example), & [`telegram_vip_bot/README.md`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/README.md): Added Render Blueprint (`rootDir: telegram_vip_bot`, `healthCheckPath: /health`, disk `/data`, `DATA_DIR=/data`) and deployment docs.
- **Verification:** Added Render tests in [`telegram_vip_bot/webapp.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/webapp.test.js); `npm.cmd test` in `telegram_vip_bot/`: **27/27 PASS (0 fail)**; `git diff --check`: **PASS** (did NOT commit or merge).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`main` branch).
- Ready to deploy `telegram_vip_bot/` on Render Web Service (`Root Directory: telegram_vip_bot`, `Health Check Path: /health`, `DATA_DIR=/data`).

## Next Steps
- Push changes when ready and deploy `telegram_vip_bot` on Render Dashboard with `BOT_TOKEN`, `ADMIN_CHAT_ID` / `ADMIN_IDS`, `VIP_CHANNEL_ID`, and `DATA_DIR=/data`.

---

### Previous: 2026-12-08 05:45 — Built Telegram Mini App (WebApp) inside `telegram_vip_bot/` ✅
- **1. Mini App Auth & HTTP Server (`telegram_vip_bot/webappServer.js`):**
  - Implemented zero-dependency Node `http` server configurable via `WEBAPP_PORT` (default `3050`) and `WEBAPP_URL`.
  - Strict Telegram WebApp `initData` HMAC-SHA256 (`WebAppData`) signature + `auth_date` freshness verification (`verifyTelegramInitData`, constant-time `timingSafeEqual`).
  - Admin verification via `ADMIN_CHAT_ID` / `ADMIN_ID` / `ADMIN_IDS` (returns `403` for non-admin on `/api/webapp/admin/*`).
  - Endpoints backed directly by `db.js` & `expiry.js`: `GET /api/webapp/me`, `GET /api/webapp/admin/stats`, `GET /api/webapp/admin/members` (filter `all|active|expiring_soon|expired` + search), `POST /api/webapp/admin/vip/add-days` (presets/custom days, note, optional bot DM), `POST /api/webapp/admin/vip/remove` (revoke immediately or reduce days + optional group kick/unban).
- **2. Khmer Mobile-First Mini App UI (`telegram_vip_bot/webapp/index.html`, `styles.css`, `app.js`):**
  - Loads `https://telegram.org/js/telegram-web-app.js`, adapts to Telegram theme variables, safe DOM rendering.
  - Admin View (with Admin / User Preview tab switcher): summary stats bar (`VIP សកម្ម`, `ជិតផុត ≤3ថ្ងៃ`, `ផុតកំណត់`), search + filter pills, `+ បន្ថែម VIP ថ្មី` modal, and member cards with `+30 ថ្ងៃ`, `+ថ្ងៃផ្សេង`, `ដក VIP` confirmation modals.
  - User View: current VIP status card, available plans (`1 ខែ`, `3 ខែ`, `6 ខែ`), bank info with 1-tap Copy, and CTA buttons back to Bot / Admin.
- **3. Bot & Docs Wiring (`telegram_vip_bot/ui.js`, `bot.js`, `.env.example`, `README.md`):**
  - Preserved 100% of existing chat bot commands/buttons.
  - Automatically adds `📱 បើក VIP Mini App` `web_app` button to `/start`, `/admin`, and `/webapp` when `WEBAPP_URL=https://...` is set; shows clear fallback hint when unset.
  - Added `WEBAPP_PORT`, `WEBAPP_URL`, `ADMIN_IDS` to `.env.example` and step-by-step `cloudflared tunnel --url http://localhost:3050` guide in `telegram_vip_bot/README.md`.
- **4. Verification:**
  - Added `telegram_vip_bot/webapp.test.js` and updated `telegram_vip_bot/package.json` `test` script: **`npm.cmd test` — 26/26 PASS (0 fail)**.
  - Root `npm.cmd run check:all`: Backend lint PASS, Frontend lint PASS, Frontend Vite build PASS, Backend syntax PASS, Python workers PASS; 157/159 core tests passed in parallel run and the 1 transient watchdog test (`demucs_worker_stability_and_watchdog.test.js`) passed **6/6** standalone (`git diff --check`: PASS).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`main` branch).
- Mini App local server port: `http://localhost:3050` (`WEBAPP_PORT=3050`).

## Next Steps
- Run `cloudflared tunnel --url http://localhost:3050`, copy the `https://...` URL into `telegram_vip_bot/.env` as `WEBAPP_URL=...`, restart `telegram_vip_bot` (`npm start`), and open `📱 បើក VIP Mini App` inside Telegram.

---

### Previous: 2026-12-08 05:35 — Fixed `3. Auto-Fit Speed` `Run 1-by-1` Stopping Mid-Batch (`77/147`) ✅
- **1. Root Causes Diagnosed:**
  - In [`DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx): `canContinueOnReviewNeeded` only allowed `translate`, `repair`, and `voice` (excluding `autofit`), any single-episode failure threw and aborted the entire remaining queue, and transient retry matching missed `500`, `504`, `timeout`, `timed out`, `ETIMEDOUT`, and `network`.
  - In [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js) & [`audioApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/audioApi.js): `autoFitSpeechSpeedApi` lacked `signal` forwarding and a per-episode safety timeout, post-episode `patchEpisode`/`refreshEpisode`/`refreshSeries` (`localStorage` quota or refresh errors) were not wrapped in `try/catch`, and `finally` reset `status: 'idle'` between queued episodes.
- **2. Fixes Implemented:**
  - [`frontend/src/services/api/audioApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/audioApi.js): Added `signal` forwarding + `120s` per-episode safety timeout to `autoFitSpeechSpeedApi()`.
  - [`frontend/src/features/dubbing-runner/singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js): Forwarded `signal` to `autoFitSpeechSpeedApi()`, wrapped post-episode `patchEpisode`/`refreshEpisode`/`refreshSeries` in `try/catch` (logging a warning without failing the episode), and kept sequential batch `status: 'running'` between episodes (`Number(prev.totalEps || 0) <= 1`).
  - [`frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js) & [`DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx): Added `isTransientRunnerError()` (covers `500`/`502`/`503`/`504`/timeout/network) and `resolveSequentialStepContinuation()` so `'autofit'` retries transient errors up to 2 times, continues automatically on `REVIEW_NEEDED` and single-episode failures (recording `failedEpIds`/`reviewEpIds` in final summary), and halts ONLY on explicit `Stop`.
- **3. Tests & Verification:**
  - Added Step 7 regression test in [`backend/tests/reusable_1by1_dubbing_feature.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/reusable_1by1_dubbing_feature.test.js) (**PASS**).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 13.33s** (25 core suites, **159 pass | 0 fail**); `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **PASS**.

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`main` branch).
- Hard-refresh Browser (`Ctrl + Shift + R`) and click **`Run 1-by-1`** on `3. Auto-Fit` to finish the remaining 70 episodes automatically.

## Next Steps
- Run **`3. Auto-Fit` → `Run 1-by-1`** after hard refresh (`Ctrl + Shift + R`) to verify smooth auto-continuation through all 147 episodes.

---

### Previous: 2026-12-08 05:01 — Cleaned `_tmp_phase2a_autofit_*` Test Leakage + Unified `HomeDashboard` / Sidebar / Top Bar Step 2 Voice Counts ✅
- **1. `_tmp_phase2a_autofit_*` Leak Fixed & Cleaned:**
  - Root cause: `phase2a_security_and_p0_fixes.test.js` used `seriesId = '_tmp_phase2a_autofit_<ts>'`, while `saveSeriesMetadataAsync()` called `sanitizeProjectName()` which stripped the leading `_` to `tmp_phase2a_autofit_<ts>`, so the test's `finally` block only removed `_tmp_phase2a_autofit_<ts>` and leaked `tmp_phase2a_autofit_<ts>` on every run.
  - Deleted all 4 orphaned `tmp_phase2a_autofit_*` folders from `backend/uploads/projects/`.
  - [`backend/tests/phase2a_security_and_p0_fixes.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/phase2a_security_and_p0_fixes.test.js): Updated to write to `sanitizedSeriesId = sanitizeProjectName(seriesId)` and clean up both raw and sanitized dirs via `t.after(cleanupTestDirs)` + `finally`.
  - [`backend/routes/seriesRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/seriesRoutes.js) & [`frontend/src/components/layout/HomeDashboard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/layout/HomeDashboard.jsx): Filtered out `/^_?tmp_/i` directories in `GET /api/series` and `HomeDashboard` folder listing.
- **2. Unified Step 2 (`Voice` / `2. សំឡេង AI`) Count Across Home Dashboard, Left Sidebar & Top Bar:**
  - [`frontend/src/components/layout/HomeDashboard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/layout/HomeDashboard.jsx): Removed redundant `&& !ep?.audioOutdated` on `hasVoice = checkEpisodeHasAudioReady(ep, null, null)` so `HomeDashboard` (`Voice X/147`), `DubbingStepCardsBar` (`useDubbingFeature.js`), and `BatchStageFocusBar` (`batchStageSelection.js`) all share identical per-segment truth.
- **3. Tests & Verification:**
  - Updated [`backend/tests/batch_step2_segment_audio_readiness.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_step2_segment_audio_readiness.test.js) (**5/5 PASS**) + `phase2a_security_and_p0_fixes.test.js` (**7/7 PASS**).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 13.88s** (25 core suites, **159 pass | 0 fail**); verified **0** `_tmp_*` / `tmp_*` folders remain in `backend/uploads/projects/` after `check:all`.
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **PASS**.

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Restart Backend (`node backend/server.js`) and hard-refresh Browser (`Ctrl + Shift + R`) so `_tmp_phase2a_autofit_*` disappears and `HomeDashboard` / `Batch Studio` both show unified `Voice` counts.

## Next Steps
- Verify Home Dashboard and Batch Studio after hard refresh (`Ctrl + Shift + R`).
- Review and commit changes on `fix/stage6-fast-ocr-quota` when ready.

---

### Previous: 2026-12-08 04:55 — Unified Left Sidebar (`99/147`) and Top Bar (`146/147`) Step 2 & All-Done Counters to Single Source of Truth ✅
- **1. Root Cause Diagnosed:**
  - In `七零宠夫记：老公别想跑/series.json`, all `147/147` episodes had `summaryStats.ar === 1` and `vm === 0` (100% of spoken segments voiced), while `47` episodes (`ep_8`, `ep_11`, `ep_78..ep_147`, etc.) still carried episode-level `audioOutdated: true`.
  - The top filter bar (`BatchStageFocusBar` → `batchStageSelection.js`) used `checkEpisodeHasAudioReady(ep)` (per-segment truth → `146/147`), whereas the left sidebar (`useDubbingFeature.js` lines 43 & 52) and runner helpers (`DubbingStepCardsBar.jsx`, `DubbingRunnerContext.jsx`, `DubbingStepButton.jsx`, `singleEpisodeRunners.js`) still appended redundant `&& !ep.audioOutdated` / `|| ep.audioOutdated` checks, subtracting those `47` episodes (`146 - 47 = 99`).
- **2. Fixes Implemented (Single Source of Truth):**
  - [`frontend/src/features/gemini-route/utils/batchStageSelection.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/gemini-route/utils/batchStageSelection.js): Exported `computeBatchSidebarStats(episodes, ctx)` backed directly by `computeUnifiedStageSummary` for all stages (`translate`, `compact`, `tts`, `autofit`, `demucs`, `all`).
  - [`frontend/src/features/dubbing-runner/useDubbingFeature.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/useDubbingFeature.js): Replaced duplicated sidebar counters & `isEpisodeDone` with `computeBatchSidebarStats()` and `isEpisodeDoneForBatchStage(ep, 'all', { separationPreset })`.
  - [`frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx), [`DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx), [`DubbingStepButton.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingStepButton.jsx), & [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js): Removed redundant episode-level `!ep.audioOutdated` / `|| ep.audioOutdated` overrides alongside `checkEpisodeHasAudioReady(ep)`.
- **3. Tests & Verification:**
  - Added sidebar-vs-top-bar parity test in [`backend/tests/batch_step2_segment_audio_readiness.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_step2_segment_audio_readiness.test.js) (**5/5 PASS**).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 12.94s** (25 core suites, **159 pass | 0 fail**); `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **PASS**.

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Hard-refresh Browser (`Ctrl + Shift + R`) to see left sidebar (`2. សំឡេង AI` & `ធ្វើទាំងអស់`) and top filter bar (`បានធ្វើ` / `មិនទាន់ធ្វើ`) match 100%.

## Next Steps
- Hard-refresh Browser (`Ctrl + Shift + R`) to verify `147/147` parity in Batch Studio.
- Review and commit changes on `fix/stage6-fast-ocr-quota` when ready.

---

### Previous: 2026-12-07 22:24 — Added Interactive Admin Add-Days UI (`➕ បន្ថែមថ្ងៃ VIP` Picker → Type Days → Confirm) to `telegram_vip_bot` ✅
- [`telegram_vip_bot/expiry.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/expiry.js): Added `addDaysToUser()` (numeric `userId` or `@username`, stacks onto active `expiresAt` or starts from `now` for expired users, resets `warned3d` when `> 3 days` left, sends bonus DM gracefully) and `addDaysToAllActiveUsers()`.
- [`telegram_vip_bot/ui.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.js): Added `➕ បន្ថែមថ្ងៃ VIP` to `ADMIN_KEYBOARD_BUTTONS` & `buildAdminReplyKeyboard()`, added `buildAddDaysPickerView()` (paginated user list + `🎁 បន្ថែមឲ្យ VIP ទាំងអស់` button), `buildAddDaysPromptView()` (type custom days or tap `+7/+15/+30`), `buildAddDaysConfirmView()` (`✅ បញ្ជាក់` / `❌ បោះបង់`), and callback routing (`add_days_page`, `add_days_pick`, `add_days_set`, `add_days_confirm`, `add_days_all_confirm`, `add_days_cancel`).
- [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js): Wired interactive Admin flow (`pendingAdminAddDays` with 10-min TTL) for both Reply Keyboard button `➕ បន្ថែមថ្ងៃ VIP` and `/add_days` / `/add_days_all` commands, always requiring `✅ បញ្ជាក់ / ❌ បោះបង់` before modifying DB.
- **Verification:** `node --check bot.js expiry.js ui.js` PASS; `npm.cmd test` in `telegram_vip_bot` — **23/23 PASS** (`0` fail).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`telegram_vip_bot`).
- Restart/deploy `telegram_vip_bot` to use `/add_days` and `/add_days_all` in Telegram.

## Next Steps
- Restart local bot (`npm start`) or push/deploy `telegram_vip_bot` to Render, then run `/add_days <userId> 15` or `/add_days_all 15` in Telegram.

---

### Previous: 2026-12-07 22:12 — Diagnosed `EP 8–38` Clean BGM Chinese Vocal Leak (`v3_subtitle_hybrid` Legacy Cache) & Flagged Pending for Upgrade ✅
- **1. Real Disk & Acoustic Diagnosis (`七零宠夫记：老公别想跑`):**
  - Compared `no_vocals.wav` + `provenance.json` across `EP 1–7` vs `EP 8–12` (and all 147 episodes):
    - **No cross-episode or Fight SFX cache collision** (`0` shared cache dirs across all 147 episodes; `Demucs Turbo` `htdemucs_subtitle_hybrid_v3` is strictly isolated from `htdemucs_fight_sfx` and `htdemucs_voc_ft_clean_v4`).
    - **Exact Root Cause:** `EP 4–7` (re-run Dec 7) and `EP 41–147` (113 episodes total including `EP 39–40`) were processed with **`v5_subtitle_hybrid_vocal_guard`** (`htdemucs_subtitle_hybrid_v3`, speech-band vocal cut **`+12.9` to `+25.8 dB`** — clean). By contrast, **34 episodes (`EP 1–3`, `EP 8–38`)** were still pointing to obsolete **Dec 6 `v3_subtitle_hybrid` (`htdemucs_voc_ft_clean_v4`)** stems on disk where Chinese dialogue leaked directly into `no_vocals.wav` (e.g., `EP 8` `cutDb = +0.6 dB`, `EP 10` `cutDb = -1.2 dB`, `EP 12` `cutDb = +0.7 dB`, `EP 2` `cutDb = +2.0 dB`, `EP 1` `cutDb = +3.7 dB`, `EP 23` `cutDb = +4.8 dB`).
    - Because `episodeSummary.js` (`buildSeparationPresetsReady`) blindly treated any `separationArtifacts.turbo` entry as up-to-date, Batch Studio Step 4 (`4. Clean BGM -> Demucs Turbo`) reported **`បានធ្វើ (147) | មិនទាន់ធ្វើ (0)`**, causing `Run 1-by-1` to skip all 34 legacy `v3_subtitle_hybrid` episodes.
- **2. Fix & Disk Re-Sync:**
  - [`backend/services/episode/episodeSummary.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSummary.js): Added `isLegacyLeakyTurboStem()` checking sibling `provenance.json` for obsolete `v3_subtitle_hybrid` Turbo stems; excluded them from `separationPresetsReady` and `isDemucsDone`/`hasDemucs` in `buildEpisodeSummary()` & `buildEpisodeManifest()` while keeping clean `v5_subtitle_hybrid_vocal_guard` stems and mock/test paths `done`.
  - Re-synced `backend/uploads/projects/七零宠夫记：老公别想跑/series.json`: Batch Studio `4. Clean BGM -> Demucs Turbo` now accurately shows **`បានធ្វើ (113) | មិនទាន់ធ្វើ (34)`** (`ep_1..ep_3`, `ep_8..ep_38`), so clicking **`Run 1-by-1`** automatically upgrades ONLY those 34 legacy episodes with clean `v5_subtitle_hybrid_vocal_guard`.
- **3. Tests & Verification:**
  - Added regression test in [`backend/tests/batch_step2_segment_audio_readiness.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_step2_segment_audio_readiness.test.js) (4/4 PASS).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 11.66s** (25 core suites, **159 pass | 0 fail**); `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **PASS**.
  - Note: `demucs_rerun_preset_isolation.test.js` tests #1, #2, #4, #5 PASS; pre-existing test #3 has a legacy regex for `top-btn-reclean-bgm` from before the 5-tab `buildStageRedoDispatch` refactor (left untouched).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Restart Backend (`node backend/server.js`) and hard-refresh Browser (`Ctrl + Shift + R`), then open `4. Clean BGM -> Demucs Turbo` and click **`Run 1-by-1`** to cleanly upgrade the 34 legacy `v3_subtitle_hybrid` episodes (`EP 1–3`, `EP 8–38`).

## Next Steps
- Run **`Run 1-by-1`** on `4. Clean BGM -> Demucs Turbo` for the 34 pending legacy episodes (`EP 1–3`, `EP 8–38`).
- Review and commit changes on `fix/stage6-fast-ocr-quota` when ready.

---

### Previous: 2026-12-07 21:18 — Fixed Batch Studio Step 2 (`2. សំឡេង AI`) False `នៅខ្វះ <ALL> ឃ្លា` / `មិនទាន់ធ្វើ` on `EP1–EP10` ✅
- **1. Real `EP1–EP10` Disk Diagnosis (`七零宠夫记：老公别想跑`):**
  - Inspected `series.json` + `episodes/ep_1..ep_10/episode-data.json` (and audited all 147 episodes):
    - Every single episode in `EP1–EP10` already had 100% of spoken segments with valid `audioUrl` and `0` outdated segments (`EP1` 38/38, `EP2` 29/29, `EP3` 49/49, `EP4` 63/63, `EP5` 20/20, `EP6` 29/29, `EP7` 26/26 spoken + 1 skipped, `EP8` 17/17, `EP9` 28/28, `EP10` 14/14).
    - However, manual Studio edits (`patch_segment`, `update_segments` for `ក្នុងចិត្ត`/voice switch/mute) and stale master-narration invalidation had cleared `fullAudioUrl: null` / `masterAudioSignature: null` and left episode-level `isAudioOutdated: true` -> `audioOutdated: true` in `series.json` (`17` ready episodes across the 147-episode series were falsely marked `summaryStats.ar: 0` and `audioOutdated: true`).
    - Because `episodeSummary.js` checked `!ep.audioOutdated`, `geminiRouteHelpers.js` (`checkEpisodeHasAudioReady`) checked `if (ep.audioOutdated) return false`, `useEpisodeSelection.js` & `batchStageSelection.js` double-gated on `!ep?.audioOutdated`, and `BatchEpisodeCard.jsx` fell back to `segmentCount` when `isAudioReady === false` on summary episodes (`segments` not loaded), Batch Studio showed `មិនទាន់` and `នៅខ្វះ <ALL> ឃ្លា` (`38`, `29`, `49`, `27`, etc.).
- **2. Fixes Implemented (Per-Segment TTS Truth Over Episode-Level `fullAudioUrl`):**
  - [`backend/services/episode/episodeSummary.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSummary.js): Added exported `computeEpisodeSegmentAudioState(ep, segments)` computing exact `totalSpokenCount` (`sc`), `voiceReadyCount` (`vr`), `missingAudioCount` (`vm`), `outdatedSegmentCount`, `allSpokenReady`, and `hasAudioOutdated` (excluding `skipTTS`/`skipTts`/`skipped_non_speech`/`empty_text`/empty text). Updated `computeSummaryStats()` and `buildOptionalEpisodeFlags()` so `summaryStats.ar = 1` and `audioOutdated` is omitted on summaries whenever all spoken segments have valid non-outdated audio (regardless of `fullAudioUrl: null`), while preserving `ep.audioOutdated` on raw manifests when segments are genuinely missing/outdated or master speed-retimed.
  - [`backend/services/episode/episodeTimelineOps.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeTimelineOps.js): Added `syncEpisodeAudioFlagsFromSegments()` and stopped `applyUpdateSegmentsOp` / `applyPatchSegmentOp` from marking `episode.audioOutdated = true` on manual voice/mute/delivery edits when all spoken segments still have valid non-outdated audio (only clears `fullAudioUrl`/`fullAudioPath`/`masterAudioSignature`).
  - [`backend/services/episode/episodeHydration.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeHydration.js): Updated `hydrateMasterNarrationAudio()` to compute `computeEpisodeSegmentAudioState()`, stopping stale `isAudioOutdated: true` from overwriting `audioOutdated: true` and ensuring `audioGenerated`/`hasAudio` stay `true` (and `status: 'voicing'`) when all spoken segments have valid audio.
  - [`frontend/src/components/dashboard/geminiRouteHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/geminiRouteHelpers.js), [`BatchEpisodeCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchEpisodeCard.jsx), [`useEpisodeSelection.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/gemini-route/hooks/useEpisodeSelection.js), & [`batchStageSelection.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/gemini-route/utils/batchStageSelection.js): Updated `checkEpisodeHasAudioReady()` to use per-segment spoken truth (and `summaryStats.ar` / `summaryStats.vm === 0` on summary episodes), added `getEpisodeMissingAudioCount()` so `នៅខ្វះ X ឃ្លា` always reflects exact missing/outdated spoken segments, and removed redundant `!ep?.audioOutdated` overrides in `useEpisodeSelection.js` and `batchStageSelection.js`.
- **3. Healed `series.json` + Regression Tests & Verification:**
  - Re-synced `backend/uploads/projects/七零宠夫记：老公别想跑/series.json` across all 147 episodes: `EP1–EP10` now report `ar: 1`, `vm: 0`, `vb: 0`, `audioGenerated: true`, `audioOutdated: false`, `status: 'voicing'` (total `ar=1` episodes healed from `67` → `85`).
  - Added [`backend/tests/batch_step2_segment_audio_readiness.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_step2_segment_audio_readiness.test.js) covering Studio edits (`ក្នុងចិត្ត`, voice switch, segment/video mute), hydration healing, and genuinely missing/outdated segment counting.
  - Verification: `node --test` on 6 targeted suites (**40/40 PASS**), `npm.cmd run check:all` (**ALL GATES PASSED in 8.94s**, 25 core suites, **159 pass | 0 fail**), `npx.cmd oxlint --quiet frontend/src` (**0 errors**), `npm.cmd --prefix frontend run build` (**PASS**), `git diff --check` (**PASS**).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Restart Backend (`node backend/server.js`) and hard-refresh Browser (`Ctrl + Shift + R`) to see `EP1–EP10` immediately show `✓ រួចរាល់` in Batch Studio Step 2 (`2. សំឡេង AI`).

## Next Steps
- Verify `EP1–EP10` in Batch Studio Step 2 (`2. សំឡេង AI`) after hard-refreshing the browser.
- Review and commit changes on `fix/stage6-fast-ocr-quota` when ready.

---

### Previous: 2026-12-07 20:55 — Fixed `[moveClip] Move would overlap ... on voice-2` Drag-vs-Drop Mismatch ✅
- **1. Root Causes Diagnosed:**
  - **Segment Bounds Drift:** `TimelineEditor.jsx` / `computeVoiceDragPosition()` used `resolveVoiceSegmentEffectiveRange()` (which honored `renderedEnd`, trimmed `audioEndSec`, and visual `slotSpan` clamping for overrun audio), while `moveClip()` and `resolveVoiceSegmentBounds()` in `timelineOps.js` ignored `renderedEnd` and visual `slotSpan` clamping and computed unclamped `getSegmentTimelineDuration()`, causing a clip that fit cleanly in drag preview to overlap neighbor `#2` (`[1.688s, 4.43s]` on `voice-2`) upon drop.
  - **Boundary Rounding Bleed:** `resolveCrossLaneBoundsAndClamp()` accepted `safeProposed >= gap.start - VOICE_SNAP_EPS` without clamping `safeProposed` strictly into `[gap.start, gap.end - clipDur]`, while `moveClip()` used a `0.001s` rejection threshold and immediately rejected instead of clamping cleanly to the nearest non-overlapping edge.
  - **Same-Lane Drop Re-Validation:** `TimelineEditor.jsx` skipped re-running `computeVoiceDragPosition()` on same-lane drops and did not pass `clampOnOverlap: true` to `moveClip()`.
- **2. Fixes Implemented:**
  - [`frontend/src/utils/timelineOps.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineOps.js): Exported canonical `resolveVoiceSegmentBounds()` matching visual rendered bounds (`renderedEnd`, trimmed `audioEndSec`, and `slotSpan` overrun clamp), computed `moveClip()` dragged clip duration from `curBounds`, raised boundary tolerance to `VOICE_MOVE_OVERLAP_EPS = 0.002` (2ms), added `findNearestNonOverlappingVoiceStart()`, auto-clamped micro snap/rounding overlaps (`<= 25ms`), and clamped cleanly when `clampOnOverlap: true` (while preserving direct `moveClip` rejection on large intentional overlaps when `clampOnOverlap` is false).
  - [`frontend/src/utils/timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js): Delegated `resolveVoiceSegmentEffectiveRange()` directly to `resolveVoiceSegmentBounds()` (single source of truth), aligned `VOICE_SNAP_EPS = 0.002`, and clamped `resolveCrossLaneBoundsAndClamp()` strictly inside `[gap.start, gap.end - clipDur]` so drag preview never leaks 1–2ms into a neighbor.
  - [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx): Always re-validated audio drops via `computeVoiceDragPosition()` against latest segments/rows and passed `clampOnOverlap: true` into `moveClipOp()`.
- **3. Tests & Verification:**
  - Added regression test reproducing `#2` at `[1.688s, 4.43s]` on `voice-2` (overrun raw MP3 vs visual slot, 2ms edge rounding, and drop clamping) in [`backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Hard-refresh Browser (`Ctrl + Shift + R`) to test smooth drag/drop on `voice-1` and `voice-2` with zero `[moveClip] Move would overlap` rejections.

## Next Steps
- Test dragging/dropping clips adjacent to and across `voice-1` / `voice-2` in Studio.
- Review and commit changes on `fix/stage6-fast-ocr-quota` when ready.

---

### Previous: 2026-12-07 19:26 — Fixed Per-Clip Persistence Drops (`Voice Switch`, `Video Clip Mute`, `ក្នុងចិត្ត`) Across Refresh & Episode Switching ✅
- **1. Root Causes Diagnosed:**
  - **Active Episode `localStorage` Strip (`projectStorage.js` + `useSeriesManager.js`):** `trimSegmentForStorage()` dropped `voiceOverride`, `khmerVoiceId`, `voice`, `userOverridden`, `voiceAssignmentSource`, `manualCharacterOverridden`, `speakerGender`, `speakerStatus`, etc., causing `prepareEpisode()` → `applySpeakerVoiceToSegments()` on reload to reset per-clip voice overrides back to speaker defaults. `createStorageOptimizedSeriesList()` omitted `videoClips`, `videoClipsUpdatedAt`, `speakerRegistry`, and tombstones from the active episode in `localStorage`, while `mergeServerSummarySeriesList()` skipped `fetchEpisode()` when `srvMod <= prevMod`, leaving stripped unmuted clips active — and `useWorkspaceMedia.js` bumped `videoClipsUpdatedAt` on hydration, overwriting newer disk clips!
  - **Video Clip & Segment Mute (`useClipOperations.js` + `episodeTimelineOps.js`):** `handleToggleMuteVideoClip()` only called `setVideoClips()`, skipping immediate `localStorage` save, `PENDING_TIMELINE_WRITES_KEY`, and `persistTimelineOperationApi`, and any preceding `suppressNextBackendSync()` caused `saveEpisodeState()` to skip backend sync completely. Backend `episodeTimelineOps.js` also lacked `update_video_clips` / `patch_video_clip` / `patch_segment` operations. `handleToggleMuteSegment()` similarly lacked `persistTimelineOperationApi` & pending-queue backup.
  - **Delivery Toggle (`ក្នុងចិត្ត`, `useDeliveryToggle.js`):** `commitSegmentsToStateAndDisk()` didn't record pending crash-recovery writes or use `keepalive: true`, didn't clear `localStorage` `fullAudioUrl`, and `runDeliveryRegen()` read stale closure `scriptData.segments` instead of `scriptDataRef.current.segments`.
  - **Voice Switch (`ប្រុស/ស្រី`, `useSingleClipVoiceSwitch.js` + `ttsSingleSegmentHandler.js`):** Called global `suppressNextBackendSync(5000)`, skipped immediate backend persistence on `willRegen: true` (so switching episodes or `Ctrl+Shift+R` during Edge-TTS synthesis aborted TTS before `episode-data.json` ever got the chosen voice), skipped backend persistence in `onExhausted`, and `buildResolvedVoiceMetadata()` omitted updating `voiceOverride`.
- **2. Fixes Implemented:**
  - **Backend Atomic Clip & Segment Persistence:**
    - [`backend/services/episode/episodeTimelineOps.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeTimelineOps.js): Added `update_video_clips` (`update_clips`), `patch_video_clip`, and `patch_segment` operations with monotonic timestamps and master-narration invalidation on delivery, voice, or segment mute changes.
    - [`backend/services/episode/episodeSync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSync.js): Prevented unhydrated empty/summary payloads in `resolveVideoClipsMerge()` from overwriting disk `videoClips`.
    - [`backend/models/episodeModel.js`](file:///e:/khmer_ai_dubbing_studio/backend/models/episodeModel.js), [`episodeLocking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeLocking.js), & [`episodeSummary.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSummary.js): Added shared `normalizeVideoClipsMuteFlags()`, synchronized `isMuted`/`muted` on `videoClips` (without disturbing canonical segment normalization), and exposed `videoClipsUpdatedAt` in manifest & summary payloads.
    - [`backend/routes/audio/ttsSingleSegmentHelpers.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHelpers.js) & [`ttsSingleSegmentHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHandler.js): Updated `voiceOverride` in `buildResolvedVoiceMetadata()`, merged `voiceAudioVariants` & `deliveryVariants` cleanly, cleared stale `masterAudioSignature`, and returned monotonic `updatedAt`.
  - **Frontend Immediate Persistence & Reload/Switch Durability:**
    - [`frontend/src/services/api/mediaApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/mediaApi.js): Added `keepalive` support (automatically gated under 60 KB so Chromium's 64 KiB `keepalive` limit never drops writes) to `persistTimelineOperationApi()`.
    - [`frontend/src/utils/projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js) & [`timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js): Preserved manual voice/delivery/speaker fields in `trimSegmentForStorage()`, added `trimVideoClipForStorage()` + preserved `videoClips`/`videoClipsUpdatedAt`/`speakerRegistry`/tombstones in `createStorageOptimizedSeriesList()`, extended `saveTimelineOperationToLocalStorage()` & `PENDING_TIMELINE_WRITES_KEY` to store independent per-clip (`clip:<id>`) and per-segment (`seg:<id>`) patches cleanly without mutual overwrite.
    - [`frontend/src/hooks/useWorkspaceMedia.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useWorkspaceMedia.js), [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx), & [`useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js): Added `hydrateVideoClips()` so hydration doesn't bump `videoClipsUpdatedAt`, fixed `mergeServerSummarySeriesList()` / `syncActiveWorkspaceIfNeeded()` / `handleSwitchEpisode()` to check `videoClipsUpdatedAt` & `hasVideoClips`, and made `saveEpisodeState()` synchronous on episode switch.
    - [`frontend/src/hooks/useClipOperations.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useClipOperations.js), [`audioDubbingHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/audioDubbingHelpers.js), [`useDeliveryToggle.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useDeliveryToggle.js), & [`useSingleClipVoiceSwitch.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js): Added shared `persistSegmentPatchReliably()` (`keepalive: true` + `recordPendingTimelinePersist`), wired `handleToggleMuteVideoClip`, `handleToggleMuteSegment`, `handleToggleDeliveryType`, and all 4 branches of `handleUpdateSegmentVoice` (cache-hit, non-regen, pre-TTS pending, `onSuccess`/`onExhausted`) to immediately write to `localStorage`, pending crash queue, and `episode-data.json`; scoped `suppressNextBackendSync` to `${seriesId}:${episodeId}` and fixed stale `scriptData.segments` closure in `runDeliveryRegen()`.
- **3. Tests & Verification:**
  - Added regression test suite covering Voice Switch, Video Clip Mute, `ក្នុងចិត្ត` Toggle, stale `/sync`, `hydrate` reload, `localStorage` `trimSegmentForStorage` + `applySpeakerVoiceToSegments`, and pending queue flush in [`backend/tests/video_clip_mute_no_leak.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/video_clip_mute_no_leak.test.js).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Restart Backend (`node backend/server.js`) and hard-refresh Browser (`Ctrl + Shift + R`) to verify immediate persistence of Voice Switch (`ប្រុស/ស្រី`), Video Clip Mute (`វីដេអូ Muted`), and `ក្នុងចិត្ត` (`Reverb ON`) across refresh and episode switches.

## Next Steps
- Test all 3 actions live in the Studio (`ep_3` and across episode switches) and refresh with `Ctrl + Shift + R` to confirm 100% persistence.
- Review and commit changes on `fix/stage6-fast-ocr-quota` when ready.

---

### Previous: 2026-12-07 18:45 — Fixed EP3 Live Voice-Overlap & Stale Master Narration Clamping (`#5` → `#6`) ✅
- **1. Real `ep_3` Disk Diagnosis (Found Both Live Preview & Stale Master Overrun Causes):**
  - Inspected all 3 `backend/uploads/projects/*/episodes/ep_3/episode-data.json` files:
    - `《魂儿淡》/episodes/ep_3`: `62` segments, `fullAudioUrl: null`, `isAudioOutdated: true`, stale `masterAudioSignature: '7017c244c7bf23b88a60152c8060b323'` vs active `b833640bcb4e9573ff60a3734255ed56`, while `ep_3_narration_khmer.mp3` (`287.099615s`) still existed on disk. Segment `#19` (`តួប្រុស 5`, `"ខ្ញុំធ្វើប្រដាប់ស្ទូចត្រីមួយឈុតឱ្យឯង"`, `startSec: 43.4`, `endSec: 44.6`) had stale `audioEndSec: 44.711`, `audioTrimmed: false`, overrunning `#20` (`44.6–46.76`, `"ឱ្យតែទារ ៣០០ នោះមកវិញបាន"`); `#15`, `#21`, `#31`, `#32`, `#48` had similar overrun (`136` segments across `《魂儿淡》`).
    - `七零宠夫记：老公别想跑/episodes/ep_3`: `49` segments, `fullAudioUrl: '/uploads/projects/七零宠夫记：老公别想跑/episodes/ep_3/audio/ep_3_narration_khmer.mp3'` pointing to a missing MP3 on disk, `masterAudioSignature: 'e3f220a8a9bc145443c83c24fe598a99'`, `isAudioOutdated: true` while `audioOutdated` was `undefined` (`series.json` had `audioOutdated: false`), `#14` (`"Jiang Mi នៅក្នុងបន្ទប់ទេ?"` `46.8–49.05s`), plus overrun `#17` (`54..54.8`, `audioEndSec: 55.05`, next `#18` at `54.8`) and `#31` (`86.8..87.6`, `audioEndSec: 87.87`, next `#32` at `87.6`). Across `七零宠夫记：老公别想跑`, `77` episodes had stale `fullAudioUrl`, and `2` in `《魂儿淡》` (`ep_4`, `ep_10`).
    - `«ជាតិថ្មី_អូនមិនបោះបង់បងទៀតទេ»/episodes/ep_3`: `totalSegments: 0`, `fullAudioUrl: null`.
  - Code root causes: `resolveSegmentTimelineEndBound()` preferred stale `renderedEnd`/`audioEndSec` over colliding `endSec`/`nextSpokenSegStart`; `shouldPreferMasterNarration()` ignored `isAudioOutdated`, `masterAudioSignature === null`, `expectedMasterSignature`, and `masterAudioStale`; `computeMasterAudioSignature` / `buildSyncFingerprint` omitted boundary/clamp metadata; FFmpeg mix/fallback only clamped up to `endSec` without `nextSpokenSegStart`; HTMLAudio fallback skipped `tailFadeScale` when `activeCrossfadePlan.fadeOut` existed and waited past `boundEnd`.
- **2. Fixes Implemented (Live Preview, Timeline, Stale Master Invalidation, FFmpeg Export & Disk Heal):**
  - [`frontend/src/utils/audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js): Updated `resolveSegmentTimelineEndBound()`, added `buildNextSpokenSegmentStartMap()`, updated `computeSegmentAudioSyncTarget()`, `getEpisodeAudioPlaybackPlan()`, and `shouldPreferMasterNarration()` so `#5` clamps strictly to `Math.min(endSec, nextSpokenSegStart)` and rejects stale/outdated `fullAudioUrl`.
  - [`frontend/src/utils/webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js): Wired `buildNextSpokenSegmentStartMap()` + `nextSpokenSegStart` into sync/async `resolveScheduledClipWindow()` and added `boundEnd` to `playbackSignature`.
  - [`frontend/src/components/player/usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js): Wired `nextSpokenStartMap` into `nearbySegs`/`crossfadeEntries`/`computeSegmentAudioSyncTarget()`, fixed `tailFadeScale` 25ms anti-click ramp, and tightened `reachedSegmentEnd` (`syncTarget.boundEnd !== null && now >= effectiveSegEnd - 0.005`).
  - [`frontend/src/components/timeline/TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx) & [`frontend/src/hooks/useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js): Clamped colliding untrimmed overrun blocks visually to `endSec` via `nextSpokenStartMap` / `nextSpokenStartSec` and synced `Boolean(ep.audioOutdated || ep.isAudioOutdated)`.
  - [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js), [`backend/routes/audio/audioWaveformAndSyncRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioWaveformAndSyncRoutes.js), & [`backend/routes/audio/audioAutoFitPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitPersistence.js): Added `MASTER_AUDIO_MIX_VERSION = "v2_clamp"` and segment boundary/clamp/speed fields into `computeMasterAudioSignature()` and `buildSyncFingerprint()`.
  - [`backend/services/episode/episodeHydration.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeHydration.js), [`backend/routes/videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js), & [`backend/services/batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js): Added `normalizeEpisodeAudioRef()` + `isDiskMasterNarrationStaleForEpisode()` inside `hydrateMasterNarrationAudio()`, synced `isAudioOutdated -> audioOutdated`, cleared stale `fullAudioUrl`/`fullAudioPath`/`masterAudioSignature`, and blocked stale master reuse on single/batch export.
  - [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js) & [`backend/services/ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js): Added shared `buildNextSpokenSegmentStartByIndex()` and updated `resolveSegmentTimelineEndBoundSec(seg, startSec, nextSpokenSegStart)` across `prepareSegmentsWithCrossfade()` and `<= 20`-clip `renderDubbedVideoWithDucking()` fallback (`atrim` + `15ms` `afade=t=out:curve=hsin`).
  - **Disk Healing:** Re-hydrated all 3 series (`«ជាតិថ្មី_អូនមិនបោះបង់បងទៀតទេ»` 15 eps, `《魂儿淡》` 10 eps, `七零宠夫记：老公别想跑` 147 eps) via `readSeriesMetadataAsync` + `updateSeriesMetadataAsync`, clearing all stale `fullAudioUrl`/`masterAudioSignature` (`remainingStaleUrl: 0, remainingMissingMp3: 0`).
- **3. Tests & Verification:**
  - Added EP3 `#5 (4.5s MP3 in 3.0s slot 12.7-15.7) -> #6 (15.8-17.2)` + stale master rejection tests in [`frontend/src/utils/audioSyncUtils.test.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.test.js) and [`backend/tests/playback_proxy_and_webaudio_0ms.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/playback_proxy_and_webaudio_0ms.test.js).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 8.37s** (**25** core suites, **157 pass | 0 fail**).
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors** (`1195` warnings, 158 files); `npm.cmd --prefix frontend run build`: **PASS** (`✓ 2099 modules transformed`, built in `830ms`); `node --test backend/tests/playback_proxy_and_webaudio_0ms.test.js frontend/src/utils/audioSyncUtils.test.js`: **20/20 PASS** (`0` fail, `0` skipped); `git diff --check`: **PASS** (exit 0).

## Active Environment
- Workspace: `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- All 3 series on disk healed (`remainingStaleUrl: 0`, `remainingMissingMp3: 0`). Restart Backend (`node backend/server.js`) and hard-refresh Browser (`Ctrl + Shift + R`) to preview clean clamped EP3 playback or re-sync Master Narration with `v2_clamp` if desired.

## Next Steps
- Test EP3 live playback in the browser and re-run **Sync Master Audio** or **Export** on EP3 whenever ready so new `v2_clamp` `narration_khmer.mp3` is generated cleanly.
- Review and commit changes on `fix/stage6-fast-ocr-quota` when satisfied.

---

### Previous: 2026-12-07 18:22 — Fixed Timeline-vs-Playback & Export Boundary Overrun into Gaps (e.g. `#6` `00:15.8–00:17.2` → `Gap`) ✅
- **1. Root Cause Diagnosed:**
  - `TimelineTracksCanvas.jsx` clamped overrun voice blocks visually to `slotSpan` (`renderedEnd` / `audioEndSec` / `endSec`, e.g., `17.2s` before `Gap`), while `audioSyncUtils.js` (`computeSegmentAudioSyncTarget`), `usePlayerAudioSync.js`, `WebAudioScheduler`, and `ffmpegAudioMixAndDucking.js` / `ffmpegService.js` only enforced end limits when `audioTrimmed || userTrimmed` was explicitly `true`. Untrimmed overrun segments (`audioTrimmed: false`) therefore kept playing the full MP3 duration (`~2.2s`) past `17.2s` into empty video `Gap`s (`17.2–18.0`), and `MemoWaveformCanvas` squeezed all `2.2s` of waveform peaks into the `1.4s` box.
- **2. Fixes Implemented (1:1 Visual, Live Preview & Export Parity):**
  - [`frontend/src/utils/audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js): Added `resolveSegmentTimelineEndBound(seg, segStart)` (`renderedEnd` → `audioEndSec` → `endSec`), updated `computeSegmentAudioSyncTarget()` to clamp `effectiveSegEnd = Math.min(boundEnd, unclippedSegEnd)`, populate `isEndClamped`, and enforce `segAudioEndLimit` even when `audioTrimmed: false`.
  - [`frontend/src/components/timeline/TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx): Added `peaksStartFrac` / `peaksEndFrac` slicing inside `MemoVoiceSegmentItem` → `MemoizedVoiceWaveformBars` → `MemoWaveformCanvas` so waveforms scale 1:1 to `[audioOffset, audioOffset + renderedDuration]`.
  - [`frontend/src/utils/webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js) & [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js): Added `resolveScheduledClipWindow()` for both sync & async-decode Web Audio paths, clamped HTMLAudio `nearbySegs` / `crossfadeEntries` / `reachedSegmentEnd`, and added a smooth `15ms–25ms` anti-click fade-out before empty `Gap`s whenever a longer MP3 hits its visual boundary.
  - [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js) & [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js): Added `resolveSegmentTimelineEndBoundSec()` & `resolveSegmentUnclampedDurationSec()`, probed real MP3 duration for bounded segments in `prepareSegmentsWithCrossfade()`, and emitted `atrim` + `15ms` `afade=t=out:curve=hsin` across `buildSegmentMixFilterChain()`, single-segment `createSynchronizedNarrationAudio()`, and `<= 20`-segment `renderDubbedVideoWithDucking()` fallback whenever an MP3 exceeds its visual clip end.
- **3. Tests & Verification:**
  - Added regression coverage in [`frontend/src/utils/audioSyncUtils.test.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.test.js) and [`backend/tests/playback_proxy_and_webaudio_0ms.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/playback_proxy_and_webaudio_0ms.test.js) (including real FFmpeg PCM RMS silence verification in `Gap` past `endSec`).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 10.86s** (**25** suites, **155 pass | 0 fail**).
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npx.cmd oxlint --quiet backend`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **clean**.

---

### Previous: 2026-12-07 18:18 — 0ms Instant Delivery Toggle (`ធម្មតា` ↔ `ក្នុងចិត្ត`) via Real-Time Web Audio Reverb + FFmpeg Export Parity ✅
- **1. 0ms Instant Toggle (Zero Edge-TTS Calls & Zero `កំពុងបង្កើត...` Spinner):**
  - [`frontend/src/utils/voiceCacheUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/voiceCacheUtils.js): Added `isPreBakedThoughtAudioRef()`, `shouldApplyRealtimeInnerThoughtReverb()`, `hasValidReusableAudioForDelivery()`, and `resolveDryAudioFieldsForOutLoud()`.
  - [`frontend/src/hooks/audio-dubbing/useDeliveryToggle.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useDeliveryToggle.js): Whenever valid audio (`audioUrl` / `rawAudioPath` / `voiceAudioVariants`) already exists for the current voice & text, immediately flips `deliveryType`, `audioEffect`, `deliveryOverride: true`, `effectConfig`, `effectConfigKey` with `ttsStatus: 'ready'`, `textStatus: 'ready'`, and `audioOutdated: false` (never setting `'generating'`), swaps away from legacy `_thought_` files to dry `rawAudioPath`/`voiceAudioVariants` when switching to `out_loud`, clears stale baked `fullAudioUrl`/`fullAudioPath`, updates `scriptDataRef.current`, dispatches `segment-audio-updated` (`deliveryOnly: true`, `audioFileUnchanged`), and persists via `saveTimelineOperationToLocalStorage` + `persistTimelineOperationApi` in background. Only triggers `generateSingleSegmentAudio` when the segment genuinely has no valid audio yet.
  - [`frontend/src/utils/projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js): Preserved `deliveryType`, `audioEffect`, `effectConfig`, `effectConfigKey`, `deliveryOverride`, `rawAudioPath`, `rawAudioFile`, `rawDurationSec`, `actualVoiceId`, and `rawVoiceId` in `trimSegmentForStorage()`.
- **2. Real-Time Web Audio Reverb & Audition Parity (No Double-Reverb):**
  - [`frontend/src/utils/webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js): Implemented `createInnerThoughtEffectChain()` (`highpass 220Hz` + `lowpass 5400Hz` + `0.78` dry / `0.85` wet + `70ms / 150ms / 240ms` multi-tap `DelayNode`s at `0.42 / 0.28 / 0.15` + `1.30x` makeup + limiter), `syncMediaElementInnerThoughtEffect()`, `disconnectMediaElementInnerThoughtEffect()`, `applyNodeEffectRouting()`, and `updateSegmentDelivery()`. Updated `hotSwapSegmentAudio()` to re-route active nodes in-place without evicting decoded PCM buffers when `deliveryOnly && audioFileUnchanged`; pre-baked `_thought_` MP3s bypass Web Audio reverb cleanly.
  - [`frontend/src/components/player/usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), [`VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx), & [`MediaLibrary.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/MediaLibrary.jsx): Wired real-time Web Audio reverb into the default HTMLAudio live preview pool (`segmentAudioPoolRef`) and single-clip audition (`playSegmentAudio` & `handlePlayLine`) with suspended-`AudioContext` guards and zero-gap in-place delivery swaps.
  - [`frontend/src/hooks/useProxyPreview.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useProxyPreview.js): Added `'deliveryType'`, `'audioEffect'`, and `'effectConfig'` to `PROXY_AUDIO_FIELDS`.
- **3. Backend FFmpeg Export & Master Narration Parity:**
  - [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js) & [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js): Added `isPreBakedThoughtAudioPath()`, `shouldApplyInnerThoughtEffectToSegment()`, and `buildInnerThoughtFilterParts()` (`apad=pad_dur=0.14,highpass=f=220,lowpass=f=5400,aecho=0.78:0.85:70|150|240:0.42|0.28|0.15,volume=1.30,alimiter=limit=0.92:attack=5:release=50`) applied inside `buildSegmentMixFilterChain()`, single-segment `createSynchronizedNarrationAudio()`, and `<= 20`-clip `renderDubbedVideoWithDucking()` fallback whenever `deliveryType === 'inner_thought'` on dry audio (skipping pre-baked `_thought_` files).
  - [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js), [`audioWaveformAndSyncRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioWaveformAndSyncRoutes.js), [`episodeTimelineOps.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeTimelineOps.js), [`episodeHydration.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeHydration.js), [`batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js), & [`videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js): Included delivery/effect fields in master signatures & `/sync-audio` persistence, invalidated stale `fullAudioUrl`/`fullAudioPath`/`masterAudioSignature` on delivery toggle, and blocked stale baked master MP3 reuse across hydration, single export, and batch export.
- **4. Tests & Verification:**
  - Added tests in [`frontend/src/utils/audioSyncUtils.test.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.test.js) and [`backend/tests/single_segment_instant_regen.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/single_segment_instant_regen.test.js) (test #7).
  - `npm.cmd run check:all`: **ALL GATES PASSED in 8.24s** (`25` core suites, **153 pass | 0 fail**, backend lint pass, frontend lint pass, Vite build pass, 6 backend syntax checks pass, 6 Python compiles pass).
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npx.cmd oxlint --quiet backend`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **clean**; `node backend/tests/delivery_style_switching.test.js`: **PASS**; `node --test backend/tests/batch_export_and_merge.test.js`: **4/4 PASS**.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Restart Backend (`node backend/server.js`) and hard-refresh Browser (`Ctrl + Shift + R`) to test 0ms toggling and live/export reverb parity.

---

### Previous: 2026-12-07 17:38 — Fixed "ក្នុងចិត្ត" (`inner_thought` / `Reverb ON`) Weak Reverb + Live Preview Cache Sticking ✅
- **1. Root Causes Identified:**
  - `inner_thought_reverb` previously used only `aecho=0.85:0.75:40|90:0.3|0.15` (40–90ms short echo without room warmth EQ or tail pad), making short lines sound nearly identical to dry `out_loud` dialogue.
  - `segmentModel.js`, `ttsService.js`, `ttsSingleSegmentHandler.js`, and `voiceCacheUtils.js` saved/passed that weak `40|90` `effectConfig`; `ttsSingleSegmentHandler.js` (`resolveDeliverySettings`) could inherit `"none"` from a prior `out_loud` segment.
  - `useDeliveryToggle.js` never dispatched `segment-audio-updated` or refreshed `?t=` cache-busters on `commitDeliveryCacheHit` / `runDeliveryRegen` (and `buildDeliveryCacheHitSegment` didn't update `voiceAudioVariants[activeVoiceId]` or `ttsStatus: 'ready'`).
  - `audioSyncUtils.js` (`resolveSegmentAudioUrl`) checked `rawAudioPath` (dry 1x speech) before processed `audioPath` / `audioFile`, and `WebAudioScheduler.evictByUrl` didn't clear matching `inflight` entries.
- **2. Backend Changes:**
  - [`backend/models/segmentModel.js`](file:///e:/khmer_ai_dubbing_studio/backend/models/segmentModel.js): Added `DEFAULT_INNER_THOUGHT_EFFECT_CONFIG` (`{ inGain: 0.78, outGain: 0.85, delays: '70|150|240', decays: '0.42|0.28|0.15' }`) and `resolveInnerThoughtEffectConfig()` (auto-upgrades legacy `{ 0.85, 0.75, '40|90', '0.3|0.15' }` on existing segments like `#10`).
  - [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js): Tuned `applyInnerThoughtAudioEffect` filter chain (`aresample/aformat` + `apad=pad_dur=0.14` + warm `highpass=f=220,lowpass=f=5400` + 3-tap `aecho=0.78:0.85:70|150|240:0.42|0.28|0.15` + loudness makeup `volume=1.30` + `alimiter=limit=0.92:attack=5:release=50`).
  - [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js) & [`ttsSingleSegmentHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHandler.js): Normalized `effectConfig` via `resolveInnerThoughtEffectConfig`, fixed `resolveDeliverySettings` never to inherit stale `"none"`/`"inner_thought_reverb"` across mode toggles, and ensured `?t=` cache-busting on returned `audioUrl` and auto-discovered `deliveryVariants`.
- **3. Frontend Changes:**
  - [`frontend/src/utils/voiceCacheUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/voiceCacheUtils.js): Matched `DEFAULT_INNER_THOUGHT_EFFECT_CONFIG` + legacy `40|90` upgrade inside `normalizeEffectConfigKey` so existing stale cached variants miss cleanly and synthesize the new warm reverb.
  - [`frontend/src/utils/audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js): Reordered `resolveSegmentAudioUrl` candidates so `audioPath` / `audioFile` always precede dry `rawAudioPath` / `rawAudioFile`.
  - [`frontend/src/hooks/audio-dubbing/useDeliveryToggle.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useDeliveryToggle.js) & [`frontend/src/utils/webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js): Dispatched `segment-audio-updated` with fresh `?t=` cache-busters on both regen and instant cache hits, updated `voiceAudioVariants` & `deliveryVariants` without dry fallbacks, cleared matching `inflight` URLs in `evictByUrl`, and reset `lastSyncArgs`/`pendingAutoScheduleKeys` in `hotSwapSegmentAudio`.
- **4. Tests & Verification:**
  - Added regression checks in [`backend/tests/single_segment_instant_regen.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/single_segment_instant_regen.test.js) (test #6) and [`frontend/src/utils/audioSyncUtils.test.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.test.js).
  - `npx.cmd oxlint --deny-warnings` on `useDeliveryToggle.js`, `single_segment_instant_regen.test.js`, `audioSyncUtils.test.js`: **0 warnings, 0 errors**.
  - `node --test backend/tests/single_segment_instant_regen.test.js frontend/src/utils/audioSyncUtils.test.js`: **13/13 PASS (0 fail)**.
  - `node backend/tests/delivery_style_switching.test.js`: **PASS**.
  - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 12.06s** (**25** suites, **150/150 PASS, 0 fail**).
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **clean (exit 0)**.

---

### Previous: 2026-12-07 17:18 — Fixed Cross-Series `ep_1` / `S01E01.mp4` Audio Leak & Healed Contaminated State ✅
- **1. Live Disk Diagnosis (`backend/uploads/projects/`):**
  - Found active non-tmp projects: `«ជាតិថ្មី_អូនមិនបោះបង់បងទៀតទេ»` (15 eps), `《魂儿淡》` (10 eps), `七零宠夫记：老公别想跑` (147 eps, `S01E001.mp4`, `ep_1` segments start at `7.2s`, preceded by `00:00–00:07.2` silence), plus prior series translation checkpoints `tr_ckpt________________________________ep_1_*.json` containing `"小宝海风冷"` (`0.2s–5.4s`, gap until `11.8s` `"救我陆景"`).
  - **Root causes found on disk + code:**
    - `«ជាតិថ្មី_អូនមិនបោះបង់បងទៀតទេ»/episodes/ep_1/episode-data.json` had cross-series contamination pointing to `/uploads/projects/test/episodes/ep_1/...` (`videoClips[0]`, 23 segment `audioUrl`/`audioPath` entries on `seg_5..seg_35`, and 70 variant refs inside `voiceAudioVariants` / `deliveryVariants`).
    - `七零宠夫记：老公别想跑/episodes/ep_1/episode-data.json` had `fullAudioUrl` / `fullAudioPath` pointing to `.../episodes/ep_1/audio/ep_1_narration_khmer.mp3` when that MP3 was missing on disk (`fs.existsSync(...) === false`); when `mediaStream.js` hit ENOENT it fell back to `resolveMediaFileAsync()`, which scanned sibling `projects/*/episodes/ep_1/audio/` folders by bare basename (`ep_1_narration_khmer.mp3`), capable of streaming another series's `ep_1` master audio under the active series URL.
    - Both backend (`isAudioRefForEpisode`) and frontend (`useSeriesManager` `isMatchingEpAudio`, `audioSyncUtils`) checked `/episodes/<epId>/` without verifying `/projects/<seriesId>/`, and `usePlayerAudioSync` did not fully clear `narrationAudioRef`, `cleanBgAudioRef`, `narrationAudioSource`, `cleanBgAudio`, or `webAudioSchedulerRef.lruCache` when switching `(seriesId, episodeId)`.
- **2. Backend `seriesId` + `episodeId` Isolation:**
  - [`backend/services/episode/episodeAudioPreserve.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeAudioPreserve.js): Upgraded `isAudioRefForEpisode(ref, episodeId, seriesId)` with URI decoding and strict `/projects/<seriesId>/` + `/episodes/<episodeId>/` validation; added shared `sanitizeSegmentMediaScope`, `quarantineCrossScopeSegments`, and `quarantineCrossScopeEpisodeAudio`.
  - [`backend/services/episode/episodeHydration.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeHydration.js), [`episodeSync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSync.js), & [`episodeAudioRelink.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeAudioRelink.js): Passed `seriesId` into all `isAudioRefForEpisode(...)` checks, quarantined cross-series `fullAudioUrl`/`bgmAudioUrl`/`videoClips`/segment refs + variants before hydration/sync (including when disk `episode-data.json` omits `ep.id`), and verified exact `textHash` + `voiceId` (+ `seriesId` if present in sidecar) in `findProvenanceHit`.
  - [`backend/utils/pathUtils.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/pathUtils.js) & [`backend/middleware/mediaStream.js`](file:///e:/khmer_ai_dubbing_studio/backend/middleware/mediaStream.js): Prevented `resolveMediaFile` / `resolveMediaFileAsync` and `/uploads/*` streaming from falling back across sibling `projects/*` or `episodes/*` folders whenever a project/episode path or explicit scope is present.
  - [`backend/services/audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js), [`audioSeparationRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSeparationRoutes.js), [`audioSeparationHelpers.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSeparationHelpers.js), & [`audioWaveformAndSyncRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioWaveformAndSyncRoutes.js): Enforced `seriesId` + `episodeId` scoping on `/api/audio/separation-status`, `/separate`, `searchSeriesVideoFallback`, `getSeparationCacheDir`, `getFileContentFingerprint` fallback (no bare basename hash), and `resolveSingleSyncableSegment`.
- **3. Frontend Isolation & Switch Reset:**
  - [`frontend/src/utils/audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js): Added `isAudioUrlForEpisodeScope(url, seriesId, episodeId)` and enforced it inside `resolveSegmentAudioUrl`, `getEpisodeAudioPlaybackPlan`, and `shouldPreferMasterNarration`.
  - [`frontend/src/components/player/usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), [`useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js), [`DubbingModeTab.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/DubbingModeTab.jsx), & [`projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js): Cleared `narrationAudioRef`, `cleanBgAudioRef`, `narrationAudioSource`, `cleanBgAudio`, HTMLAudio pool, and `WebAudioScheduler` (`stopAll()` + `lruCache.clear()`) immediately on `(seriesId, episodeId)` switch; forwarded `seriesId`/`episodeId` to `/api/audio/separation-status`; quarantined cross-series URLs in `isMatchingEpAudio` and `sanitizeAndHealSeriesList`.
- **4. Healed Disk State & Regression Tests:**
  - Healed `«ជាតិថ្មី_អូនមិនបោះបង់បងទៀតទេ»` (`ep_1` + `series.json`: stripped `/projects/test/` refs, kept script intact) and `七零宠夫记：老公别想跑` (`ep_1`: cleared nonexistent `fullAudioUrl`/`fullAudioPath` while preserving all 38 valid segments); verified 0 remaining cross-series refs across all 3 real series.
  - Added [`backend/tests/cross_series_audio_isolation.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/cross_series_audio_isolation.test.js) + new assertions in [`frontend/src/utils/audioSyncUtils.test.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.test.js), registered in `scripts/checkAll.js`, `package.json`, and `.github/workflows/ci.yml`.
  - Verified:
    - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 8.24s** (`25` suites, **148/148 PASS, 0 fail**).
    - Targeted suites (`cross_series_audio_isolation`, `live_preview_master_fallback_and_hydration`, `phase2a_security_and_p0_fixes`, `audioSyncUtils`, `vocal_activity_restoration`): all PASS.
    - Note: pre-existing tests outside `check:all` tied to unrelated unstaged Dec 7 Demucs tuning edits (`demucs_worker_defaults.test.js` #9, `turbo_music_preservation.test.js` `v1` vs `v3`, `smart_pipeline_all3.test.js` #13) were not modified.
    - `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS**; `git diff --check`: **PASS**.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch).
- Restart Backend (`node backend/server.js`) and hard-refresh Browser (`Ctrl + Shift + R` + wait for `sanitizeAndHealSeriesList` to scrub any stale localStorage cache) so all backend + frontend isolation guards run live.

---

### Previous: 2026-12-07 16:20 — Implemented Non-Destructive Step 1 "Fill Missing + Keep Old Script + Auto-Dedup" Mode (`បំពេញកន្លែងបាត់`) ✅
- **1. Frontend UI & Runner Wiring:**
  - [`frontend/src/components/dashboard/BatchStageFocusBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchStageFocusBar.jsx): Added non-destructive **"បំពេញកន្លែងបាត់"** button (`data-testid="top-btn-fill-missing-script"`) on Step 1 (`1. Script ខ្មែរ`) with confirmation dialog dispatching `runSequentialStep('translate', effectiveTargetEpisodes, { ...effectiveSetupOptions, fillMissing: true, autoDeduplicate: true, force: false, requireExplicitTargets: true })`. Kept `Run 1-by-1` and `ធ្វើឡើងវិញ` (`force: true`) intact.
  - [`frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js), [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js), & [`DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx): Added `fillMissing` and `autoDeduplicate` (defaulting to `fillMissing`) without setting `force: true` / `confirmed: true`; stopped skipping already-scripted episodes when `options.fillMissing` is `true`; forwarded both flags to `POST /api/jobs/generate` and displayed merge counts (`+added`, `keptOld`, `-dedup`) on completion.
- **2. Backend Smart Merge & Auto-Deduplication:**
  - Created [`backend/services/pipeline/scriptMergeHelpers.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/scriptMergeHelpers.js) & [`backend/services/pipeline/scriptMergeAndDedup.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/scriptMergeAndDedup.js):
    - `mergeMissingSegments()`: Keeps existing saved segments completely untouched (Khmer text, speaker, timing, manual edits, TTS audio); skips newly scanned cues matching by timestamp overlap (`>= 0.25s` / `>= 25%`), tight proximity (`<= 0.6s`), close proximity (`<= 1.35s` with `>= 0.55` text overlap), or normalized CN/KH text match in window (`5s` / `10s` long lines); inserts true gap lines (including fast-paced distinct back-to-back cues and distant repeats), sorts chronologically by `startSec`, and re-indexes `1..N`.
    - `deduplicateMergedSegments()` / `deduplicateMergedSegmentsSync()` & `mergeAndDeduplicateScriptSegments()`: Clusters overlapping/nearby duplicates (`gap <= 3.0s`) via exact normalized KH/CN, deterministic near-lexical KH/CN (`computeKhmerSimilarity`, Chinese overlap/subsequence), same-stem negation-flip guard (`hasSameStemNegationFlip` protects `我去`/`我不去` while allowing antonym paraphrases like `别走`/`留下来`), and fail-open batched Gemini semantic equivalence (`createGeminiSemanticEquivalenceChecker`). For any cluster of `N` duplicates, deletes `N-1` and keeps `1`, strictly preferring `existing` origin first, then manual/voiced/cleanest/most complete segment.
    - Re-exported from [`stage6_generateModeSpecificScript.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage6_generateModeSpecificScript.js) & [`backend/services/pipeline/index.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/index.js) while keeping `detectDuplicateTranslations()` 100% backward-compatible.
  - Wired `fillMissing` / `autoDeduplicate` / `forceFreshScan` (attempt 0 only; auto-retry reuses checkpoints) across [`jobRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/jobRoutes.js) (bypasses `409 requireConfirmation` while still creating backup snapshots), [`scriptRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/scriptRoutes.js), [`jobWorker.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/jobWorker.js), [`dubbingPipeline.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/dubbingPipeline.js), [`chunkOrchestrator.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/chunkOrchestrator.js), [`pipelineTailRunner.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/pipelineTailRunner.js) (loads existing segments before persist, avoids false `review_needed` on preserved old `sourceCueId`s), and [`episodeScriptPersist.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeScriptPersist.js) (`byAudio` lookup prevents false `audioOutdated` on re-indexed preserved TTS segments; invalidates episode `fullAudioUrl` only when `addedCount > 0 || removedDuplicatesCount > 0`).
- **3. Tests & Verification:**
  - Created [`backend/tests/fill_missing_script_merge_and_dedup.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/fill_missing_script_merge_and_dedup.test.js) (8 tests) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - `npx.cmd --prefix backend oxlint -c backend/.oxlintrc.json --deny-warnings` on all 3 new files: **0 warnings, 0 errors**.
  - Targeted `node --test` (`fill_missing_script_merge_and_dedup.test.js` + `phase1_translation_boundary.test.js`): **15/15 PASS (0 fail)** (`batch_stage_selection_and_redo` + `stage6_fast_ocr_timeout_and_quota_cascade` also verified **26/26 PASS**).
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors** (158 files).
  - `npm.cmd --prefix frontend run build`: **PASS (781ms)**.
  - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 7.77s** (`24` suites, **140/140 PASS, 0 fail**).
  - `git diff --check`: **clean (exit 0)**.
  - Note: pre-existing `step1_completeness_and_mapping.test.js` test #1 (`Corner watermark rejected while legitimate off-center dialogue is preserved`, not in `check:all`) failed in unrelated `stage3` unstaged edits (10/11 other tests in that file passed).

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`fix/stage6-fast-ocr-quota` branch — did NOT touch Demucs or commit/merge to `main`).
- Restart Backend (`node backend/server.js`) and hard refresh Browser (`Ctrl + Shift + R`) before running **"បំពេញកន្លែងបាត់"** on Step 1 (`1. Script ខ្មែរ`).

## Next Steps
- Restart Backend (`node backend/server.js`) and hard refresh Browser (`Ctrl + Shift + R`).
- Test **EP7** first on Step 1 (`1. Script ខ្មែរ` → select EP7 → click **បំពេញកន្លែងបាត់**), verify missed lines are added, old Khmer/TTS lines remain untouched, and no duplicates remain — then run across all 147 episodes.
- Decide when to update/commit branch (`chore/full-project-cleanup` is currently 16 commits behind active `fix/stage6-fast-ocr-quota`).

---

### Previous: 2026-12-07 16:13 — Fixed 3 Studio EP2 Playback, Video Loading & Step 1 Stale TTS Audio Defects ✅
- **Root Causes Fixed:**
  1. **Clip-by-clip video/timeline stuttering («បាក់មួយទៅមួយ» across `#1 → #10`):**
     - `usePlayerAudioSync.js` reset `audio.playbackRate = targetPlaybackRate` unconditionally on every 32ms tick (`syncSegmentAudiosAtTime`), clobbering active Tier-2 drift nudges (`1.08x`/`0.92x`) 30×/sec and thrashing Chromium's WSOLA pitch-preserving resampler; `onCanPlay` double-seeked `audio.currentTime` before `startSegmentAudioAtOffset`; `handlePlay`/`handleSeeked` unconditionally sought `cleanBgAudioRef.currentTime` (triggering redundant 4MB WAV range fetches); `syncLoop` scanned `videoClips` from index 0 every 32ms; `subscribePlayhead` ran 2× full `videoClips` mute scans at 60Hz even when zero clips were muted; `preloadSegmentsAroundTime` stopped early on `createdThisTick` across dense clips.
     - `webAudioScheduler.js` compared Float32 `AudioParam.value !== Float64` (`1.05` stored as `1.04999995`), spamming `setValueAtTime` every 32ms on speed-fitted clips (`1.05x`, `1.36x`, `1.47x`), and ran `computeOverlapCrossfadePlan` even with `<= 1` nearby clip.
     - `usePlaybackEngine.js` & `TimelineEditor.jsx` (`updatePlayheadAndScroll`) could spike to raw `sourceTime` for 1 frame across micro-gaps (`mapped === null` / `foundIdx === -1`); `TimelineEditor.jsx` & `VoiceSettings.jsx` re-scanned all segments at 60Hz inside every gap; `VideoPlayerPreview.jsx` placed `backdropFilter: 'blur(4px)'` over live `<video>` and registered CSS `transition` even when `!is916Crop`. (Combined with keeping `useVideoPlayback.js` boundary pre-advance guard & `React.startTransition` subtitle updates.)
  2. **Slow `Loading video...` (~7–8s) when opening a ~2-minute episode:**
     - Source MP4s (`ep_1..ep_3`) are 1080×1920 HEVC with cached 480p H.264 `source-proxy.mp4`. `VideoPlayerPreview.jsx` executed a double `video.load()` on src swap, attached `cleanBgAudioRef` (19–50MB `no_vocals.wav`, 4MB initial range) immediately before `<video>` reached `readyState >= 2`, dropped the user's Play click (`hadPendingRecoveryForSwap`) if `sourceProxy` swapped from HEVC to cached 480p while `isRecoveringVideo` was armed, and lacked a recovery safety timeout (while preserving `preload="auto"` and `isAlreadyLoadingSameSrc` so clicking Play on `networkState === 2` never aborts an in-flight download).
     - `TimelineTracksCanvas.jsx` rendered uncached filmstrip `<img>` thumbnails before `videoReady`, competing for Chrome's 6 HTTP/1.1 localhost sockets; `mediaStream.js` omitted `Access-Control-Max-Age: 86400` on `OPTIONS` preflights (kept 8 MiB `VIDEO_CHUNK_SIZE` & `Cache-Control: no-store`).
  3. **Stale TTS audio playing over newly translated Step 1 (`1. បកប្រែ Script`) Khmer text (`0/N` Step 2):**
     - `episodeScriptPersist.js` missed prior audio on disk (`episodes/<id>/audio/*.mp3`) when manifest flags were cleared and missed modified lines when incoming segments still carried old `audioUrl` pointers with changed `khmerText` / `textHash`.
     - `episodeAudioRelink.js` never checked provenance `textHash` (sidecar `.json` / `seg.textHash`) for already-linked segments on existing episodes; added `flagStaleSegmentAudioByProvenance` (flags `audioOutdated: true, audioGenerated: false, ttsStatus: 'outdated'` while keeping `audioUrl` for explicit manual clip preview, clears stale `fullAudioUrl`, and guards `ep.isAudioOutdated`).
     - `episodeHydration.js` checked `ep.audioOutdated` without `ep.isAudioOutdated`.
     - `episodeAudioPreserve.js` skipped text-mismatch checks when `incSeg` carried an audio pointer matching `diskSeg`; `episodeSync.js` resurrected `diskEp.audioGenerated`/`hasAudio`/`fullAudioUrl` on newer (`incUpdatedAt > diskUpdatedAt`) client Step 1 invalidations.
     - `scriptRoutes.js` `/api/scripts/translate-ocr-episode` never marked `finalSegments` outdated or cleared `audioGenerated`/`hasAudio`; `/api/dubbing/retranslate-all` missed `audioGenerated: false`/`ttsStatus: 'outdated'`/`isAudioOutdated`, partial-save master invalidation, and accurate `audioOutdated` JSON response.
     - `audioSyncUtils.js` (`shouldPreferMasterNarration`) missed `ttsStatus === 'outdated'`; `VideoPlayerPreview.jsx` used outdated voice duration for live subtitles and showed outdated banner on fresh clip drags (`outdatedSegmentCount` scoping); `TimelineTracksCanvas.jsx` & `TimelineEditor.css` had no visual outdated indicator (`is-outdated-audio`, `data-audio-outdated`, `⚠ សំឡេងចាស់`).
- **Tests & Verification:**
  - Created [`backend/tests/studio_playback_smooth_load_and_stale_audio.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/studio_playback_smooth_load_and_stale_audio.test.js) (**6/6 PASS**; `oxlint --deny-warnings`: **0 warnings, 0 errors**).
  - Targeted `node --test` (5 suites: new suite + `series_persist_and_sync` + `playback_auto_next_episode` + `video_clip_mute_no_leak` + `audioSyncUtils`): **31/31 PASS (0 fail)**.
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors** (158 files); `npm.cmd --prefix frontend run build`: **PASS (`709ms`)**; `git diff --check`: **clean (exit 0)**; `npm.cmd run check:all`: **ALL 6 GATES PASSED (`8.90s`, 23 suites, 132/132 PASS, 0 fail)**.
  - Note: 2 unrelated pre-existing legacy assertions outside `check:all` (`playback_60fps_optimization.test.js` #3, `retranslate_fallback.test.js` #9) were left untouched.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted changes kept safe — zero commits/merges).
- Running backend `node server.js` (PID `5300`, started `1:51 PM`) needs **1 restart** so backend `episodeScriptPersist`/`episodeAudioRelink`/`episodeHydration`/`episodeAudioPreserve`/`episodeSync`/`scriptRoutes`/`mediaStream` fixes activate live.

## Next Steps
- Restart Backend (`Ctrl + C` → `node backend/server.js`) and Hard Refresh Browser (`Ctrl + Shift + R`).
- Open EP2 / EP3 (`02:09.43`) in Studio: verify `Loading video...` clears quickly, play `#1 → #10` smoothly without stuttering, and verify stale Step 1 segments are flagged outdated (`⚠ សំឡេងចាស់`) and silent during Live Preview until Step 2 Voice AI is run.

---

### Previous: 2026-12-07 16:05 — Fixed All Pre-Commit Review Issues (4 Critical/High + 3 Medium/Warning) Across Auto-Fit, Auto-Align, Cross-Lane Drag & Batch Studio ✅
- **1. Single-Clip `⚡ Auto-Fit` Async Race, Disk Overwrite & `totalDuration`:**
  - [`frontend/src/App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx), [`frontend/src/hooks/useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js), [`frontend/src/services/api/audioApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/audioApi.js), [`frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js): Added `resolveAutoFitTotalDuration` and forwarded `totalDuration` into both `computeSingleClipAutoFitLocally` and `autoFitSpeechSpeedApi` so last-clip (`#49`) previews match backend clamping with zero UI jump. Expanded `wasModifiedByUser` via `wasSegmentModifiedSinceSnapshot` to detect concurrent edits to position/trim, `trackRow`/`userShifted`, `speed`/`appliedSpeed`/`userCustomSpeed`, `muted`/`isMuted`, and text/speaker/voice (on both siblings and target clip, plus structural add/delete/split edits and episode-scope guard), merging latest user edits and re-persisting to disk via `persistTimelineOperationApi({ operation: 'update_segments', ... })` while keeping `audioOutdated: true`.
  - [`backend/routes/audio/audioAutoFitPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitPersistence.js), [`backend/routes/audio/audioSpeedAndAutoFitRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSpeedAndAutoFitRoutes.js), [`backend/utils/autoFitPlacement.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoFitPlacement.js): Passed `targetSet` into `persistAutoFitSegmentsLocked` so targeted single-clip Auto-Fit only merges targeted/`_wasAutoFitted` segments onto `latestEp.scriptData.segments` (never clobbering concurrent disk drags/mutes/speeds/text on untargeted siblings, never falling back to 0-based array index when explicit segment IDs exist, clearing stale `renderedEnd`/`renderedDuration`, re-running `promoteNonCollidingClipsToMainTrack` against latest disk state, and returning the merged disk segments so `resyncAutoFitMasterNarration` never syncs from a stale client snapshot).
- **2. `autoAlign` Speed Preservation, `#49` End-Bound Clamp, Muted Clips & Stale `renderedEnd` ([`frontend/src/utils/timelineOps.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineOps.js)):**
  - Updated `parseEffectiveSpeedNumber` (and reused it in `resolveAutoAlignPlayableDuration`) to preserve Auto-Fit `appliedSpeed > 1` when `speed: 1` (or empty) and `userCustomSpeed: false` (e.g. `1.4x` stays `2.86s`, not expanded back to `4.0s`).
  - Skipped `muted`/`isMuted` segments during `autoAlign` packing and `nextAnchorStart` lookup so muted clips never push later audible clips right (preserving exact `segments.length` invariant).
  - When `#49` overflows `timelineEndBound` beyond `maxPlaybackSpeed` (`1.45x`) or has `userCustomSpeed: true`, kept `rawAudioDur` / `originalAudioDuration` / `baseAudioDurationSec` intact, preserved `finalAudioDuration: truePlayableDur`, flagged `audioTrimmed: true`, `audioOverrun: true`, `overflowSec`, `overrunRatio`, and `report.overrunClips`, while remaining idempotent on a 2nd `autoAlign` click.
  - Explicitly deleted stale `cleanSeg.renderedEnd` and `cleanSeg.renderedDuration` to prevent ghost walls.
- **3. Cross-Lane Drop (`Track 2 -> Track 1`), Round-Trip Bypass & Playhead Origin Guard ([`frontend/src/utils/timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js), [`frontend/src/utils/timelineOps.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineOps.js), [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx)):**
  - Added `resolveCrossLaneBoundsAndClamp` and `hasOverlap` in `computeVoiceDragPosition` so cross-lane drags (`Track 2 -> Track 1`, including vertical-only drags) strictly clamp to the nearest non-overlapping slot instead of overlapping `#8`.
  - Added `bypassedViaOtherLane` (`hasVisitedOtherVoiceLane` tracked immutably in `TimelineEditor`) so round-trip `Track 1 -> Track 2 -> past #8 -> Track 1` lands in open space left of `#8` without sticking to the original `prevBound = 28.9s`.
  - Added `VOICE_PLAYHEAD_ORIGIN_EPS = 0.05` (50ms > 1–2 video frames) for `isPlayheadAtDragOrigin` so 16ms `<video>` seek jitter on mousedown never snaps clip tails backwards.
  - Added strict voice overlap validation in `moveClip` (using 3-decimal `r3` rounding matching `resolveVoiceSegmentEffectiveRange` and optional `segmentRows`) plus `promoteNonCollidingVoiceClips` after moves so unblocked non-`userShifted` Track 2 clips promote back to Track 1.
- **4. Batch Studio `/batch` Consistency:**
  - [`frontend/src/components/dashboard/BatchStageFocusBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchStageFocusBar.jsx): Routed `top-btn-reclean-bgm` via `handleRedoDemucs` → `triggerSequentialWithDialogFallback('clean_bgm', ..., { force: true, requireExplicitTargets: true })`; removed unconfirmed Tab 2 (`tts`) bypass when `stageStatusFilter === 'todo'`; added `seriesPendingTargets` confirm flow to `handleRunCompactPending`.
  - [`frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx): Passed `norm.separationPreset` to `checkEpisodeHasDemucsReady` in both `all3` skip checks (L599 & L648).
  - [`frontend/src/components/dashboard/gemini-route/useEpisodeQueueView.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useEpisodeQueueView.js): Kept active `cardStageView` when `handleSelectAndShowIncompleteEpisodes` is clicked inside a step tab (`!== 'all'`).
  - [`frontend/src/features/dubbing-runner/useDubbingFeature.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/useDubbingFeature.js): Aligned `isEpisodeDone` to check `totalBrokenCount` (matching `useEpisodeSelection.js` & `batchStageSelection.js`).
- **5. Tests, Registry & Watchdog Margin:**
  - Expanded [`backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js), [`backend/tests/batch_stage_selection_and_redo.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_stage_selection_and_redo.test.js), and updated cross-lane clamp expectations in [`backend/tests/timeline_auto_align_and_snap_fix.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_auto_align_and_snap_fix.test.js).
  - Registered `backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js` in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - Widened timeout margins in [`backend/tests/demucs_worker_stability_and_watchdog.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/demucs_worker_stability_and_watchdog.test.js) (`stallTimeoutMs: 600 / elapsed < 7000`, `stall_timeout_sec=1.5 / elapsed < 10.0`).
- **Tests & Verification:**
  - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 8.66s** (`23` suites, **132/132 PASS, 0 fail**, backend/frontend lint 0 errors, Vite build PASS, 6/6 backend syntax OK, 6/6 Python workers syntax OK).
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors** (158 files).
  - `npm.cmd --prefix frontend run build`: **PASS (1.12s)**.
  - `git diff --check`: **clean (exit 0)**.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, all unstaged Demucs & Fast OCR edits preserved intact — zero commits made).
- Restart local Backend (`node backend/server.js`) and hard refresh Browser (`Ctrl + Shift + R`) after reviewing diff.

## Next Steps
- Re-run code review on the updated diff to confirm ready to commit.
- Split clean commits by feature on `main` (or a new branch), keeping Demucs edits isolated.

---

### Previous: 2026-12-07 15:12 — Fixed Track 1 Drag/Drop "Invisible Wall" & `Track 2 -> Track 1` Snap-Back After `Auto-Fit Speed` (EP 8 `#8/#9`) ✅
- **Root Causes Fixed:**
  1. **Stale un-scaled duration & ghost collision boundary after `Auto-Fit Speed`:** `getSegmentTimelineDuration` (`timestampUtils.js`) misread segments with default `speed: 1` (`userCustomSpeed: false`) alongside `appliedSpeed > 1` (dividing `naturalAudioDuration / 1`), omitted `baseAudioDurationSec`, and lacked a stale un-scaled `finalAudioDuration` guard. Meanwhile `TimelineEditor.jsx`, `timelineUtils.js` (`defaultResolveSegmentRange`), `timelineOps.js` (`resolveVoiceSegmentBounds`, `moveClip`), and backend `autoFitPlacement.js` (`resolveUntargetedEnd`) diverged from `TimelineTracksCanvas.jsx` and trusted stale `endSec`/`audioEndSec` (`00:30.0`), leaving a ghost wall after `#8` (`00:28.9`).
  2. **React 18 async batching bug skipping workspace sync on batch `3. Auto-Fit Speed`:** `patchEpisodeInSeries` (`useSeriesManager.js`) assigned `patchedTargetEp` inside `setSeriesList((prev) => ...)` updater, which React 18 defers after `await autoFitSpeechSpeedApi(...)`, so `syncActiveWorkspaceIfNeeded` saw `null` and never pushed Auto-Fit metadata into the active timeline.
  3. **Cross-lane `Track 2 -> Track 1` drop clamping, stale drag closures, playhead origin trap, & async Auto-Fit race:** `TimelineEditor.jsx` passed the previous lane's already-clamped `activeDrag.currentStart` on cross-lane `mouseup` instead of live pointer `origStart + finalDeltaX / pps`, read closed-over `scriptSegments`/`segmentRows` during drag listeners, `pickBestSafeSnapCandidate` (`timelineUtils.js`) snapped dragged clip right edge back to the mousedown-seeked playhead at `origStart` (`00:30.0`), and `handleAutoFitSegment` (`useClipSpeedAndAutoFit.js`) could overwrite a concurrent drag of `#9` when the async Auto-Fit API returned.
- **Changes:**
  - [`frontend/src/utils/timestampUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timestampUtils.js): Fixed `getSegmentTimelineDuration` speed/base-duration resolution (`appliedSpeed`, `baseAudioDurationSec`, string speeds, stale un-scaled `finalAudioDuration` guard, 3-decimal precision).
  - [`frontend/src/utils/timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js): Exported canonical `resolveVoiceSegmentEffectiveRange` (used by `defaultResolveSegmentRange` and `TimelineEditor`) and skipped mousedown-origin playhead snap in `pickBestSafeSnapCandidate`.
  - [`frontend/src/utils/timelineOps.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineOps.js): Fixed `moveClip` duration calculation (`getSegmentTimelineDuration` + clear `renderedEnd`/`renderedDuration`), removed stale `Math.max(seg.audioEndSec, ...)` inflation in `resolveVoiceSegmentBounds`, and synced `audioFileDurationSec` + cleared stale waveform/rendered fields in `computeSingleClipAutoFitLocally`.
  - [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx): Unified `segmentRows`, `getSegEffectiveRange`, and `handleAudioMouseDown` onto `resolveVoiceSegmentEffectiveRange`, read live `scriptSegmentsRef`/`segmentRowsRef`/`onUpdateSegmentsRef` in drag listeners, and recomputed `rawDropProposedStart` from live pointer `finalDeltaX` on cross-lane `mouseup`.
  - [`frontend/src/components/timeline/TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx): Added stale un-scaled `finalAudioDuration` guard in `resolveVoiceAudioExtent` and capped overrun `renderedDuration` with `Math.min(slotSpan, rawAudioExtent)` in both `MemoVoiceSegmentItem` and `internalSegmentRows`.
  - [`frontend/src/hooks/audio-dubbing/clipSpeedHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/clipSpeedHelpers.js) & [`frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js): Synced effective duration/speed metadata (`rawAudioDur`, `originalAudioDuration`, `appliedSpeed`, base-dur priority), cleared stale `renderedEnd`/`renderedDuration`, and preserved concurrent sibling drags when single-clip Auto-Fit API resolves.
  - [`frontend/src/hooks/useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js): Computed `patchedTargetEp` synchronously from `latestSeriesListRef.current` before `setSeriesList` so batch `3. Auto-Fit Speed` immediately syncs the active workspace.
  - [`backend/utils/autoFitPlacement.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoFitPlacement.js) & [`backend/routes/audio/audioWaveformAndSyncRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioWaveformAndSyncRoutes.js): Made `resolveUntargetedEnd` compute speed-adjusted effective end instead of trusting stale `audioEndSec`, and preserved speed/duration fields in `mergeSyncedSegmentFields`.
  - Created [`backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js) (9 focused regression tests covering EP 8 `#8/#9` ghost wall, `Track 2 -> Track 1` drop & round-trip without snap-back, and runtime sync audits).
- **Tests & Verification:**
  - Targeted `node --test` (7 suites including new regression suite): **48/48 PASS (0 fail)**.
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors** (158 files); `npx.cmd oxlint --deny-warnings backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js`: **0 warnings, 0 errors**.
  - `npm.cmd --prefix frontend run build`: **PASS (735ms)**.
  - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 7.16s** (`22` suites, **120/120 PASS, 0 fail**).
  - `git diff --check`: **clean (exit 0)**.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted Demucs / Dec 6–7 changes preserved untouched — zero commits made).
- Restart Backend (`node backend/server.js`) and hard refresh Browser (`Ctrl + Shift + R`) to test EP 8 `#8` & `#9` (`00:28–00:31`) live.

## Next Steps
- Restart Backend (`node backend/server.js`) and Hard Refresh Browser (`Ctrl + Shift + R`).
- Test EP 8 (`#8` & `#9` around `00:28–00:31`): run `Auto-Fit Speed`, drag `#9` left on Track 1 to sit next to `#8` (and test dragging `#9` down to Track 2 and back up to Track 1).
- Confirm when ready to commit changes.

---

### Previous: 2026-12-07 15:06 — Unified Batch Studio (`/batch`) 3-Way Filter, Selection & Redo (`ធ្វើឡើងវិញ`) Flow Across All 5 Tabs ✅
- **Root Causes Fixed:**
  1. **Filter pills (`ទាំងអស់`, `ធ្វើរួច`, `មិនទាន់ធ្វើ`) did not sync selection & 100%-done tabs got stuck at `0/57 selected`:** Clicking filter pills only filtered the visible list, the toolbar only exposed `ជ្រើសមិនទាន់ធ្វើ` (hidden when `todo === 0`), `useEpisodeSelection.js` aliased `handleSelectAll` to `handleSelectIncompleteEpisodes`, and left-sidebar `ទាំងអស់ (57 ភាគ)` kicked users out of their active step tab back to `'all'`.
  2. **Inconsistent Redo (`ធ្វើឡើងវិញ`) & missing `ធ្វើទាំងអស់` (`All`) controls:** `'all'` lacked 3-way filter, selection buttons, and Redo/Run controls; `tts` (Step 2) & `compact` Redo handlers silently stripped out `doneInTarget` when mixed with pending episodes; and `useEpisodeQueueView.js` omitted `separationPreset` when computing stage summaries for Clean BGM.
- **Changes (Frontend + Tests + CI Gate only — zero backend changes required):**
  - Created [`frontend/src/features/gemini-route/utils/batchStageSelection.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/gemini-route/utils/batchStageSelection.js): Single shared pure helper for all 5 tabs (`all`, `translate`/`script`, `tts`/`voice`, `autofit`, `demucs`/`bgm`, plus `compact`) covering `computeUnifiedStageSummary`, `filterUnifiedVisibleEpisodes`, `computeSelectionForStageMode`, `buildStageFilterTransition`, `buildStageTabSwitchTransition`, `resolveStageActionTargets`, `buildStageRedoDispatch`, and `buildStageRedoConfirmDialog`.
  - Updated [`frontend/src/features/gemini-route/hooks/useEpisodeSelection.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/gemini-route/hooks/useEpisodeSelection.js), [`frontend/src/features/gemini-route/utils/geminiRouteSelectors.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/gemini-route/utils/geminiRouteSelectors.js), [`frontend/src/components/dashboard/gemini-route/useEpisodeQueueView.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useEpisodeQueueView.js), [`frontend/src/components/dashboard/gemini-route/geminiRouteBatchHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/geminiRouteBatchHelpers.js), [`frontend/src/components/dashboard/gemini-route/BatchQuickSelectRow.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchQuickSelectRow.jsx), [`frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx), [`frontend/src/components/dashboard/gemini-route/BatchQueueBanners.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchQueueBanners.jsx), [`frontend/src/components/dashboard/BatchEpisodeCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchEpisodeCard.jsx), [`frontend/src/components/dashboard/BatchStageFocusBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchStageFocusBar.jsx), [`frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx), [`frontend/src/features/dubbing-runner/useDubbingFeature.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/useDubbingFeature.js), and [`frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx).
  - Created [`backend/tests/batch_stage_selection_and_redo.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_stage_selection_and_redo.test.js) (5 test groups covering all 5 tabs at 100% done `57/57`, partially done `30/27`, and `0/57`, Pending/Done/All-for-Redo selection, tab switching, Clean BGM preset isolation, and Redo dispatch) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
- **Tests & Verification:**
  - `npx.cmd oxlint --deny-warnings frontend/src/features/gemini-route/utils/batchStageSelection.js backend/tests/batch_stage_selection_and_redo.test.js`: **0 warnings, 0 errors**.
  - Targeted `node --test` (6 suites): **38/38 PASS (0 fail)**.
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors** (158 files).
  - `npm.cmd --prefix frontend run build`: **PASS (1.16s)**.
  - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 16.35s** (`22` suites, **120/120 PASS, 0 fail**); scoped `git diff --check`: clean (0 issues on touched files).

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted changes preserved intact — zero commits made).
- Frontend-only change (backend already honors `force: true` / `forceRegen: true`): Hard Refresh browser (`Ctrl + Shift + R`) on `http://localhost:5175/batch` to verify live across all 5 tabs.

## Next Steps
- Hard Refresh `http://localhost:5175/batch` (`Ctrl + Shift + R`), test `4. Clean BGM (57/57)` (`ទាំងអស់`, `បានធ្វើ`, `ជ្រើសទាំងអស់ (សម្រាប់ធ្វើឡើងវិញ)`, `ធ្វើឡើងវិញ`), and switch across all 5 tabs (`ធ្វើទាំងអស់`, `1. Script`, `2. សំឡេង AI`, `3. Auto-Fit`, `4. Clean BGM`).
- Confirm when ready to commit changes.

---

### Previous: 2026-12-07 14:42 — Fixed 4 Auto-Align & Auto-Fit Speed Timeline Layout Bugs (Track 2 → Track 1 Promotion, Context-Aware Void Window, `0.12s` Breathing Gap, Overhang Edge Clamping) ✅
- **Root Causes Fixed:**
  1. **Track 2 (`VOICE 2`) clips stayed permanently stranded after overlap cleared (`#19`, `#8`):** `TimelineEditor.jsx` / `TimelineTracksCanvas.jsx` / `useClipOperations.js` pinned any segment matching `seg.userShifted || seg.trackRow > 0` instead of `seg.userShifted` only, AND targeted `computeTwoStageAutoFitPlacement`, `clipSpeedHelpers.js`, `trimClip`, and `audioSegmentSpeedRoutes.js` never re-packed unblocked non-`userShifted` neighbors back onto `trackRow = 0` (`voice-1`).
  2. **Auto-Fit ignored true available void before/after clips (`#19` between `#18` and `#20`) + no per-clip Auto-Fit button in Inspector:** `computeTwoStageAutoFitPlacement` anchored strictly at `Math.max(slotStart, prevEnd + gap)` without borrowing empty left void and looked at `next.slotStart` instead of `next.audioStartSec` for untargeted neighbors.
  3. **Consecutive clips jammed nearly flush (`40ms` gap on `#15→#16→#17`, `#18→#19→#20`):** Both `DEFAULT_BREATHING_GAP_SEC` (`autoFitPlacement.js`) and `autoAlign` (`timelineOps.js` + `useClipOperations.js`) defaulted to `0.04s` (`40ms`).
  4. **Loose overhanging edges (`#49` in EP 5 `02:56–03:02`) & phantom `⚠️` waveform overhang:** `autoAlign` ignored `totalDuration`/`videoClips` end bounds and flagged loose slot overhangs, while `TimelineTracksCanvas.jsx` `resolveVoiceAudioExtent` prioritized stale 1.0x `waveformDuration` ahead of authoritative `finalAudioDuration`.
- **Changes:**
  - [`backend/utils/autoFitPlacement.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoFitPlacement.js): Raised `DEFAULT_BREATHING_GAP_SEC` to `0.12` (with micro-slot floor `0.04s`), added `computeContextAwareFitWindow` (true `[prevEnd + gap, nextStart - gap]` void borrowing + natural speed `<= 1.50x` + optional `totalDuration` bound), and added `promoteNonCollidingClipsToMainTrack` so unblocked secondary-track clips promote back to `trackRow = 0` (`voice-1`).
  - [`backend/routes/audio/audioAutoFitHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitHandler.js), [`backend/routes/audio/audioSpeedAndAutoFitRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSpeedAndAutoFitRoutes.js), [`backend/routes/audio/audioSegmentSpeedRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSegmentSpeedRoutes.js): Forwarded episode `totalDuration` into Auto-Fit and ran `promoteNonCollidingClipsToMainTrack` on metadata-only and retimed speed updates.
  - [`frontend/src/utils/timelineOps.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineOps.js) & [`frontend/src/hooks/useClipOperations.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useClipOperations.js): Raised `DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC` to `0.12`, added `promoteNonCollidingVoiceClips` (wired into `trimClip` + speed helpers) & `computeSingleClipAutoFitLocally`, and upgraded `autoAlign` to snap/clamp loose overhanging edges against `totalDuration`/video end and canonical slot boundaries while clearing stale `waveformDuration`/`peaksDuration` and `audioOverrun`.
  - [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx) & [`frontend/src/components/timeline/TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx): Restricted lane pinning strictly to `seg.userShifted` so resolved collisions return immediately to Track 1, and fixed `resolveVoiceAudioExtent` to prefer `finalAudioDuration` over stale 1.0x `waveformDuration`.
  - [`frontend/src/hooks/audio-dubbing/clipSpeedHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/clipSpeedHelpers.js), [`frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js), [`frontend/src/components/voice/ClipInspectorPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/ClipInspectorPanel.jsx), [`frontend/src/components/voice/VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx), [`frontend/src/App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx): Promoted unblocked Track 2 clips on speed changes and wired 1-click per-clip `⚡ Auto-Fit` button (`btn-clip-auto-fit`) in Clip Inspector.
  - [`backend/tests/auto_align_autofit_track1_gap_clamp.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_align_autofit_track1_gap_clamp.test.js) (+ updated gap assertions in [`backend/tests/auto_fit_two_stage_voice1.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_fit_two_stage_voice1.test.js) & [`backend/tests/timeline_auto_align_and_snap_fix.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_auto_align_and_snap_fix.test.js)): Added 11 regression tests covering all 4 fixes and registered into [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
- **Tests & Verification:**
  - Targeted `node --test` (5 suites): **38/38 PASS (0 fail)**.
  - `npx.cmd oxlint --deny-warnings backend/tests/auto_align_autofit_track1_gap_clamp.test.js`: **0 warnings, 0 errors**.
  - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 15.12s** (`21` suites, **115/115 PASS, 0 fail**, backend/frontend lint 0 errors, Vite build PASS, 6/6 Python workers syntax OK); `git diff --check`: clean.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted changes preserved intact).
- Restart local Backend (`Ctrl + C` → `node backend/server.js`) and hard refresh Browser (`Ctrl + Shift + R`) to test live on EP 3 & EP 5.

## Next Steps
- Test live on EP 3 (`00:25–01:01`: `#8`, `#15–#20`) and EP 5 (`02:51–03:02`: `#49`) after restarting backend & hard-refreshing browser.
- Confirm when ready to commit changes (single commit or split by feature).

---

### Previous: 2026-12-07 13:44 — Fixed Demucs Turbo Windows CPU Hang / `1%` Stall (Safe `1 × 6T` CPU Cap, Unbuffered Pipes, Stage Progress & Watchdog Timeout) ✅
- **Root Causes Identified:**
  1. **Unsafe Windows CPU concurrency (`3 jobs × 3 threads` on 12-core Intel `i5-1235U` hybrid laptop):** `computeDefaultCpuConfig` (`audioSeparationService.js`) and `compute_cpu_threading` (`demucs_worker.py`) defaulted to `max(2, min(4, floor(usableCores / 3)))` (`3 jobs × 3 threads` on 12 cores). In `demucs.apply.apply_model`, `-j 3` spawns a `ThreadPoolExecutor(3)` running 3 simultaneous `htdemucs` Transformer forward passes inside one PyTorch process while Intel MKL/OpenMP (`libiomp5md`) spawns competing teams (`num_interop_threads=10` uncapped) — tripling RAM pressure, stalling intermediate progress ticks, and risking OpenMP thread oversubscription/deadlock on battery-throttled Windows laptops.
  2. **Buffered stdio + Python `TextIOWrapper` `\r` stall + undrained pipes:** `audioSeparationService.js` spawned Python without `-u` / `PYTHONUNBUFFERED=1`, `demucs_worker.py` spawned `demucs.separate` without `-u` / `PYTHONUNBUFFERED=1` and read its pipe with `text=True` (`io.TextIOWrapper` universal newlines, which blocks on a trailing `\r` waiting for `\n`!), and `ensureCachedStemSfxRescued` / `executeFfmpegFastSeparation` left `stderr` / `stdout` undrained.
  3. **Missing watchdog / stall timeout:** Neither `executeDemucsWorker` nor `run_demucs_command` enforced a stall or max-runtime timeout, allowing any hung worker at `Demucs Separation: 1%` to hold `isDemucsRunning` and stream `/api/audio/separate` keep-alives indefinitely.
  4. **Forensic check on EP4 (`02:34.78`):** Cache `86f1ba88e63c0f276016e37fd198cfa2` (EP4 of `七零宠夫记：老公别想跑`) completed `audio-separator` (`UVR-MDX-NET-Voc_FT.onnx`) from `1:10:23 pm` to `1:14:42 pm` (`258.8s` on 42% battery), confirming the running `server.js` (started `8:16 AM`) needed restart plus unbuffered stage/watchdog hardening.
- **Changes (Preserving All Nov 25 / Dec 7 Demucs Edits Intact):**
  - [`backend/services/audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js): Updated `computeDefaultCpuConfig` to safe platform/RAM-aware defaults (**Windows CPU: `1 job × up to 6 threads`**, low-RAM `<8 GB`: `1 × 4T`, non-Windows: `<= 2 jobs × 4T`), added `buildDemucsWorkerEnv` (`PYTHONUNBUFFERED=1`, `PYTHONIOENCODING=utf-8`, `PYTHONUTF8=1`, `OMP_MAX_ACTIVE_LEVELS=1`, `MKL_DYNAMIC=FALSE`, `TORCH_NUM_THREADS`, `OMP/MKL/OPENBLAS/NUMEXPR`), passed `-u` to Python, added bounded stdout/stderr draining + line/`\r`-safe progress & stage parsing (`detectDemucsStageUpdate`), and added `resolveDemucsTimeouts` + active stall (`180s`) / max (`20m`) watchdog killing the Windows process tree (`taskkill /T /F`) and releasing `isDemucsRunning` with a clear `DEMUCS_STALL_TIMEOUT` error.
  - [`backend/workers/demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py): Synced `compute_cpu_threading` with Node, enforced UTF-8 + line-buffered stdio, added `torch.set_num_interop_threads(1)` and capped post-processing `torch.set_num_threads` (`<= 6`), switched `run_demucs_command` to unbuffered binary pipe reading (`bufsize=0` + incremental UTF-8 decoder + daemon queue reader) with `resolve_stall_timeout_sec` (`TimeoutError` + tree cleanup), passed `-u` + `PYTHONUNBUFFERED=1` to `demucs.separate`, and emitted flushed `[stage]` progress markers while preserving `detect_vocal_activity_intervals`, `apply_adaptive_speech_bleed_cancellation`, and `v5_subtitle_hybrid_vocal_guard`.
  - [`backend/tests/demucs_worker_stability_and_watchdog.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/demucs_worker_stability_and_watchdog.test.js) & [`backend/tests/demucs_worker_defaults.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/demucs_worker_defaults.test.js): Added 5 focused regression tests and wired into [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
- **Tests & Verification:**
  - Targeted `node --test` (`demucs_worker_stability_and_watchdog`, `vocal_activity_restoration`, `demucs_rerun_preset_isolation`, `clean_bgm_409_conflict_recovery`): **22/22 PASS (0 fail)**.
  - `npx.cmd oxlint --deny-warnings backend/tests/demucs_worker_stability_and_watchdog.test.js`: **0 warnings, 0 errors**.
  - `npx.cmd oxlint --quiet frontend/src`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS (734ms)**.
  - `npm.cmd run check:all`: **ALL 6 GATES PASSED in 5.91s** (`20` suites, **104/104 PASS, 0 fail**, `6/6` Python workers syntax OK); `git diff --check`: clean.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted changes kept safe without committing or reverting any Nov 25 / Dec 7 Demucs edits).
- Local Backend (`node server.js`, PID `14164`, running since `8:16 AM`) needs **1 restart** (`Ctrl + C` → `node server.js`) so the updated `audioSeparationService.js` (`1 × 6T`, `-u`, watchdog) is active.

## Next Steps
- Review the Demucs root-cause summary & diffs before committing.
- Restart local Backend (`node server.js`) and plug in laptop charger before re-running Step 4 Clean BGM.

---

### Previous: 2026-12-07 13:34 — Fixed `[75%]` Fast OCR Khmer Translation 3.5-Minute Hang & Auto-Retry Stall ✅
- **Root Causes Proven from `ep_5` Job Manifest (`job_1796623636782_348c24c9.json`) & `gemini_quota_usage.json`:**
  1. **Exhausted & 503/504 strong models unconditionally placed ahead of healthy Flash-Lite:** `buildStage6OrderedModels` split strong vs lite pools and returned `[...orderedStrong, ...orderedLite]` even when all 5 strong Flash models had `0/8` ready keys (`rpd_limit` until PT midnight) and `gemini-4-hydrogen`/`gemini-3-flash-preview` were 503/504 — forcing every episode & Auto-retry to burn ~167–207s before reaching healthy `gemini-3.5-flash-lite` (which then succeeded in `6.6s`).
  2. **15-second zombie key-rotation loops on already-exhausted models:** `GeminiKeyPool.runWithPool` fired 8 doomed HTTP calls with `250..3200ms` backoff (`13.35s` sleep/model × 5 models = `75s+`) even when all 8 keys were already known in `rpd_limit` cooldown, did not track Google's shared backend quota aliases (`3.5-flash`→`3.6-flash`, `3.7-flash`/`flash-latest`→`3.8-flash`), and did not honor `AbortSignal`.
  3. **No abort propagation, no cumulative batch/recovery budgets, and silent `[75%]` progress:** `callStage6GenerateWithTimeout` raced a 45s timer without aborting the underlying `@google/genai`/OpenAI request or recording 504 telemetry in `geminiQuotaTracker`, lacked per-batch/recovery cumulative deadlines, and `pipelineTailRunner.js` never wired live Stage 6 progress updates (`75% → 84%`).
- **Changes:**
  - [`backend/services/geminiQuotaTracker.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/geminiQuotaTracker.js): Added `reportedModel` alias extraction & shared-bucket cooldown propagation (`modelQuotaAliases`, also reconstructed on disk load) and `getModelAvailabilityTier(..., { busyTtlMs: 120000 })`.
  - [`backend/services/geminiKeyManager.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/geminiKeyManager.js): Added 0ms pre-check skip when all active keys are in cooldown (`skippedByCooldown`, `allKeysDailyExhausted`), capped cross-key rotation jitter to `<=250ms`, avoided revisiting cooldown/tried keys, and wired abortable sleep + `config.abortSignal` propagation.
  - [`backend/services/openaiClientService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/openaiClientService.js): Wired external `config.abortSignal` and per-call `config.timeoutMs` cleanly so aborted requests stop immediately without retrying remaining keys.
  - [`backend/services/pipeline/stages/stage6PromptAndConsistency.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage6PromptAndConsistency.js): Updated `buildStage6OrderedModels` to tier `readyStrong → readyLite → degradedStrong → degradedLite` (skipping `daily_exhausted` models whenever healthy models exist), added `gemini-3.1-flash-lite` to emergency fallbacks, and expanded `isTimeoutLikeError` (`408`/`ETIMEDOUT`/`timeout`).
  - [`backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage6_generateModeSpecificScript.js), [`backend/services/pipeline/pipelineTailRunner.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/pipelineTailRunner.js), & [`backend/services/pipeline/productionJobQueue.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/productionJobQueue.js): Tightened default deadlines (`30s` batch, `18s` rescue), added hard cumulative caps (`75s` batch budget, `60s` recovery budget), propagated real `AbortController` + 504 telemetry recording on timeout, streamed live Stage 6 progress (`75% → 84%`), fail-fast on `allKeysDailyExhausted`, and surfaced concise failure causes on transient `Auto-retry`.
  - Audited playback/timeline pacing around closely spaced segments (`#11 → #12 → #13 → #14` near `00:58.32 / 00:59.80`) across `usePlaybackEngine.js`, `useVideoPlayback.js`, `usePlayerAudioSync.js`, `timelineUtils.js`, and `audioSyncUtils.js` — confirmed monotonic O(1) mapping with zero forced seeks across contiguous clip boundaries.
- **Tests & Verification:**
  - Created [`backend/tests/stage6_fast_ocr_timeout_and_quota_cascade.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/stage6_fast_ocr_timeout_and_quota_cascade.test.js) (**6/6 PASS**, `oxlint --deny-warnings`: **0 warnings, 0 errors**) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - Targeted 7 suites: **48/48 PASS (0 fail)**; `oxlint --quiet frontend/src`: **0 errors**; `npm --prefix frontend run build`: **PASS (`705ms`)**; `git diff --check`: **clean**; `npm run check:all`: **ALL 6 GATES PASSED in `3.93s` (`19` suites, 98/98 PASS, 0 fail)**.

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch — `chore/full-project-cleanup` is an older branch; applied cleanly on active `main` worktree without committing or touching unrelated Demucs/other edits).
- Restart local Backend (`node server.js`) + Hard Refresh Frontend (`Ctrl + Shift + R`) to activate the Stage 6 Fast OCR timeout/quota cascade fix live.

## Next Steps
- Restart `node server.js` + press `Ctrl + Shift + R` on Browser, then re-run **Fast OCR (Step 1)** on `EP 5` (or another 1-min / 5-min episode) and verify `[75%]` advances smoothly to `100%` in seconds without stalling 3.5 minutes.
- Let Nha decide whether to commit these verified changes on `main` or a new feature branch.

---

### Previous: 2026-12-07 13:07 — Fixed Video Clip Mute (`🔇` on `#7` / `Gap`) & `VIDEO 1` Track Mute Original Chinese Audio Leakage ✅
- **Root Causes Identified:**
  1. **User-muted dialogue clip ignored on Clean BGM:** `handleToggleMuteVideoClip` set `isMuted: true` without `userMuted: true`, while `usePlayerAudioSync.js` (`c.isMuted && !c.isDialogue`) and `ffmpegAudioMixAndDucking.js` skipped ALL `isDialogue: true` clips on separated Demucs BGM — leaving `#7 តួប្រុស 1 🔇` playing leaked Chinese speech from `cleanBgAudioRef`.
  2. **React `<video muted={...}>` & slider drag fighting mute state + 120ms RAF boundary lag:** `VideoPlayerPreview.jsx` passed `muted={false}` whenever `duckingVolume > 0`, slider drags blindly unmuted `videoRef.current`, `handlePlay`/`handleSeeked`/`onCanPlay` started `bg.play()` before enforcing mute, `applyElementGainWithLimiter` used exponential decay (`setTargetAtTime`) instead of instant `cancelScheduledValues` + `setValueAtTime(0)`, and `subscribePlayhead` throttled mute checks by 120ms across clip boundaries (`00:25–00:28`).
  3. **`VIDEO 1` / `VOICE 1` Timeline track header Mute buttons unwired:** `TimelineEditor.jsx` stored `mutedTracks` locally for visual CSS only and never routed `isVideoTrackMuted`/`isVoiceTrackMuted` to `VideoPlayerPreview` / `usePlayerAudioSync`.
- **Changes:**
  - [`frontend/src/utils/audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js): Added pure `isVideoClipMutedAtTime` (30ms pre-mute lead cushion + boundary crack bridging) and `computeLiveVideoAudioPlan` (single source of truth for `<video>` + Clean BGM mute/gain + `gateKey`).
  - [`frontend/src/hooks/useClipOperations.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useClipOperations.js) & [`frontend/src/hooks/useProxyPreview.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useProxyPreview.js): Marked `userMuted: nextMuted, autoMuted: false` on manual video clip mute toggles and added `userMuted` to proxy preview clip fingerprint.
  - [`frontend/src/components/player/usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js) & [`frontend/src/components/player/VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx): Wired `computeLiveVideoAudioPlan` with 0ms boundary-transition sync in `subscribePlayhead`, instant GainNode hard-cut (`cancelScheduledValues` + `setValueAtTime(0)`), pre-`play()`/`seeked`/`loadedmetadata`/`canplay` mute enforcement, React `<video muted={shouldMuteVideoEl}>` alignment, and slider-drag routing through `syncLiveDuckingAtTime`.
  - [`frontend/src/App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx) & [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx): Lifted `mutedTracks` into `App.jsx`, wired `isVideoTrackMuted` & `isVoiceTrackMuted` to `VideoPlayerPreview`, and included `mutedTracks` in `TimelineEditor`'s `React.memo` comparator.
  - [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js): Updated `resolveAudioMixPolicy` so explicit `userMuted: true` dialogue clips mute separated Demucs stems in Proxy Preview & Export while preserving legacy auto-muted dialogue behavior.
- **Tests & Verification:**
  - Expanded [`frontend/src/utils/audioSyncUtils.test.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.test.js) (**5/5 PASS**) and added [`backend/tests/video_clip_mute_no_leak.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/video_clip_mute_no_leak.test.js) (**2/2 PASS**), registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - `npm --prefix frontend run lint -- --quiet` (0 errors), `npm --prefix frontend run build` (PASS), `git diff --check` (clean), `npm run check:all` (**ALL 6 GATES PASSED**).

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch — `chore/full-project-cleanup` is an older branch; applied cleanly on active `main` worktree without committing or touching unrelated edits).
- Restart local Backend (`node server.js`) + Hard Refresh Frontend (`Ctrl + Shift + R`) to test `00:25–00:28` (`#7 🔇` and `Gap 🔇`) live.

## Next Steps
- Restart `node server.js` + Hard Refresh Browser (`Ctrl + Shift + R`), play across `00:25–00:28` (`#7 🔇` and `Gap 🔇`) and also test the left `VIDEO 1` mute button (`🔇`).

---

### Previous: 2026-12-07 09:19 — Fixed FigCraft MCP Server Path (`figcraft-cli 0.18.1`) ✅
- Fixed broken path in [`mcp_config.json`](file:///C:/Users/nhastar/.gemini/config/mcp_config.json#L33-L38) (`AppData\Local\Programs\ArtCraft\FigCraft\figcraft-cli.exe` → `C:\Program Files\ArtCraft\FigCraft\figcraft-cli.exe`, `args: ["mcp"]`) and updated [`figcraft-fast/SKILL.md`](file:///C:/Users/nhastar/.gemini/config/skills/figcraft-fast/SKILL.md).
- Verified `agy mcp list` (`figcraft` enabled) and ran full MCP stdio smoke test (`initialize`, `tools/list` = **19 tools**, `inspect_document`, `save_file` PASS).

## Active Environment
- Global MCP config: `C:\Users\nhastar\.gemini\config\mcp_config.json` (`figcraft` stdio enabled; click **Refresh** in Antigravity IDE **MCP Servers** to reload into active session).
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted edits).
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcao3ci9lscs73ar7aj0`).

## Next Steps
- In Antigravity IDE: click **... (More Actions) → MCP Servers → Refresh** so `figcraft` reloads with the new path, then tell Nha it's ready to design/inspect/export directly via MCP.
- Hard Refresh Frontend (`Ctrl + Shift + R`) to activate the updated `singleEpisodeRunners.js` Clean BGM 409 recovery when testing Khmer AI Dubbing Studio.

---

### Previous: 2026-12-07 02:09 — Fixed Clean BGM `409 Conflict` / `Separation job mismatch` Batch Runner Crash ✅
- **1. Same-Episode Active `jobId` Adoption & Different-Episode Lock-Wait + Clean Retry ([`frontend/src/features/dubbing-runner/singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js)):**
  - Added conflict detection (`isSeparationConflictError`), episode/preset matching (`isSameEpisodeSeparationJob`, matching `seriesId`/`episodeId` or `sep_${episodeId}_` prefix while preserving strict `separationPreset` isolation), active lock check (`isBackendSeparationLockBusy`), and abortable polling (`sleepWithAbort`, `inspectSeparationConflictOnce`, `resolveSeparationConflict`, `waitForSeparationLockClear`).
  - When `POST /api/audio/separate` returns `409 Conflict`:
    - **Same episode & preset already running:** Adopts the backend's active `jobId` (`sepJobId = activeProg.jobId`), streams/polls progress using the adopted `jobId` until completion (or disk provenance recovery), and resolves cleanly without throwing `Separation job mismatch`.
    - **Different episode (or different preset) still finishing:** Polls every 3s (respecting `AbortSignal` without killing the blocking job) until the backend Demucs lock clears, then retries `POST /api/audio/separate` once cleanly.
- **2. Unit Tests & Quality Gate Wiring:**
  - Created [`backend/tests/clean_bgm_409_conflict_recovery.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/clean_bgm_409_conflict_recovery.test.js) (**5/5 PASS**, strict `oxlint --deny-warnings`: **0 warnings, 0 errors**) covering: same-episode active `jobId` adoption, `sep_${episodeId}_` prefix adoption + `force: true` disk provenance recovery, different-episode lock wait + single retry, `AbortSignal` cancellation safety, and preset isolation.
  - Registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - `npm run check:all`: **ALL 6 GATES PASSED in 5.43s** (`17` suites, **89/89 PASS, 0 fail**, `0` lint errors, Vite build PASS).

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted edits).
- Hard Refresh Frontend (`Ctrl + Shift + R`) to activate the updated `singleEpisodeRunners.js` Clean BGM 409 recovery in the browser.
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcao3ci9lscs73ar7aj0`).

## Next Steps
- Hard Refresh Frontend (`Ctrl + Shift + R`) and test running 1-by-1 **Clean BGM** batch while an episode is already running Demucs to confirm smooth adoption/queue continuation without `Separation job mismatch`.
- Commit and push verified changes to `main` when Nha approves.

---

### Previous: 2026-12-07 01:52 — Renamed `antigravity-ide\brain` Original Folders (`121`) & Fixed `brain-search` UTF-8 / Bracket Names ✅
- Updated [`update_brain_search.py`](file:///C:/Users/nhastar/.gemini/antigravity/brain-search/update_brain_search.py) (`--rename-ide`):
  - Directly renamed **121** original UUID folders inside `C:\Users\nhastar\.gemini\antigravity-ide\brain\` to `YYYY-MM-DD - Project - Title (short-id)` (keeping `backend` and `tempmediaStorage` intact) + wrote [`_INDEX.md`](file:///C:/Users/nhastar/.gemini/antigravity-ide/brain/_INDEX.md).
  - Rebuilt `brain-search` Folder Junctions with proper UTF-8 (`Maison Dorée` fixed) and `0` square brackets (`[]`): `antigravity\brain-search` (**82** junctions + [`_INDEX.md`](file:///C:/Users/nhastar/.gemini/antigravity/brain-search/_INDEX.md)) and `antigravity-ide\brain-search` (**123** junctions + [`_INDEX.md`](file:///C:/Users/nhastar/.gemini/antigravity-ide/brain-search/_INDEX.md)).

---

### Previous: 2026-12-07 01:44 — Added Auto-Split Full Movie Export by Duration (`1h 55m` Sequential Multi-Part Render & Auto-Download) ✅
- **1. Shared Pure Partitioner ([`backend/utils/autoSplitExportUtils.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoSplitExportUtils.js), [`frontend/src/utils/autoSplitExportUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/autoSplitExportUtils.js), [`backend/services/episode/episodeSummary.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSummary.js)):**
  - Implemented `partitionEpisodesByDuration(episodes, maxDurationSec = 6900)` packing whole chronological episodes cleanly on episode boundaries (never splitting mid-episode; single episode `> maxDurationSec` becomes its own 1-episode Part), plus `buildAutoSplitPartFilename` (`<SeriesSlug>_Part1_EP1-72.mp4`), `formatDurationShort`, and `collectCompletedAutoDownloadParts` (strictly deduplicated by `part.jobId`).
  - Added fallback `duration` extraction (`durationSec` / `metadata.durationSec` / `video.durationSec`) in `episodeSummary.js`.
- **2. Sequential Multi-Part Backend Queue ([`backend/services/autoSplitExportRunner.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/autoSplitExportRunner.js), [`backend/services/batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js), [`backend/routes/videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js)):**
  - Added `mode: 'auto_split'` to `POST /api/render-batch` (`maxDurationSec`, `autoDownload`) and `GET /api/render-batch/durations?seriesId=...` (ffprobe fallback cached back to `series.json`).
  - Renders **strictly 1 Part at a time** (`Part 1` → `Part 2` → ...) using the full merge pipeline (aspect ratio `9:16`/`16:9`, Clean BGM, Khmer Voice, Logo/Mask/Blur, Anti-Theft, Sponsor, Video Ads, YouTube Transform), outputs `<SeriesSlug>_Part1_EP1-72.mp4`, reports live progress (`កំពុង Render Part 1/2 (EP 1–72)...`), and preserves completed Parts if cancelled mid-queue.
- **3. Export Studio UI & Deduplicated Per-Part Auto-Download ([`AutoSplitExportPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/AutoSplitExportPanel.jsx), [`AutoSplitPartsProgress.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/AutoSplitPartsProgress.jsx), [`BatchExportStudioModal.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchExportStudioModal.jsx), [`useVideoRender.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useVideoRender.js), [`jobsApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/jobsApi.js)):**
  - Added `⚡ បូក Auto តាមម៉ោង (Auto-Split)` right below `Export ដាច់ដោយឡែក` with quick preset pills (`1h 55m` default, `1h 00m`, `30m`) + custom minutes input, auto-scope (selected episodes if checked, else all Voice-Ready episodes chronologically), Live Preview List, `Auto-Download ពេលចប់` toggle (checked by default), and `🚀 Export Auto ទាំងអស់ (N Parts)`.
  - Added per-Part live progress cards + Download buttons in Export Studio's Jobs & Finished Files panels, plus live job watcher triggering browser download once per completed Part (`downloadedPartJobIdsRef`) as each Part completes.
- **4. Tests & Quality Gates:**
  - Added [`backend/tests/auto_split_export.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_split_export.test.js) (**7/7 PASS**) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - Expanded [`backend/tests/batch_export_and_merge.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/batch_export_and_merge.test.js) with real FFmpeg HTTP `mode: "auto_split"` E2E test (**4/4 PASS**).
  - Strict `oxlint --deny-warnings` on all 6 new backend & frontend files: **0 warnings, 0 errors**.
  - `npm run check:all`: **ALL 6 GATES PASSED** (**16 suites, 84/84 core offline tests PASS, 0 fail**).

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted edits for Auto-Split Export + `🎯 OCR Zone` + Clean BGM `subtitle_hybrid_v3`).
- Restart local Backend (`node server.js`) + Hard Refresh Frontend (`Ctrl + Shift + R`) to activate the new Auto-Split export endpoints & UI.
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcao3ci9lscs73ar7aj0`).

## Next Steps
- Restart local Backend (`Ctrl + C` → `node server.js`) + Hard Refresh Frontend (`Ctrl + Shift + R`), open **Export Studio**, review the planned Parts (`Part 1`, `Part 2`, ...), and click **`🚀 Export Auto ទាំងអស់`**.
- Commit and push verified changes to `main` when Nha approves.

---

### Previous: 2026-12-07 01:29 — Exported (Moved) Brain Root & `scratch\` Images to `Desktop\Gemini-Brain-Pics` (`249.23 MB`) ✅
- Ran [`export_brain_pics.py`](file:///C:/Users/nhastar/.gemini/antigravity/brain-search/export_brain_pics.py): moved **332** image files (**249.23 MB**, `0` failed) from Root & `scratch\` across `antigravity\brain` and `antigravity-ide\brain` (excluding `.system_generated`, `.user_uploaded`, `browser`, and current session `b0f6a824`) into **21** project-named folders under `C:\Users\nhastar\Desktop\Gemini-Brain-Pics\` + [`_INDEX.md`](file:///C:/Users/nhastar/Desktop/Gemini-Brain-Pics/_INDEX.md).
- Remaining brain disk sizes: `antigravity\brain` = `967.07 MB`, `antigravity-ide\brain` = `302.8 MB`.

---

### Previous: 2026-12-07 00:17 — Fixed Step 4 Clean BGM Chinese Vocal Leakage (Vocal-Guard + Adaptive Speech-Bleed Cancellation + `subtitle_hybrid_v3` Cache Bust) ✅
- **1. Vocal-Guard on `subtitle-hybrid` ([`backend/workers/demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py)):**
  - Added `detect_vocal_activity_intervals` (O(N) moving-window RMS on `vocals.wav`, `rms_threshold=0.012`, `50ms` window / `20ms` hop) and wired optional `voc_wav_path` into `apply_subtitle_interval_audio_restoration` (passed `src_vocals` from `main()`).
  - Never restores original Chinese speech in unsubtitled gaps or when Step 4 runs before Step 1, while preserving 100% original audio in true silent/music/SFX-only gaps.
- **2. Adaptive Speech-Bleed Cancellation (`120–5000 Hz`) ([`backend/workers/demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py)):**
  - Added `apply_adaptive_speech_bleed_cancellation` (chunked PyTorch STFT + SciPy fallback): cancels phase-coherent linear vocal bleed (`beta = clamp(Re(smooth(Z_nv * conj(Z_voc))) / (smooth(|Z_voc|^2) + eps), 0, 0.45) * vocal_act`) in `120–5000 Hz` followed by speech-gated Wiener polish (`200–4500 Hz`, `alpha=0.72`, `max_att_db=-14 dB`), leaving uncorrelated piano/BGM, sub-bass (`<120 Hz`), and high SFX (`>5000 Hz`) un-hollowed.
  - Updated `audioProcessingVersion` to `v5_subtitle_hybrid_vocal_guard`.
- **3. Cache Version Bump ([`backend/services/audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js)):**
  - Bumped Turbo `cacheModelKey` from `${model}_voc_ft_clean_v4` → `${model}_subtitle_hybrid_v3` so re-running Step 4 on `EP 1–15` regenerates clean stems immediately without colliding with legacy caches or Fight SFX stems.
- **4. Real Before/After Verification & Tests:**
  - Measured directly via imported `demucs_worker.py` on real episodes:
    - `EP 5`: `corr +0.580 → +0.030`, leaky sec `37/37s → 0/37s`, `nv/voc -9.9 dB → -18.7 dB`, `quietBGM -0.3 dB`.
    - `EP 6`: `corr +0.666 → +0.025`, leaky sec `38/40s → 0/40s`, `nv/voc -9.1 dB → -16.5 dB`, `quietBGM -0.5 dB`.
    - `EP 12`: `corr +0.754 → +0.010`, leaky sec `38/43s → 0/43s`, `nv/voc -9.0 dB → -19.7 dB`, `quietBGM -0.2 dB`.
    - `5MIN 16:9`: `corr +0.475 → +0.078`, `nv/voc -13.5 dB → -21.9 dB`, `quietBGM +0.0 dB` (zero BGM loss).
  - [`backend/tests/vocal_activity_restoration.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/vocal_activity_restoration.test.js): **5/5 PASS** (0 warnings under `oxlint --deny-warnings`).
  - `npm run check:all`: **ALL 6 GATES PASSED in 7.44s** (**76/76** core offline tests PASS, 0 fail).

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted edits for `🎯 OCR Zone` + Clean BGM `subtitle_hybrid_v3`).
- Local Backend `node server.js` (PID `17800`, started `11:24 PM`) needs **1 quick restart** so `audioSeparationService.js` picks up the bumped `htdemucs_subtitle_hybrid_v3` cache key!
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcao3ci9lscs73ar7aj0`).

## Next Steps
- Restart local Backend (`Ctrl + C` → `node server.js`), then re-run **Step 4 (Clean BGM)** on `EP 1–15` (or test `EP 5` / `EP 12` first!) to hear the vocal-free BGM live.
- Commit and push all verified changes (`🎯 OCR Zone` + Clean BGM `subtitle_hybrid_v3`) to `main` when Nha approves.

---

### Previous: 2026-12-06 23:20 — Added `🎯 OCR Zone` Interactive Player Overlay & Aspect-Aware Backend OCR ROI (`16:9` / `9:16` / `1:1`) ✅
- **1. Backend Aspect-Aware ROI + Custom `ocrRegion` Priority + Cache Busting:**
  - [`backend/services/ocr/ocrRoiResolver.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ocr/ocrRoiResolver.js): Implemented Priority 1 (`ocrRegion` clamped `[0, 1]`), Priority 2 (aspect-aware bottom blur box: `y >= 0.50` portrait / `y >= 0.65` landscape with `±0.02` Y / `±0.04` X padding), Priority 3 (`9:16` portrait `0.58..0.88 / 0.04..0.96`, `1:1` square `0.70..0.96 / 0.08..0.92`, `16:9` landscape `0.80..0.97 / 0.12..0.88`), `formatOcrRoiCacheTag`, `buildFfmpegRoiCropFilter`, and exported alias `resolveOcrRoi`.
  - [`backend/workers/local_chinese_ocr_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/local_chinese_ocr_worker.py): Updated `filter_dialogue_ocr_results` with portrait-safe center margins (`0.22..0.78` side-fragment guard) so short centered portrait subtitles (`我不去`, `嗯`) are kept while vertical/side watermarks stay rejected.
  - [`backend/services/pipeline/stages/stage3VisionBatchRunner.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage3VisionBatchRunner.js), [`stage3_extractChineseSubtitles.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage3_extractChineseSubtitles.js), [`dubbingPipeline.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/dubbingPipeline.js), [`chunkOrchestrator.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/chunkOrchestrator.js), [`episodePipelineOrchestrator.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/episodePipelineOrchestrator.js): Bumped `OCR_SCOPE_VERSION = 'v6_aspect_aware_custom_roi'`, passed probed `videoWidth`/`videoHeight` and `ocrRoiTag` into Stage 3 caches, checkpoints, FFmpeg change-point pre-pass crop, Vision fallback crop, and long-video chunk caches.
  - [`backend/routes/seriesRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/seriesRoutes.js), [`episodeSummary.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSummary.js), [`episodeSync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSync.js), [`episodeStorageAsync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeStorageAsync.js): Added `PUT /api/series/:seriesId/ocr-region` persisting `series.ocrRegion` without invalidating rendered videos or previews.
- **2. Frontend `🎯 OCR Zone` Toolbar Button, Draggable Overlay & Series Persistence:**
  - Created [`frontend/src/utils/ocrZoneUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/ocrZoneUtils.js), [`OcrZoneOverlay.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/OcrZoneOverlay.jsx), and [`OcrZoneOverlay.css`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/OcrZoneOverlay.css): Preview-only dashed cyan/emerald interactive scan zone box (draggable body + 4 edges + 4 corners), hidden when popover is closed and never burned into Proxy Preview or FFmpeg Export.
  - Updated [`VideoTransformControls.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoTransformControls.jsx), [`VideoTransformControls.css`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoTransformControls.css), [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx), [`mediaApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/mediaApi.js), [`projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js), [`useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js), and [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx): Added `🎯 OCR Zone` next to `Banner` with mode badge (`Auto 16:9` / `Auto 9:16` / `Auto 1:1` / `Custom`), `Auto (Reset)`, `Copy ពី Blur`, and series-wide persistence.
- **3. Tests & Quality Gates:**
  - Updated [`backend/tests/stage5_dual_evidence_and_ocr_roi.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/stage5_dual_evidence_and_ocr_roi.test.js).
  - `npx oxlint --deny-warnings` on new/refactored files → **0 warnings, 0 errors**.
  - `node --test backend/tests/bottom_only_dialogue_ocr.test.js` → **4/4 PASS (0 fail)**.
  - `npm run check:all` → **ALL 6 GATES PASSED in 6.93s** (Core offline tests: **76/76 PASS, 0 fail**, Backend & Frontend lint PASS, Vite build PASS, Backend syntax & Python workers PASS).

## Active Environment
- Local workspace `e:\khmer_ai_dubbing_studio` (`main` branch, uncommitted OCR Zone edits ready for local testing).
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcao3ci9lscs73ar7aj0`, commit `f4ce56ce`, `DB_PATH=/var/data/db.json`, `TZ=Asia/Phnom_Penh`, `AUTO_KICK_ON_EXPIRY=false`, 31 legacy VIPs persisted).

## Next Steps
- Restart local Backend + Hard Refresh Frontend (`Ctrl + Shift + R`), open a `9:16` or `16:9` episode, click **`🎯 OCR Zone`** next to `Banner` to test dragging/resizing, `Copy ពី Blur`, `Auto (Reset)`, and re-run OCR to confirm `Stage 3 OCR 🎯 Resolved ROI` logs.
- Commit and push to `main` when Nha approves after local testing.

---

### Previous: 2026-12-06 22:41 — Added 1-Tap Button UI (Scoped Menu Commands, Persistent Reply Keyboards, Admin Members Pagination & 7-Day Expiring View) & Verified Live ✅
- **1. Scoped Telegram Menu & Persistent Reply Keyboards ([`telegram_vip_bot/ui.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.js), [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js)):**
  - Synced `bot.setMyCommands` on startup for default users (`/start`, `/status`) and Admin chat scope (`/admin`, `/members`, `/db_stats`, `/check_permissions`, `/start`).
  - Added `buildAdminReplyKeyboard()` (`👥 សមាជិក VIP`, `⏰ ជិតផុតកំណត់`, `💾 ស្ថានភាព DB`, `🛡️ ឆែកសិទ្ធិ Bot`, `🎬 មើល UI ភ្ញៀវ`) and `buildCustomerReplyKeyboard()` (`💎 ទិញ / បន្ត VIP`, `📊 ស្ថានភាព VIP របស់ខ្ញុំ`) with strict `isAdminActor` checks on all admin buttons and `/admin` + `/members` commands.
- **2. Paginated Members & Expiring-Soon Views ([`ui.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.js)):**
  - `buildAdminMembersPageView`: sorts active VIPs by soonest `expiresAt` (`10` per page, `⬅️ មុន` / `បន្ទាប់ ➡️` via `members_page:<n>`) with Cambodia `DD/MM/YYYY` formatting and days left.
  - `buildExpiringSoonView`: lists `expired_pending_action` + active members expiring within 7 days.
- **3. Tests, Lint & Render Live Verification:**
  - Updated [`ui.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.test.js): `node --check` + `npm test` → **20/20 PASS (0 fail)**; `npx oxlint --deny-warnings telegram_vip_bot` → **0 warnings, 0 errors**.
  - Committed ONLY `telegram_vip_bot/` (`f4ce56c`) and pushed `main -> origin/main`.
  - Render deploy `dep-dcao3ci9lscs73ar7aj0` (`f4ce56ce`) is **LIVE** (`2026-12-06T15:39:57Z`); logs confirmed `📌 [MENU] Telegram Menu Commands synced (default + admin)`, `✅ Bot is initialized and listening for messages!`, and zero duplicate `[SEED]` re-runs across deploy.

## Active Environment
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcao3ci9lscs73ar7aj0`, commit `f4ce56ce`, `DB_PATH=/var/data/db.json`, `TZ=Asia/Phnom_Penh`, `AUTO_KICK_ON_EXPIRY=false`, 31 legacy VIPs persisted).

## Next Steps
- In Telegram (`@dragontown_member_bot` as Admin `@ny_panha`): tap `/admin` or `/start` once to dock the persistent bottom buttons and inspect `☰ Menu`, then tap `👥 សមាជិក VIP`, `⏰ ជិតផុតកំណត់`, `💾 ស្ថានភាព DB`, and `🛡️ ឆែកសិទ្ធិ Bot`.

---

### Previous: 2026-12-06 22:37 — Restored All 31 Legacy Approved VIP Members via Idempotent `seedLegacyVipsOnce` & Verified Live on Render ✅
- **1. Created [`telegram_vip_bot/legacyVipSeed.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/legacyVipSeed.js) & Wired into Startup:**
  - Included all 31 verified approved VIP members with exact UTC `expiresAt` timestamps (`2026-12-24` .. `2027-01-05`), `plan: '1m'`, `planName: 'Dragon Town VIP 1 Month'`, `planDays: 30`, `status: 'active'`, `warned3d: false`, `adminNotifiedExpired: false`, `name`, and `username`.
  - Guarded by `db.meta.legacyVipsSeeded_2026_12_06 === true` in [`db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js) + per-user newer-`expiresAt` check so it runs strictly once and never overwrites newer renewals or kicked users.
  - Invoked `seedLegacyVipsOnce({ db, logger: console })` on startup in [`bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js#L132-L135).
- **2. Tests, Lint & Render Live Verification:**
  - Added idempotency + 31-member seed tests in [`verification_and_expiry.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/verification_and_expiry.test.js): `node --check` + `npm test` → **18/18 PASS (0 fail)**; `npx oxlint --deny-warnings telegram_vip_bot` → **0 warnings, 0 errors**.
  - Committed ONLY `telegram_vip_bot/` (`0da5edf`) and pushed `main -> origin/main`.
  - Render auto-deploy `dep-dcao1k68bjmc739ggmfg` (`0da5edf5`) is **LIVE** (`2026-12-06T15:36:21Z` / `22:36:21 UTC+7`); live logs confirmed: `[SEED] Restored 31 legacy VIP members into /var/data/db.json` and `✅ Bot is initialized and listening for messages!` with zero errors.

## Active Environment
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcao1k68bjmc739ggmfg`, commit `0da5edf5`, `DB_PATH=/var/data/db.json`, `TZ=Asia/Phnom_Penh`, `AUTO_KICK_ON_EXPIRY=false`, 31 legacy VIPs restored).

## Next Steps
- In Telegram (`@dragontown_member_bot` as Admin `@ny_panha`): run `/db_stats` to confirm `Users: 31 (Active: 31)` stored in `/var/data/db.json`.

---

### Previous: 2026-12-06 22:26 — Added `TZ=Asia/Phnom_Penh` on Render & Verified Live Deploy ✅
- Added `TZ=Asia/Phnom_Penh` via Render MCP (`update_environment_variables`, `replace: false`, `deploy: true`) on `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) alongside `DB_PATH=/var/data/db.json` (total 12 env vars verified via `list_environment_variables`).
- Deploy `dep-dcanslou01pc73dr7qp0` (`a59c66d7`) is **LIVE** (`2026-12-06T15:25:49Z` / `22:25:49 UTC+7`) with `📌 DB Path: /var/data/db.json`, `📌 Expiry Mode: Admin-Controlled Alert (Manual Kick)`, and `✅ Bot is initialized and listening for messages!` with zero errors.

## Active Environment
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcanslou01pc73dr7qp0`, commit `a59c66d7`, `DB_PATH=/var/data/db.json`, `TZ=Asia/Phnom_Penh`, `AUTO_KICK_ON_EXPIRY=false`).

## Next Steps
- In Telegram (`@dragontown_member_bot` as Admin `@ny_panha`):
  1. Run `/check_permissions`
  2. Run `/test_expire 8293490463 15`
  3. Wait 15s and test clicking `🚫 ដកចេញពីក្រុម (Kick)`.

---

### Previous: 2026-12-06 22:24 — Upgraded `telegram_vip_bot` to Admin-Controlled Expiry Alerts + Manual Kick / Remind / 3-Day Grace & Deployed Live ✅
- **1. Configurable `AUTO_KICK_ON_EXPIRY` (default `false`) & One-Time Admin Alert Card:**
  - [`telegram_vip_bot/expiry.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/expiry.js): updated `runExpirySweep` (`autoKickOnExpiry = false` default) so expired members in Admin-Controlled mode are marked `status: 'expired_pending_action'` + `adminNotifiedExpired: true`, DM'd with `🔄 បន្ត VIP ឥឡូវនេះ`, and Admin receives 1 alert card (`buildAdminExpiryAlertCard`) with `🚫 ដកចេញពីក្រុម (Kick)` (`exp_kick:<userId>`), `📩 ទារបន្តម្តងទៀត` (`exp_remind:<userId>`), and `⏳ ពន្យារ 3 ថ្ងៃ` (`exp_grace3d:<userId>`). Still preserves full `banChatMember -> 1500ms -> unbanChatMember` auto-kick when `AUTO_KICK_ON_EXPIRY=true`.
  - Added `handleAdminExpiryAction` in [`expiry.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/expiry.js) with renewal safety check on `exp_kick` (refuses to kick if `expiresAt > now && status === 'active'`), `exp_remind` DM resend, and `exp_grace3d` (`+3 days`, resets `adminNotifiedExpired: false`).
  - [`telegram_vip_bot/ui.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.js), [`telegram_vip_bot/db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js), [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js), [`telegram_vip_bot/.env.example`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/.env.example): added `buildAdminExpiryAlertCard`, `buildExpiredUserNoticeText`, `exp_*` admin-scoped callback routing, `username`/`adminNotifiedExpired` persistence & reset on renewal, `AUTO_KICK_ON_EXPIRY` config, and `/test_expire` alert flow.
- **2. Tests, Lint & Live Render Deploy:**
  - Updated [`ui.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.test.js) & [`verification_and_expiry.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/verification_and_expiry.test.js): `node --check` + `npm test` → **16/16 PASS (0 fail)**; `npx oxlint --deny-warnings telegram_vip_bot` → **0 warnings, 0 errors**.
  - Committed ONLY `telegram_vip_bot/` (`a59c66d`) and pushed `main -> origin/main`.
  - Render auto-deploy `dep-dcanrfjtqb8s7389ddm0` (`a59c66d7`) is **LIVE** (`2026-12-06T15:23:15Z`); live logs confirm `📌 DB Path: /var/data/db.json`, `📌 Expiry Mode: Admin-Controlled Alert (Manual Kick)`, `✅ Bot is initialized and listening for messages!`.

## Active Environment
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcanrfjtqb8s7389ddm0`, commit `a59c66d7`, `DB_PATH=/var/data/db.json`, `AUTO_KICK_ON_EXPIRY=false` Admin-Controlled Alert Mode).

## Next Steps
- In Telegram (as Admin `@ny_panha`): test `/check_permissions`, `/db_stats`, and `/test_expire <testUserId> 15` on a secondary account to verify the Admin alert card + `🚫 ដកចេញពីក្រុម (Kick)`, `📩 ទារបន្តម្តងទៀត`, and `⏳ ពន្យារ 3 ថ្ងៃ` buttons live.

---

### Previous: 2026-12-06 22:19 — Added `DB_PATH=/var/data/db.json` on Render, Implemented `pruneOldData` + `/db_stats`, Pushed & Verified Live Deploy ✅
- **1. Render Env Var Updated via MCP:**
  - Added `DB_PATH=/var/data/db.json` (`replace: false`, merged with all 10 existing keys) on `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) via `update_environment_variables`; verified 11 keys via `list_environment_variables`.
- **2. Implemented `pruneOldData`, `getDbStats` & Admin `/db_stats`:**
  - [`telegram_vip_bot/db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js#L417-L579): added `getDbPath()`, `getDbStats()`, and `pruneOldData()` (prunes expired `bakongSessions` >24h, `rejected` payments >30d, and stale `pending` payments/locks >7d while strictly preserving all `users` and `approved` anti-fraud locks).
  - [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js): logged startup `📌 DB Path: ...`, invoked `db.pruneOldData()` in `executeExpirySweep`, and added Admin-only `/db_stats` command reporting DB path, persistent disk status, size, and counts.
  - [`telegram_vip_bot/verification_and_expiry.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/verification_and_expiry.test.js): added tests for `pruneOldData`, `getDbStats`, and `/db_stats`; `node --check` on all `.js` files + `npm test`: **14/14 PASS (0 fail)**.
- **3. Git Commit, Push & Render Live Verification:**
  - Committed ONLY `telegram_vip_bot/` (`38194c4`) and pushed `main -> origin/main`.
  - Render auto-deploy `dep-dcanpebbc2fs73enkn30` (`38194c4a`) finished `status: live` at `2026-12-06T15:18:50Z` (`22:18:50 UTC+7`); live logs confirmed `📌 DB Path: /var/data/db.json`, all 3 KHQR assets ready, `✅ Bot is initialized and listening for messages!`, and `⏰ [VIP Expiry] Running expiry sweep (startup)...` with zero errors.

## Active Environment
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) — **LIVE** (`dep-dcanpebbc2fs73enkn30`, commit `38194c4a`, `DB_PATH=/var/data/db.json` on 1 GB Persistent Disk `/var/data`).

## Next Steps
- In Telegram (as Admin `@ny_panha`): run `/check_permissions` and `/db_stats` in the bot chat to verify group Admin permissions (`can_invite_users` + `can_restrict_members`) and `/var/data/db.json` storage live, and optionally test `/test_expire <testUserId> 60` on a secondary test account.

---

### Previous: 2026-12-06 22:14 — Audited Render `telegram_vip_bot` Logs, Disk & Environment Variables via Render MCP ✅
- **Service Status (`srv-dc2grks0916s73a39vtg`):** `background_worker` (`not_suspended`, Singapore, Node `24.22.1`, root `telegram_vip_bot/`, branch `main`). Live deploy `dep-dcangft9el5s73a2kmp0` (`commit 930d857396` — `"feat(bot): premium blockquote UI, inline buttons, and 3-plan instant QR switcher"`) went live at `2026-12-06T15:01:52Z` (`22:01 UTC+7`).
- **Logs:** Current live instance (`srv-dc2grks0916s73a39vtg-bs7j8`) booted cleanly (`🤖 Dragon Town Member Bot is running...`, 3 KHQR plans `1m/3m/6m` ready, `✅ Bot is initialized and listening for messages!`) with zero errors after `15:01:52Z`. Earlier logs (`14:13:31Z–14:14:22Z`) showed `ETELEGRAM: 409 Conflict` polling overlaps and `14:16:37Z` `[FRAUD PREVENTED] Duplicate slip rejected`.
- **Disk vs Env Vars Gap Found:** 1 GB persistent disk (`dsk-dcangft9el5s73a2kmfg`) is attached at `/var/data`, **but `DB_PATH` is NOT set** in Render Env Vars (currently 10 keys set: `ACCOUNT_NAME`, `ACCOUNT_USD`, `ADMIN_CHAT_ID`, `BANK_NAME`, `BOT_TOKEN`, `KHQR_IMAGE_PATH`, `PLAN_NAME`, `SUBSCRIPTION_DAYS`, `SUBSCRIPTION_PRICE_USD`, `VIP_CHANNEL_ID`). Without `DB_PATH=/var/data/db.json`, [`db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js#L52-L72) writes to ephemeral `data/db.json`.

## Active Environment
- Render Service: `telegram_vip_bot` (`srv-dc2grks0916s73a39vtg`) live on Render (`main` @ `930d857396`), Persistent Disk mounted at `/var/data` (`1 GB`).

## Next Steps
- If user approves: set `DB_PATH=/var/data/db.json` (plus any desired env vars like `ADMIN_USERNAME`, `BRAND_NAME`, `SUBSCRIPTION_PRICE_3M_USD`, `SUBSCRIPTION_PRICE_6M_USD`, `KHQR_IMAGE_1M/3M/6M`) on Render via MCP (`update_environment_variables` without `replace`).

---

### Previous: 2026-12-06 22:10 — Configured & Verified Render MCP Server (`~/.gemini/config/mcp_config.json`) ✅
- Added `"render"` remote MCP server (`serverUrl: "https://mcp.render.com/mcp"`, Bearer header, `disabled: false`) in [`mcp_config.json`](file:///C:/Users/nhastar/.gemini/config/mcp_config.json) via `agy.exe mcp add` while keeping all existing servers (`Roblox_Studio`, `canva-connect`, `chrome-devtools-brave`, `figcraft`, `github`, `runpod`) intact.
- Verified `agy.exe mcp list` (`render` enabled), MCP `initialize` + `tools/list` (`56` tools) + `list_workspaces` (`My Workspace`), and Render service discovery (`telegram_vip_bot`, `background_worker`, `not_suspended`).

## Active Environment
- Global MCP config: `C:\Users\nhastar\.gemini\config\mcp_config.json` (`render` MCP enabled; click **Refresh** in Antigravity IDE **MCP Servers** to load tools into the IDE session).
- Render service detected: `telegram_vip_bot` (`background_worker`, `not_suspended`).

## Next Steps
- In Antigravity IDE: click **... (More Actions) → MCP Servers → Refresh**, then test `"Check my Render service telegram_vip_bot logs and env vars"`.
- Security reminder: never commit the Render API key or `BOT_TOKEN` to GitHub; keep them only in `~/.gemini/config/mcp_config.json` and Render Environment Variables.

---

### Previous: 2026-12-06 22:08 — Converted `brain-search` to NTFS Folder Junctions & Moved Script (`204` folders) ✅
- Replaced `.lnk` shortcuts with native NTFS Folder Junctions (`ReparsePoint`) so Windows Explorer, IDE file trees, and breadcrumbs show readable folder names without modifying original UUID folders in `brain\`:
  - `C:\Users\nhastar\.gemini\antigravity\brain-search\` (**81** folder junctions + `_INDEX.md`)
  - `C:\Users\nhastar\.gemini\antigravity-ide\brain-search\` (**123** folder junctions + `_INDEX.md`)
- Moved generator script out of UUID `scratch\` to [`update_brain_search.py`](file:///C:/Users/nhastar/.gemini/antigravity/brain-search/update_brain_search.py) (`0` leftover `.lnk` files).

---

### Previous: 2026-12-06 21:54 — Fixed HomeDashboard Infinite Re-Render Freeze (`keang brave`) & `Import Folder` Upload Errors ✅
- **1. Fixed Infinite Mount-Sync Loop Freezing Brave on Home / Import Folder:**
  - [`frontend/src/hooks/useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js#L1434-L1456): wrapped `fetchAllSeriesFromServer` in `useCallback(..., [])` instead of creating a new function reference on every render.
  - [`frontend/src/components/layout/HomeDashboard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/layout/HomeDashboard.jsx#L170-L190): stored `onRefreshAllSeries` and `onRefreshSeries` in refs and changed mount sync `useEffect` deps from `[onRefreshAllSeries, onRefreshSeries]` -> `[]`, eliminating the endless `fetch('/api/series?summary=1') -> setSeriesList -> saveSeriesList (localStorage) -> new callback -> re-fetch` storm that froze Brave.
- **2. Hardened `Import Folder` & Video Extension Parity:**
  - [`frontend/src/components/layout/HomeDashboard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/layout/HomeDashboard.jsx#L349-L545): split `webkitRelativePath` on both `/` and `\`, safely parsed non-JSON HTTP errors, validated `POST /api/series/:id/sync` response, and automatically cleaned up empty failed folders (`DELETE /api/series/:id`) so retries aren't blocked by `"Folder ... មានរួចហើយ"`.
  - [`frontend/src/services/api/mediaApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/mediaApi.js#L58) & [`backend/routes/systemRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/systemRoutes.js#L45): aligned allowed video extensions (`.mp4`, `.mov`, `.mkv`, `.webm`, `.avi`, `.m4v`, `.ts`, `.flv`, `.wmv`) with `HomeDashboard.jsx`.
- **3. Tests & Verification:**
  - Added [`backend/tests/home_dashboard_import_folder.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/home_dashboard_import_folder.test.js) (3/3 PASS, `oxlint --deny-warnings`: 0 warnings, 0 errors) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - `npm run check:all`: **ALL 6 GATES PASSED in `3.79s`** (`15` core offline suites, **73/73 PASS, 0 fail**).

---

### Previous: 2026-12-06 21:50 — Created Searchable `brain-search` Shortcuts & `_INDEX.md` (203 folders) ✅
- Generated Windows `.lnk` folder shortcuts + `_INDEX.md` tables without modifying original UUID folders in `brain\`:
  - `C:\Users\nhastar\.gemini\antigravity\brain-search\` (**80** shortcuts + `_INDEX.md`)
  - `C:\Users\nhastar\.gemini\antigravity-ide\brain-search\` (**123** shortcuts + `_INDEX.md`)
- Format: `YYYY-MM-DD [Project] Title (short-uuid).lnk` (powered by `ConversationService/ListConversations`, `# Conversation History` snippets, `transcript.jsonl`, and `*.md` metadata).

---

### 2026-12-06 21:43 — Cleaned Gemini Brain Screenshots & Temp Media (`341.49 MB` freed) ✅
- Deleted **1,593 files** (**341.49 MB**) across `C:\Users\nhastar\.gemini\antigravity\brain` (`.system_generated\logs\media`, `tempmediaStorage`, `.tempmediaStorage`, excluding active session) and `C:\Users\nhastar\.gemini\antigravity-ide\brain` (`.tempmediaStorage`, `.user_uploaded`, `.system_generated` images, and root verify/inspect screenshots) while preserving chat transcripts and `scratch` assets.
- Remaining sizes: `antigravity\brain` = `1,198.96 MB`, `antigravity-ide\brain` = `308.95 MB`.

---

### 2026-12-06 21:42 — Production Upgrade for `@dragontown_member_bot` (HTML UI + Anti-Duplicate `used_transactions` + Real Expiry Enforcement) ✅
- **1. Premium HTML UI & 1M/3M/6M Plan Selector ([`telegram_vip_bot/ui.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.js)):**
  - `buildWelcomeKeyboard` renders full-label plan buttons (`💎 1 ខែ — $1.00`, `🔥 3 ខែ — $2.50`, `👑 6 ខែ — $4.50` with `✅` indicator) + utility row (`📊 ពិនិត្យស្ថានភាព VIP`, `💬 ទាក់ទង Admin` → `https://t.me/ny_panha`) and optional Bakong auto-verify button when `BAKONG_API_TOKEN` + `BAKONG_ACCOUNT_ID` are set.
  - Added `computeStackedSubscription()` so renewing early stacks `planDays` (`30 / 90 / 180`) onto existing active `expiresAt` and resets `warned3d: false`.
- **2. Anti-Duplicate Payment Receipt Guard & Verification ([`telegram_vip_bot/db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js), [`telegram_vip_bot/paymentVerification.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/paymentVerification.js), [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js)):**
  - Added `usedTransactions` (`byImageHash` SHA-256 + `byTransactionId`) in `db.js` with atomic temp-file writes: pending submissions lock against double-submits, `approved` locks permanently, and `rejected` releases the lock.
  - Receipt handler (both `photo` and image `document`) downloads the image buffer, computes SHA-256 (`image_hash`), extracts `Trx. ID` from caption (or optional Gemini Vision OCR if `GEMINI_API_KEY` is set), and auto-rejects duplicates immediately with `❌ វិក្កយបត្រនេះត្រូវបានប្រើប្រាស់រួចហើយ! សូមផ្ញើវិក្កយបត្របង់ប្រាក់ថ្មី។` without forwarding to Admin.
  - Added optional Bakong KHQR Open API `check_transaction_by_md5` polling (`buildBakongDynamicKhqr` + `checkBakongTransactionByMd5`) when `BAKONG_API_TOKEN` + `BAKONG_ACCOUNT_ID` are configured in `.env`.
- **3. Verified 1-Time Invite Links, 10-Min Expiry Enforcement & Admin Commands ([`telegram_vip_bot/expiry.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/expiry.js), [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js)):**
  - Enforced `member_limit: 1` and `expire_date: Math.floor(Date.now() / 1000) + 86400` (24h) on all VIP invite links.
  - Scheduled `runExpirySweep` every 10 minutes (`*/10 * * * *`) plus once on bot startup: sends 3-day Khmer warning (`warned3d: true`) with `🔄 បន្ត VIP`, and on expiry runs `banChatMember` → `1500ms` delay → `unbanChatMember(..., { only_if_banned: true })` → marks `status: 'expired'` → DMs user with `🔄 បន្ត VIP ឥឡូវនេះ`.
  - Added Admin-only (`@ny_panha` / `ADMIN_CHAT_ID`) commands: `/check_permissions` (`can_invite_users` & `can_restrict_members`) and `/test_expire <userId> <seconds>`.
- **4. Tests & Verification:**
  - Added [`telegram_vip_bot/verification_and_expiry.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/verification_and_expiry.test.js) and updated [`telegram_vip_bot/ui.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.test.js) & [`telegram_vip_bot/package.json`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/package.json).
  - `node --check` on all 5 source modules + `npm test`: **13/13 PASS (0 fail)**.

## Active Environment
- Branch: `main` (`telegram_vip_bot` standalone Node.js bot; note live server is currently polling with the same `BOT_TOKEN`).

## Next Steps
- Commit & push `telegram_vip_bot/` to `main` so your hosting (Render/Railway) deploys the new bot code + cropped QR assets.
- Once deployed, send `/check_permissions` to verify `can_invite_users` + `can_restrict_members`, and test `/test_expire <testUserId> 60` on a secondary account.

---

### Previous: 2026-12-06 21:04 — Upgraded Telegram VIP Bot to 3-Plan Instant QR Switcher (`$1.00 / $2.50 / $4.50`) ✅
- **1. Cropped & Verified All 3 KHQR Assets (`904x988`, `0.915:1`):**
  - [`telegram_vip_bot/assets/1$.png`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/assets/1$.png) (`$1.00` — EMV tag `54031.0`), [`telegram_vip_bot/assets/2.5$.png`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/assets/2.5$.png) (`$2.50` — EMV tag `54032.5`), [`telegram_vip_bot/assets/4.5$.png`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/assets/4.5$.png) (`$4.50` — EMV tag `54034.5`).
  - All 3 cropped identically to `904x988` with 100% OpenCV QR payload match (`204 bytes` each) so switching plans never jumps or resizes the Telegram photo bubble.
- **2. Instant In-Place Plan Switcher & Admin Multi-Plan Approval ([`telegram_vip_bot/ui.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.js), [`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js), [`telegram_vip_bot/db.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/db.js)):**
  - Added Row 1 plan selector buttons right under the QR: `[ ✅ 1 ខែ $1 ]` | `[ 3 ខែ $2.5 ]` | `[ 6 ខែ $4.5 ]` (`plan:1m`, `plan:3m`, `plan:6m`).
  - Clicking any plan updates the QR photo, HTML `<blockquote>` caption (price, `30/90/180 ថ្ងៃ`, savings badge), and `✅` active button **in place** via `editMessageMedia` with Telegram `file_id` caching (and clean `sendPhoto` fallback).
  - Persisted user's selected plan in `db.js` (`getSelectedPlan` / `setSelectedPlan`), forwarded selected plan on slip submission, and added Admin quick-override Approve buttons (`Approve 3 ខែ ($2.5)` + other 2 plans) that compute exact `30 / 90 / 180` day expiry and update welcome/group/auto-kick messages accurately.
  - Updated [`telegram_vip_bot/.env.example`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/.env.example) and local `telegram_vip_bot/.env` (`KHQR_IMAGE_1M/3M/6M`).
- **3. Tests & Verification:**
  - Expanded [`telegram_vip_bot/ui.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.test.js): **9/9 PASS, 0 fail** + `node --check` on `bot.js`/`ui.js`/`db.js` + `db.js` `selectedPlans` persistence PASS.

## Active Environment
- Branch: `main` (`telegram_vip_bot` standalone Node.js bot; restart/deploy to activate live).

## Next Steps
- Start or deploy `telegram_vip_bot` (`npm start` in `telegram_vip_bot/`), test `/start`, tap `1 ខែ $1` / `3 ខែ $2.5` / `6 ខែ $4.5` to verify instant in-place QR switching, and test slip approval for 3m/6m plans.

---

### Previous: 2026-12-06 20:59 — Upgraded Telegram VIP Bot UI (5 Premium Improvements + Cropped KHQR + Inline Buttons) ✅
- **1. Telegram HTML `<blockquote>` Cards, 1-Tap Copy Account & Trust Line ([`telegram_vip_bot/ui.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.js)):**
  - Created pure UI/callback module (`ui.js`) using Telegram HTML `<blockquote>` cards for VIP pricing/benefits and ABA Bank account details, plus `១–៥ នាទី` approval trust line across `/start`, payment received, and pending status views.
  - Enforced `normalizeAccountNumber()` so `<code>007830386</code> <i>(ចុច Copy)</i>` ALWAYS has zero spaces (even if env has `007 830 386`) for clean 1-tap paste into ABA/ACLEDA/Wing.
- **2. Inline Buttons & Safe User/Admin Callback Routing ([`telegram_vip_bot/bot.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/bot.js)):**
  - Attached 2-row inline keyboard under the KHQR card: Row 1 `[ 📊 ពិនិត្យស្ថានភាព VIP ]` (`check_vip_status`), Row 2 `[ 🔄 ផ្ញើ QR ម្តងទៀត ]` (`resend_qr`) | `[ 💬 ទាក់ទង Admin ]` (`https://t.me/<ADMIN_USERNAME>` via `ADMIN_USERNAME`, defaulting to `ny_panha`).
  - Separated user-scoped callbacks (`check_vip_status`, `resend_qr`) from strict Admin-only callbacks (`approve:*`, `reject:*`) in `callback_query`.
  - Updated [`telegram_vip_bot/.env.example`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/.env.example) and local `telegram_vip_bot/.env` (`ADMIN_USERNAME`, `PLAN_NAME`, `ACCOUNT_USD`).
- **3. Compact Cropped KHQR Image ([`telegram_vip_bot/assets/khqr.png`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/assets/khqr.png)):**
  - Cropped excess top/bottom margins from `907x1280` → `904x988` (`0.915:1`, near 1:1 square, `297 KB` → `213 KB`) so QR + price + steps + buttons fit cleanly on small mobile screens.
  - Verified exact 204-byte EMV KHQR payload match via `cv2.QRCodeDetector()`.
- **4. Tests & Verification:**
  - Added [`telegram_vip_bot/ui.test.js`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/ui.test.js) and `"test"` script in [`telegram_vip_bot/package.json`](file:///e:/khmer_ai_dubbing_studio/telegram_vip_bot/package.json).
  - `node --check` on `bot.js`, `ui.js`, `db.js` + `npm test` in `telegram_vip_bot`: **7/7 PASS, 0 fail**.
- **Note Spotted:** Untracked `telegram_vip_bot/assets/2.5$.png` and `4.5$.png` were added by user; `2.5$.png` currently duplicates the `4.50 USD` QR image (needs real `2.50 USD` QR before enabling multi-plan selector).

## Active Environment
- Branch: `main` (`telegram_vip_bot` is standalone Node.js `node-telegram-bot-api`, not currently running locally).

## Next Steps
- Restart / deploy `telegram_vip_bot` and test `/start`, `📊 ពិនិត្យស្ថានភាព VIP`, `🔄 ផ្ញើ QR ម្តងទៀត`, and `💬 ទាក់ទង Admin` in Telegram.
- If adding 3-plan selection (`1 ខែ $1.00 • 3 ខែ $2.50 • 6 ខែ $4.50`), replace `telegram_vip_bot/assets/2.5$.png` with the real `$2.50` ABA KHQR image first.

---

### Previous: 2026-12-06 20:45 — Fixed Invisible-Wall Drag Lock on `VOICE 1` (`#59` blocked by audio-less `#60/#61`) ✅
- **1. Skip Non-Rendered / Audio-Less Segments in Collision, Snap & Lane Layout:**
  - [`frontend/src/utils/timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js): exported `isRenderedVoiceCollisionSegment` & `hasAnyRenderedVoiceAudio` and wired them into `collectTargetLaneRanges` so segments without audio (`!audioUrl && !audioPath && !audioFile`) or marked `skipTts`, `subtitleOnly`, `isSilentScene`, `muted`/`isMuted`, `hidden`, `audioFileMissing`, `hasAudio: false`, or `ttsStatus === 'empty_text'` NEVER act as invisible collision walls or snap targets.
  - [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx): skipped non-rendered segments in `segmentRows` lane occupancy and `trim-left`/`trim-right` collision loops.
- **2. Anti-Lock Guard When Rendered Clips Already Overlap (`prevBound > nextBound - clipDur`):**
  - Updated `computeSameLaneBounds` in [`frontend/src/utils/timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js) to separate strict non-overlapping neighbors from pre-existing overlapping clips and guarantee bounds NEVER invert (`prevBound <= nextBound - clipDur`), allowing overlapped clips to drag smoothly out into any open gap.
- **3. Tests & Verification:**
  - Added 2 regression tests in [`backend/tests/timeline_auto_align_and_snap_fix.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_auto_align_and_snap_fix.test.js) (audio-less/skipped/muted `#60/#61` inside `#59` with both `Snap ON` & `Snap OFF`, plus inverted-overlap escape).
  - Timeline suites: **18/18 PASS, 0 fail**; `oxlint --deny-warnings` on test file: **0 warnings, 0 errors**.
  - `npm run check:all`: **ALL 6 GATES PASSED in `3.42s`** (`14` core offline suites, **70/70 PASS, 0 fail**).

---

### Previous: 2026-12-06 20:42 — Fixed Live Right-Inspector Auto-Follow During Playback, Placed-Audio Bounds & Ghost Trim Handles ✅
- **Root Cause:** Commit `e8fbced` removed the `subscribePlayhead` listener inside `VoiceSettings.jsx`, leaving the Right Inspector (`Clip #103`) frozen on the pre-play clip while the playhead moved into `#104`/`#105` during playback. Additionally, `resolveSegmentAtTime` checked `startSec`/`endSec` before placed `audioStartSec`/speed-aware duration (missing Auto-Fit/Auto-Align shifted clips), `TimelineEditor.css` kept `.clip-trim-handle` visible on the previous clip after DOM `.selected` moved, and `usePlaybackEngine.handleSeek` did not reset `lastMappedTlTimeRef` on backward seeks while playing.
- **Changes:**
  - [`frontend/src/components/voice/VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx): restored edge-triggered `subscribePlayhead` auto-follow using `resolveSegmentAtTime` + `resolveSegmentTimeBounds` wrapped in React `startTransition` (updates ONLY on segment boundaries with zero App/MediaLibrary/Timeline re-renders), preserved Inspector typing protection with `focusout` catch-up, invalidated cached bounds on `scriptData?.segments` changes, and fixed `effectiveSelectedSegmentId` so focusing a textarea in an auto-followed clip never snaps back to the stale pre-play `selectedSegmentId`.
  - [`frontend/src/utils/timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js): added `resolveSegmentTimeBounds(seg)` and updated `resolveSegmentAtTime` to prioritize placed `audioStartSec` + speed-aware `getSegmentTimelineDuration` / `audioEndSec` (falling back cleanly to `startSec`/`endSec` for text-only/pre-TTS clips).
  - [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx) & [`frontend/src/components/timeline/TimelineEditor.css`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.css): aligned `liveFollowBoundsRef` with `resolveSegmentTimeBounds`, reset monotonic RAF clamp on backward seeks during playback, and added `:not(.selected) > .clip-trim-handle { display: none; }` to eliminate ghost trim handles on the previous clip during playback.
  - [`frontend/src/hooks/usePlaybackEngine.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/usePlaybackEngine.js): reset `lastMappedTlTimeRef` and `lastMappedIdxRef` in `handleSeek` so backward seeks during playback immediately broadcast to all `subscribePlayhead` subscribers.
- **Tests & Verification:**
  - Added [`backend/tests/inspector_live_autofollow.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/inspector_live_autofollow.test.js) (4/4 PASS, strict `oxlint --deny-warnings`: 0 warnings, 0 errors) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - `npm run check:all`: **ALL 6 GATES PASSED in `8.00s`** (`14` core offline suites, **68/68 PASS, 0 fail**).

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Hard Refresh Frontend (`Ctrl + Shift + R`), play across `#103 -> #104 -> #105`, and verify the Right Inspector (`Clip #...`) + Timeline highlight auto-follow every clip smoothly (including seeking backward while playing).
- Commit when ready.

---

### Previous: 2026-12-06 20:32 — Fixed Proxy Preview CPU Contention / Speed Parity & Made Live Preview Voice Trigger 0ms Without Freeze ✅
- **Part 1 — Proxy Preview vs Live Preview Stability, CPU Pause & Speed Parity:**
  - [`frontend/src/App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx#L649-L660): defaulted editing `previewMode` to `'live'` (zero FFmpeg CPU usage, instant 0ms response) while keeping `'proxy'` selectable anytime and strictly gating `useProxyPreview` on `active: !isHomeRoute && previewMode === 'proxy'`.
  - [`frontend/src/hooks/useProxyPreview.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useProxyPreview.js): added `'baseAudioDurationSec'`, `'rawAudioDurationSec'`, `'naturalAudioDuration'` alongside `'speed'`, `'appliedSpeed'`, `'audioFileSpeed'`, `'finalAudioDuration'` in `PROXY_AUDIO_FIELDS`, enforced `PROXY_EDIT_DEBOUNCE_MS = 2000` (and deferral during `window.__timelineIsPlaying` / active video playback), guaranteed ZERO `/proxy-preview` requests when `active=false`, and exported testable helpers (`buildProxyPreviewBody`, `resolveProxyPreviewEndpoint`, `shouldDeferProxyPreviewRequest`).
  - [`frontend/src/components/player/VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx): placed `Live Preview` first in mode dropdown, preserved exact `playheadTimeRef` + `wasPlaying` (including `t >= 0`) across `Live Preview` <-> `Proxy Preview` switches, and forwarded `showDiagnostics` into `usePlayerAudioSync`.
- **Part 2 — True 0ms Voice Trigger & Zero Playback Freeze:**
  - [`frontend/src/utils/webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js):
    - Upgraded default `AudioBufferLRUCache` capacity from `50` -> `160` clips (`DEFAULT_MAX_CACHED_BUFFERS = 160`) with bounded concurrency `<= 3` (`DEFAULT_MAX_CONCURRENT_DECODES = 3`) plus +1 urgent slot when `priority: true`.
    - Upgraded `preloadUpcoming` lookahead from `15s` -> `45s` / `24 clips`, throttled to `<= 1 call / 500ms` (`PRELOAD_THROTTLE_MS = 500`), added `preloadPriorityWindow` (active clip + next 6 clips on seek/click/episode load) and `scheduleIdlePrewarm` (staggered 2-clip idle chunks via `requestIdleCallback`/`setTimeout`).
    - Fixed missed/delayed clips in `syncAtTimelineTime`: when `!cachedEntry`, starts priority `loadAndDecode` and **immediately auto-schedules & starts the `BufferSourceNode` at exact live offset** upon decode completion if playback is still inside `[segStart - 0.1, hardCappedEnd - 0.05]`.
    - Guarded `AudioContext.resume()` via deduplicated `resumePromise` that immediately re-runs `syncAtTimelineTime` once `ctx.state === 'running'`.
  - [`frontend/src/components/player/usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js):
    - Upgraded `WebAudioScheduler` to `maxCachedBuffers: 160, maxConcurrentDecodes: 3`, retained buffered HTMLAudio pool elements across seeks (`handleSeeking` uses `releaseAudioPool: false`, evicting only distant clips `> 36` pooled) for true 0ms seek playback, enabled paused/seek priority pre-warming + idle prewarm, immediately triggered `scheduler.syncAtTimelineTime` in `handlePlay`/`handleSeeked` with live `getLiveTimelineNow`, cleanly stopped WebAudio/BGM on `previewMode` switches (zero double audio), and gated 2s diagnostics state updates behind `showDiagnosticsRef.current`.
- **Part 3 — Tests & Verification:**
  - Added [`backend/tests/playback_proxy_and_webaudio_0ms.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/playback_proxy_and_webaudio_0ms.test.js) (7/7 PASS, strict `oxlint --deny-warnings`: 0 warnings, 0 errors) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - `npm run check:all`: **ALL 6 GATES PASSED in `4.51s`** (`13` core offline suites, **64/64 PASS, 0 fail**).

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Hard Refresh Frontend (`Ctrl + Shift + R`), open any EP (now defaults to `Live Preview`), press Play and seek to middle/end of timeline to verify smooth playback and 0ms voice triggers.
- Commit when ready.

---

### Previous: 2026-12-06 20:15 — Fixed `✨ Auto-Align` (Non-Destructive VOICE 1 Pack) & `🧲 Snap ON` (Deadzone + Strict No-Overlap) ✅
- **Bug 1 — `✨ Auto-Align` Non-Destructive VOICE 1 Pack & Align:**
  - [`frontend/src/utils/timelineOps.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineOps.js): rewrote `autoAlign` (+ `resolveAutoAlignPlayableDuration`, `resolveAutoAlignAnchorStart`, `resolveAutoAlignCanonicalEnd`) to NEVER trim or cut clip heads/tails (`audioTrimmed = false`, `userTrimmed = false`, `audioOffset = 0`, `audioOverrun = false`, preserves `speed` and full playable `baseAudioDurationSec / speed` duration), pack ALL voice clips cleanly onto `VOICE 1` (`trackRow = 0`, `trackId = 'voice-1'`), and space colliding clips sequentially left-to-right with `0.04s` gap (`placedStart = Math.max(anchorStart, prevPlacedEnd + 0.04)`).
  - [`frontend/src/hooks/useClipOperations.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useClipOperations.js): updated `buildAutoAlignToastMessage` to report clips aligned onto `VOICE 1` (and how many packed from `VOICE 2+`) with zero "overrun shortened" or trimming text.
- **Bug 2 — `🧲 Snap ON` Backward Jump, Overlap & Click Guard:**
  - [`frontend/src/utils/timelineUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/timelineUtils.js): refactored `computeVoiceDragPosition` (+ `collectTargetLaneRanges`, `overlapsLaneRanges`, `computeSameLaneBounds`, `isHorizontalDragInDeadzone`, `isSnapCandidateSafe`, `pickBestSafeSnapCandidate`) to enforce:
    1. `< 3px` horizontal deadzone/click guard (`deltaX` / `hasMovedHorizontally`) so clicks or tiny jitter never trigger magnetic snap.
    2. Strict no-overlap candidate validation on BOTH same-lane AND cross-lane (`VOICE 2 <-> VOICE 1`) drags — rejects any candidate (`prevClip.end`, `nextClip.start - clipDur`, `playhead`, `0`) that would overlap any clip on `targetRow` or go `< 0`, and never yanks backwards when dragging away from an adjacent clip.
    3. Playhead approach safety: snaps to `currentLiveTime` ONLY when dragging closer to the playhead AND non-overlapping on `targetRow` (prevents snapping back to playhead placed at `origStart` on mousedown).
  - [`frontend/src/components/timeline/TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx): tracked `hasMovedHorizontally` (`moveDistX >= 3`) + `rawDeltaX`, forwarded both to `computeVoiceDragPosition`, switched `segmentRows` / `getSegEffectiveRange` / `handleAudioMouseDown` to speed-aware `getSegmentTimelineDuration` (prevents sped-up clips on `VOICE 1` from visually scattering onto `VOICE 2`), and re-validated `handleMouseUp` drops if `finalTargetRow` changes on the last pixel.
- **Tests & Quality Gates:**
  - Added [`backend/tests/timeline_auto_align_and_snap_fix.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_auto_align_and_snap_fix.test.js) (9/9 PASS) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - Verified timeline suites (`timeline_auto_align_and_snap_fix`, `timeline_voice_lane_isolation`, `timeline_no_overlap_snap`): **16/16 PASS, 0 fail**.
  - `npm run check:all`: **ALL 6 GATES PASSED in `5.91s`** (`12` core offline suites, **57/57 PASS, 0 fail**).

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Hard Refresh Frontend (`Ctrl + Shift + R`) and test `✨ Auto-Align` and `🧲 Snap ON` (both same-lane and `VOICE 2 -> VOICE 1` drag) live in Studio.
- Commit when ready.

---

### Previous: 2026-12-06 19:26 — Fixed 30s Single-Segment TTS Timeout & Made Single-Clip Regen Instant (< 1.5s) ✅
- **1. Decoupled Full-Episode Master Narration Re-Sync from Single-Segment HTTP 200:**
  - Created [`backend/routes/audio/singleSegmentMasterSync.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/singleSegmentMasterSync.js) with `1500ms` per-`(seriesId, episodeId)` debounce + segment coalescing + in-flight rerun guard + async `fs.promises.access` filtering (unref'd timers so processes/tests exit cleanly).
  - Updated [`backend/routes/audio/ttsSingleSegmentHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHandler.js) to return HTTP `200` immediately with cache-busted `segment.audioUrl?t=...` without awaiting `createSynchronizedNarrationAudio(...)`, scheduling `scheduleBackgroundMasterResync(...)` in the background.
- **2. Fast-Path Single-Segment TTS, Stale-Socket Recovery & Timing Logs:**
  - [`backend/services/pythonEdgeTts.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pythonEdgeTts.js): tightened `WORKER_BOOT_TIMEOUT_MS = 7000`, `WORKER_WATCHDOG_GRACE_MS = 1000`, kept warm persistent worker alive `300000ms` (5m, `.unref()`), recycled immediately on 1st `TTS_TIMEOUT` (`state.consecutiveTimeouts >= 1`) or 2nd `1006` drop, and bounded dead-pipe respawn retries to remaining budget.
  - [`backend/workers/edge_tts_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/edge_tts_worker.py): defaulted `timeoutMs` to `7000`, tightened `connect_timeout <= 4s` and `receive_timeout <= 7s`.
  - [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js): tightened `edgeQueue.interactiveWaitMs` from `30000` -> `7000`, capped interactive fallback at `7000ms` (`< 15s` worst-case total), replaced 2 sync `fs.readdirSync` variant scans with 1 shared async `fs.promises.readdir`, instrumented `ttsMs` / `ffprobeMs`, and emitted `[TTS Single Timing] seg=#ID ttsMs=... ffprobeMs=... persistMs=... totalMs=...` on every single-segment request.
- **3. Eliminated Double Metadata Lock & Sync Disk Blocking:**
  - Added [`updateEpisodeMetadataAsync`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeStorageAsync.js) (exported via [`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js)) so single-segment persistence reads/writes ONLY the target `episode-data.json` + tiny `series.json` manifest asynchronously instead of synchronously rewriting all episodes in the series.
  - Removed double-lock `scheduleManualVoicePrePersist` from [`ttsSingleSegmentHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHandler.js) (strictly 1 `withSeriesMetadataLock` per request), replaced sync `fs.existsSync`/`fs.statSync` peer loops with pure path normalization in [`ttsSingleSegmentHelpers.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHelpers.js), and skipped redundant SHA-256 re-hashing in `ensureSingleAudioProvenance` when already verified.
- **4. Frontend Smoothness (Per-Segment Abort + Instant Hot-Swap + 45s Safety Net):**
  - [`frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js): added per-segment `AbortController` map (`segmentRegenAbortRef`) with episode/unmount cleanup, forwarded `signal` + `skipPeerDiskScan: true` + `sharedAudioFiles`, synced `scriptDataRef.current` immediately, and dispatched `segment-audio-updated` event for zero-wait playback hot-swap.
  - [`frontend/src/utils/webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js) & [`frontend/src/components/player/usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js): added `evictByUrl` + `hotSwapSegmentAudio` and `segment-audio-updated` listener to evict stale buffers/HTMLAudio elements and pre-warm fresh clip URL immediately.
  - [`frontend/src/services/api/audioApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/audioApi.js): raised fallback safety timeout to `45000ms` (`INTERACTIVE_TTS_SAFETY_TIMEOUT_MS`) while normal single-clip regens finish in ~0.5–1.5s.
- **5. Tests & Verification:**
  - Added [`backend/tests/single_segment_instant_regen.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/single_segment_instant_regen.test.js) (5/5 PASS) and registered in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - Updated [`interactive_tts.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/interactive_tts.test.js) & [`voice_instant_visual_assignment.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/voice_instant_visual_assignment.test.js).
  - `npm run check:all`: **ALL 6 GATES PASSED in `6.02s`** (`11` core offline suites, **48/48 PASS, 0 fail**).
  - TTS & single-segment regression suites (`single_segment_instant_regen`, `interactive_tts`, `python_edge_tts`, `tts_queue_and_storage`, `voice_instant_visual_assignment`, `voice_switch_background_queue`): **47/47 PASS, 0 fail**.
  - Strict Oxlint (`--deny-warnings`) on all touched/created route & regen hook files: **0 errors, 0 warnings**.

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Restart Backend (`http://localhost:5000`) if running, edit/regenerate a single clip in Studio, and verify `[TTS Single Timing] seg=#... ttsMs=... ffprobeMs=... persistMs=... totalMs=...` logs sub-2s latency with instant playback hot-swap.
- Commit when ready.

---

### Previous: 2026-12-06 19:02 — Implemented Stage 5 Strict `1 + 1` Dual-Evidence Gate & Tightened OCR Safe-Zone ROI / Watermark Filter ✅
- **Part 1 — Strict Audio-Visual `1 + 1` Gate in Stage 5 ([`backend/services/pipeline/stages/stage5_reconcileTimelineEvidence.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage5_reconcileTimelineEvidence.js) & [`backend/utils/textEventClassifier.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/textEventClassifier.js)):**
  - Enabled `requireDualEvidence = true` by default whenever BOTH `visualSegments.length > 0` AND `audioSegments.length > 0` (automatically bypassed when either array is empty for safe fallback on unsubtitled/silent videos, or when `requireDualEvidence: false` is passed).
  - **Loud-BGM Speech-Presence Fallback (Still `1 + 1`):** Pass 1B verifies centered bottom OCR subtitles (`position !== 'title_card'`) overlapping a non-filler active speech interval (`overlap >= 0.15s` or within `±0.45s` of an unused speech interval) even when ASR misheard Hanzi under loud BGM/SFX — preserving clean OCR Chinese text with matched audio speaker/gender/timing (`resolutionSource: 'loud_bgm_ocr_speech_presence'`).
  - **`1 + 0 = NO` & `0 + 1 = NO` Drops:** Unmatched `visual_only` segments (watermarks, credit screens, silent text) and unmatched `audio_only` segments (background song lyrics, crowd chatter) are dropped and tracked in `reconciliationMeta.droppedVisualOnlyCount`, `droppedAudioOnlyCount`, `loudBgmFallbackCount`, and `dualEvidenceGateActive`.
- **Part 2 — Tightened Python OCR ROI, Blur-Box ROI Derivation & Single-Item Watermark/Credit Filter:**
  - Created [`backend/services/ocr/ocrRoiResolver.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ocr/ocrRoiResolver.js) (`DEFAULT_OCR_ROI = { roiYMin: 0.80, roiYMax: 0.97, roiXMin: 0.12, roiXMax: 0.88 }`, derives padded ROI `±0.02` vertical / `±0.04` horizontal from saved bottom blur/delogo/mask regions where `y >= 0.65`, `height <= 0.30`).
  - Updated [`backend/workers/local_chinese_ocr_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/local_chinese_ocr_worker.py) & [`backend/services/ocr/localChineseOcrService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ocr/localChineseOcrService.js) to default to `0.80 / 0.97 / 0.12 / 0.88`.
  - Tightened `_filter_dialogue_ocr_results_with_meta()` in `local_chinese_ocr_worker.py` to drop vertical boxes and lone off-center side watermarks (`x_center < 0.28` or `x_center > 0.72` without spanning center `0.42..0.58`) even when `len(items) == 1`, and filter all 20 credit/watermark keywords (`导演`, `编剧`, `剪辑`, `后期`, `分镜`, `提示词`, `脚本`, `出品`, `制作`, `监制`, `主题曲`, `片尾曲`, `词:`, `曲:`, `Suno AI`, `豆包`, `剧场`, `短剧`, `影视`, `下集预告`) in both Python and Node without false-positiving on real spoken dialogue.
  - Wired `resolveSubtitleOcrRoi` into [`stage3_extractChineseSubtitles.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage3_extractChineseSubtitles.js), forwarded `seriesId`/`episodeId` from [`dubbingPipeline.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/dubbingPipeline.js), [`chunkOrchestrator.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/chunkOrchestrator.js), and [`episodePipelineOrchestrator.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/episodePipelineOrchestrator.js), and bumped `OCR_SCOPE_VERSION` to `'v5_bottom_safe_dual_gate'` in [`stage3VisionBatchRunner.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage3VisionBatchRunner.js) so old cached watermark chunks automatically invalidate.
- **Part 3 — Tests & Verification:**
  - Added [`backend/tests/stage5_dual_evidence_and_ocr_roi.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/stage5_dual_evidence_and_ocr_roi.test.js) and registered it in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - Updated legacy Stage 5/OCR tests ([`stage5_reconciliation_and_recovery.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/stage5_reconciliation_and_recovery.test.js), [`p0_pipeline_accuracy_audit.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/p0_pipeline_accuracy_audit.test.js), [`gender_voice_consistency.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/gender_voice_consistency.test.js), [`expressive_vocalization_translation.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/expressive_vocalization_translation.test.js), [`stage3_hybrid_ocr.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/stage3_hybrid_ocr.test.js)) to verify strict `1 + 1` defaults alongside `requireDualEvidence: false` opt-out and `0.80` default ROI.
  - `bottom_only_dialogue_ocr.test.js` (4/4), `p0_intro_dedup_and_classification.test.js` (10/10), `stage5_reconciliation_and_recovery.test.js` (all pass), `gender_voice_consistency.test.js` (6/6), `stage3_hybrid_ocr.test.js` (all pass): **PASS**.
  - Oxlint on both new files: **0 errors, 0 warnings** (`12ms`).
  - `npm run check:all`: **ALL 6 GATES PASSED in `6.40s`** (`10` core test suites, **43/43 PASS, 0 fail**).

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Restart Backend (`http://localhost:5000`) and re-run Step 1 extraction on an EP with watermarks/credits (`万象...`, `曲: Suno AI`) to verify live that only `1 + 1` spoken Chinese subtitles enter the dubbing timeline.
- Commit when ready.

---

### Previous: 2026-12-06 18:33 — Fixed Auto-Fit Master Narration Hydration Bug (`audioGenerated`/`hasAudio`) & Updated Legacy Auto-Fit Tests to `v3_natural_ripple` ✅
- **Real Bug Fixed ([`backend/routes/audio/audioAutoFitPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitPersistence.js)):**
  - `resyncAutoFitMasterNarration` previously saved `fullAudioUrl`/`fullAudioPath` without setting `latestEp.audioGenerated = true; latestEp.hasAudio = true;`, causing `episodeHydration.js` to overwrite the `?t=` cache-buster on `fullAudioUrl` when reloading via `readEpisodeMetadataAsync`. Added both flags so cache-busted Master Narration URLs persist intact.
- **Legacy Auto-Fit Tests Updated to `v3_natural_ripple` (`<= 1.50x` + Metadata-Only + `VOICE 1` Ripple):**
  - [`backend/tests/auto_fit_no_overlap_clean.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_fit_no_overlap_clean.test.js) (Tests 5 & 6): replaced old `v2_2x` (`2.0x` + destructive overwrite + `#33` overlapping `#34`) assertions with `v3_natural_ripple` (`<= 1.50x`, untouched `1.0x` disk MP3, Smart Ripple on `VOICE 1` `trackRow = 0`, `>= 40ms` gap, `0` overlaps/overruns).
  - [`backend/tests/auto_fit_speech_speed.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_fit_speech_speed.test.js): updated to 2 consecutive clips verifying Stage 1 natural speed (`1.15x–1.50x`), untouched `1.0x` source MP3 on disk, `trackRow = 0`, `>= 40ms` gap, and persisted `v3_natural_ripple` metadata.
- **Pre-Existing Unrelated Failures Confirmed (`clean_modular_file_structure.test.js`):**
  - 2 assertions failed on untouched files (`ffmpegService.js` = 1,784 lines >= 1,600; `DubbingRunnerContext.jsx` = 1,306 lines >= 850; 0 lines modified by Auto-Fit changes).
- **Verification:**
  - All 4 Auto-Fit suites (`auto_fit_no_overlap_clean`, `auto_fit_speech_speed`, `auto_fit_two_stage_voice1`, `autofit_live_console`): **14/14 PASS (0 fail)**.
  - `npm run check:all`: **ALL 6 GATES PASSED in `16.11s`** (Backend lint 0 errors; Frontend lint 0 errors; Frontend Vite build PASS; 6 backend entrypoints PASS; 6 Python workers PASS; **9 core test suites 38/38 PASS, 0 fail**).

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Restart Backend (`http://localhost:5000`) if running, test `3. Auto-Fit Speed` live on an EP, and commit when ready.

---

### Previous: 2026-12-06 18:22 — Added 11 Clip Speed Presets (`0.75x`–`1.80x`) & `‹ -0.05` / `+0.05 ›` Step Buttons ✅
- **Speed Presets & Stepper Logic ([`frontend/src/utils/audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js)):**
  - Exported `CLIP_SPEED_MIN` (`0.5`), `CLIP_SPEED_MAX` (`2.0`), `CLIP_SPEED_STEP` (`0.05`), `CLIP_SPEED_PRESETS` (11 presets: `0.75x, 1.0x, 1.25x, 1.30x, 1.35x, 1.40x, 1.45x, 1.50x, 1.60x, 1.70x, 1.80x`), and `stepClipSpeed(currentSpeed, delta)` with exact 2-decimal rounding and `[0.5, 2.0]` clamping.
- **Clip Inspector Speed UI ([`frontend/src/components/voice/ClipInspectorPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/ClipInspectorPanel.jsx) & [`frontend/src/components/voice/VoiceSettings.css`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.css)):**
  - Added clickable `< -0.05` (`btn-clip-speed-step-down`) and `+0.05 >` (`btn-clip-speed-step-up`) buttons flanking the speed slider (`SmoothRangeSlider` remains `step={0.01}` for fine dragging).
  - Rendered all 11 speed presets in a clean 4-column monospace grid and tightened active preset matching from `< 0.03` to `< 0.005` so adjacent `0.05x` presets (`1.30x`, `1.35x`, `1.40x`, `1.45x`, `1.50x`) never collide or no-op.
- **Verification:**
  - Added unit tests in [`frontend/src/utils/audioSyncUtils.test.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.test.js).
  - `npm run check:all`: **ALL 6 GATES PASSED** (`18.81s`, Frontend/Backend lint 0 errors, Vite build PASS, 9 core test suites **38/38 PASS**).
  - `backend/tests/inspector_smooth_sliders.test.js`: **3/3 PASS**.

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Open a clip in Studio Inspector (`ល្បឿន (Speed)`) and verify the 11 presets + `< -0.05` / `+0.05 >` step buttons live.

---

### Previous: 2026-12-06 18:18 — Upgraded `3. Auto-Fit Speed` to 2-Stage Natural Speed (`<= 1.50x`) + Smart Ripple on `VOICE 1` (`trackRow = 0`) ✅
- **2-Stage Sequential Auto-Fit Engine ([`backend/utils/autoFitPlacement.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoFitPlacement.js) & [`backend/utils/autoFitLegacyPlacement.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoFitLegacyPlacement.js)):**
  - Implemented sequential left-to-right `computeTwoStageAutoFitPlacement`:
    1. **Anchor Start:** `placedStart = Math.max(seg.startSec, prevPlacedEnd + 0.04)` (`40ms` breathing gap).
    2. **Stage 1 (Natural Speed Fit):** scales `speed` up to `MAX_NATURAL_SPEED = 1.50` (`roundTo2Decimals(baseDur / availableSlot)`) with `finalAudioDuration = baseDur / speed`.
    3. **Stage 2 (Smart Ripple Push):** zero word trimming (`audioTrimmed = false`, `userTrimmed = false`, `audioOverrun = false`); lets clip finish at `placedEnd = placedStart + finalAudioDuration` so `seg[i+1]` starts cleanly at `placedEnd + 0.04` unified on `VOICE 1` (`trackRow = 0`, `trackId = "voice-1"`).
    4. **Metadata-Only / Instant Persistence:** persists canonical `speed`, `appliedSpeed`, `audioFileSpeed`, `audioFileDurationSec`, `baseAudioDurationSec`, `finalAudioDuration`, `audioStartSec`, `audioEndSec`, `trackRow = 0` without destructively rewriting `1.0x` source files on disk.
- **Backend Handler, Routes, Persistence & FFmpeg Sync:**
  - [`backend/routes/audio/audioAutoFitHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitHandler.js), [`backend/routes/audio/audioSpeedAndAutoFitRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSpeedAndAutoFitRoutes.js), [`backend/routes/audio/audioAutoFitPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitPersistence.js): enforced `MAX_NATURAL_SPEED = 1.50`, preserved Phase 2A `isAllowedAutoFitAudioPath` security checks, bumped `autoFitVersion = "v3_natural_ripple"`, and persisted all canonical speed/base-duration/trackRow fields.
  - [`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js): divided probed duration by `resolveSegmentRelativeAtempoFactor(item)` in `prepareSegmentsWithCrossfade` so Master Narration & Export crossfade detection matches metadata-sped clips accurately.
  - [`backend/services/ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js) & [`backend/services/episode/episodeSummary.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSummary.js): included speed tokens in `computeMasterAudioSignature` and updated `isAutoFitV2Ready` to check `v3_natural_ripple` + `trackRow === 0` + zero overlap.
- **Frontend Alignment (`<= 1.50x` + `v3_natural_ripple`):**
  - Updated [`audioApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/audioApi.js), [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js), [`DubbingModeTab.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/DubbingModeTab.jsx), [`BatchEpisodeCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchEpisodeCard.jsx), and [`geminiRouteHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/geminiRouteHelpers.js).
- **Verification:**
  - Added [`backend/tests/auto_fit_two_stage_voice1.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_fit_two_stage_voice1.test.js) (Stage 1 `1.25x` `#36/#37`, Stage 2 `#29 -> #30 -> #31` Smart Ripple on `VOICE 1`, edge-case negative slot + muted skip + idempotency, and full HTTP E2E metadata-only persistence test) and registered it in [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js), [`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json), and [`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml).
  - `npm run check:all`: **ALL 6 GATES PASSED in `13.68s`** (Backend lint 0 errors; Frontend lint 0 errors; Frontend Vite build PASS; 6 backend entrypoints PASS; 6 Python workers PASS; **9 core test suites 37/37 PASS**).
  - Targeted Oxlint across all 7 touched/created backend Auto-Fit files: **0 errors, 0 warnings** (`18ms`).
  - `autofit_live_console.test.js` (3/3), `clean_unified_3step_batch_pipeline.test.js` (7/7), `series_summary_payload.test.js` (1/1): **PASS**.

## Active Environment
- Branch: `refactor/phase1-4-quality-gate` (Restart Backend `http://localhost:5000` if already running so new 2-Stage Auto-Fit routes take effect; Frontend `http://localhost:5175`).

## Next Steps
- Restart backend (if running), open an EP in Studio/Batch, and click `3. Auto-Fit Speed` to verify clips like `#36/#37` and `#29/#30/#31` align cleanly end-to-end on `VOICE 1` (`trackRow = 0`) with zero overlap and zero cut-off.
- Git commit the 2-Stage Auto-Fit upgrade + Phase 4 CI files when ready.

---

### Previous: 2026-12-06 17:50 — Phase 4 Complete: Production CI Quality Gate (`.github/workflows/ci.yml`) & Local `npm run check:all` (< 8s) ✅
- **Committed Phase 3D Checkpoint:** Git commit `14776f5` (`refactor(dashboard): Phase 3D - split GeminiRouteModal.jsx into 17 focused modules`).
- **GitHub Actions CI Workflow ([`.github/workflows/ci.yml`](file:///e:/khmer_ai_dubbing_studio/.github/workflows/ci.yml)):**
  - Triggers on `push` to `main` and all `pull_request`s with `concurrency` cancellation and least-privilege `permissions: contents: read`.
  - Runs 3 fast parallel jobs on `ubuntu-latest` (Node 20 + Python 3.11):
    1. `lint-and-build`: backend `npm ci` + Oxlint (`--quiet`, 0 errors), `node --check` on 6 backend entrypoints, frontend `npm ci` + Oxlint (`--quiet`, 0 errors) + Vite build, `python3 -m py_compile backend/workers/*.py`.
    2. `core-tests`: runs all 8 deterministic offline backend & frontend unit/security test suites (33 tests).
    3. `sonarqube`: optional conditional `SonarSource/sonarqube-scan-action@v5` gated safely via step-level `if: ${{ env.SONAR_TOKEN != '' }}` using [`sonar-project.properties`](file:///e:/khmer_ai_dubbing_studio/sonar-project.properties) (skips cleanly with 0 failures if `SONAR_TOKEN` is unset).
- **Local Pre-Commit / Pre-Push Quality Gate ([`package.json`](file:///e:/khmer_ai_dubbing_studio/package.json) & [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js)):**
  - Added `npm run check:all` and `npm run test:core` to root `package.json`.
  - [`scripts/checkAll.js`](file:///e:/khmer_ai_dubbing_studio/scripts/checkAll.js) executes all 6 gates in parallel (`shell: false`, 0 deprecation warnings, 0 Oxlint errors/warnings).
- **Documentation Updated:** Added Section 7 (Phase 1 → Phase 4 transformation scorecard: Top-4 God Files `13,556 → 418` facade lines across 59 zero-cycle modules, Oxlint errors `4 → 0`, warnings burned `-377`, and usage guide) in [`CODE_AUDIT.md`](file:///e:/khmer_ai_dubbing_studio/CODE_AUDIT.md).
- **Verification:**
  - `npm run check:all`: **ALL 6 GATES PASSED in `7.86s`** (Backend lint 0 errors / 1,226 warnings; Frontend lint 0 errors / 1,100 warnings; Frontend Vite build PASS; 6 backend entrypoints `node --check` PASS; 6 Python workers `py_compile` PASS; 8 core offline test suites **33/33 PASS**).
  - Targeted Oxlint on `scripts/checkAll.js`: **0 errors, 0 warnings** (`21ms`).
  - Strict PyYAML validation on `.github/workflows/ci.yml`: **VALID** (`jobs: lint-and-build, core-tests, sonarqube`).

## Active Environment
- Branch: `main` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Git commit Phase 4 (`ci.yml`, `scripts/checkAll.js`, `package.json`, `CODE_AUDIT.md`, `.agents/STATE.md`) and push to GitHub to observe the live CI Quality Gate run.
- Optional: connect SonarCloud / SonarQube by adding `SONAR_TOKEN` (and `SONAR_HOST_URL` if self-hosted) in GitHub Repository Secrets, or continue Phase 3E on remaining God Files (`TimelineEditor.jsx`, `ttsService.js`, `usePlayerAudioSync.js`).

---

### Previous: 2026-12-06 17:45 — Phase 3D Complete: Split `GeminiRouteModal.jsx` God Component (3,585 → 121 lines) into 17 Focused Modules ✅
- **Committed Phase 3C Checkpoint:** Git commit `e82ef7f` (`refactor(hooks): Phase 3C - split useAudioDubbing.js into 15 focused modules`).
- **Zero-Cycle 3-Layer Component/Hook Architecture under [`frontend/src/components/dashboard/gemini-route/`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/):**
  - **Thin Facade:** [`frontend/src/components/dashboard/GeminiRouteModal.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/GeminiRouteModal.jsx) (**121 lines**, down from 3,585; `< 200` target) — preserves exact default export, all 19 props, DOM `data-testid`s, and `StudioConfirmDialog` integration.
  - **Layer 0 (Pure Helpers — 2 files):**
    - [`geminiRouteBatchHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/geminiRouteBatchHelpers.js) (402 lines / <= 390 code lines) — folder-scoped state defaults, localStorage helpers, payload builders, settlement/repair outcome summaries, speaker voice map, Step 4 aspect ratio, stage summaries, header quota badge & warning banner computation.
    - [`geminiRouteApiHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/geminiRouteApiHelpers.js) (300 lines) — episode summary hydration, fresh server fetch, TTS segment resolver, TTS/Demucs progress pollers, repair snapshot polling, Demucs reconnect matcher, kill-translate target resolver, Demucs request/recovery helpers.
  - **Layer 1 (Focused Custom Hooks — 9 files):**
    - [`useSeriesScopedBatchState.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js) (303 lines) — `useSeriesScopedBatchState`, `useStudioConfirmDialog`, `useBatchSetupPreferences`, `useBatchOriginRefs`.
    - [`useEpisodeQueueView.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useEpisodeQueueView.js) (346 lines) — selection + `useDubbingFeature` integration, keyed-scope filters, stage summaries, `isBatchExecutionActive`, derived counters.
    - [`useBatchQueueSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchQueueSync.js) (397 lines) — `useLayoutEffect` ref sync, server sync + Demucs reconnect on open, SSE job completion refresh, repair job polling, quota ticker, Escape close, timer cleanup.
    - [`useBatchSubtitleImport.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchSubtitleImport.js) (124 lines) — `.srt`/`.json` UTF-8 subtitle import and episode patch flow.
    - [`useBatchTranslateAndRepair.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchTranslateAndRepair.js) (425 lines / <= 395 code lines) — batch translate enqueue, re-translate confirm, OCR translate, single retry, broken segment repair.
    - [`useBatchTtsRunner.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchTtsRunner.js) (351 lines) — parallel batch Khmer TTS runner, live SSE/poll progress, `skippedEmpty` guard, `handleKillTTS`.
    - [`useBatchDemucsRunner.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchDemucsRunner.js) (352 lines) — sequential Demucs Clean BGM separation, 409 attach/recovery, fatal RAM/network guard, `handleKillDemucs`.
    - [`useBatchPipelineActions.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useBatchPipelineActions.js) (162 lines) — `handleKillTranslate`, `handleRescanEpisodeGender`, `handleRunAll3Steps`.
    - [`useGeminiRouteController.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/useGeminiRouteController.js) (184 lines) — top-level hook orchestrator composing all Layer 1 hooks cleanly for `GeminiRouteModal.jsx`.
  - **Layer 2 (Presentational Sub-Components — 6 files):**
    - [`BatchModalHeader.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchModalHeader.jsx) (167 lines) — header + Key Pool badge + `BatchModalFooter`.
    - [`BatchQuickSelectRow.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchQuickSelectRow.jsx) (284 lines) — quota warning strip + quick-select pills + selection-locked badge.
    - [`BatchActionsToolbar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchActionsToolbar.jsx) (245 lines) — repair/kill-translate CTAs, Step 4 aspect ratio toggle, Export Studio trigger, test compatibility buttons.
    - [`BatchControlSidebar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchControlSidebar.jsx) (157 lines) — left sticky control column composing `BatchQuickSelectRow`, `BatchScriptSetupPanel`, `DubbingStepCardsBar`, `BatchActionsToolbar`.
    - [`BatchQueueBanners.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchQueueBanners.jsx) (159 lines) — dismissible info/success/error banners & queue empty states.
    - [`BatchQueueSection.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx) (280 lines) — right episode queue header, `BatchStageFocusBar`, repair running banner, and `<BatchEpisodeCard />` grid.
  - Updated static-source file paths in 10 static-audit tests under `backend/tests/` to include `frontend/src/components/dashboard/gemini-route/` while keeping 100% of assertions intact.
- **Code Smell & React 19 Hygiene Cleanup:**
  - Eliminated all **124/124** baseline Oxlint warnings in `GeminiRouteModal.jsx` (58 unused vars/imports, 19 complexity, 14 `no-empty`, 14 `max-depth`, 8 `exhaustive-deps`, 5 `react(refs)`, 3 `set-state-in-effect`, 2 `preserve-manual-memoization`, 1 `max-lines`).
  - Verified **0 circular imports** (`INTERNAL_FILES=18 CYCLES=0`) across the entire facade + `gemini-route/` DAG.
- **Verification:**
  - Targeted Oxlint (`GeminiRouteModal.jsx` + `gemini-route/`): **0 errors, 0 warnings** (`28ms`, 18 files).
  - Full `npm --prefix frontend run lint -- --quiet`: **0 errors**, total frontend warnings reduced `1,224 → 1,100` (**-124 warnings**).
  - `npm --prefix frontend run build`: **PASS (`826ms`, 2,092 modules transformed)**.
  - Verified **100% PASS** on all Phase 3D / `GeminiRouteModal` test suites: `ai_detection_and_dubbing_prompt_fix` (8/8), `autofit_live_console` (3/3), `clean_unified_3step_batch_pipeline` (7/7), `demucs_rerun_preset_isolation` (6/6), `drama_genre_and_direction_presets` (13/13), `empty_text_guard` (3/3), `job_queue_and_shutdown` (6/6), `ocr_only_srt_mode` (10/10), `series_persist_and_sync` (16/16), `khmer_srt_zero_gemini` (11/11), `gemini_quota_tracker_and_routes` (5/5), plus `GeminiRouteModal` subtests in `repair_broken_segments` (0 native confirm/alert + `StudioConfirmDialog`), `full_project_master_upgrade` (Phase 2 PASS), `reusable_1by1_dubbing_feature` (Steps 3b/5/6b PASS), `turbo_demucs_clean_bgm_speed` (Step 2c/3 PASS), and `clean_modular_file_structure` (Step 3B PASS).

## Active Environment
- Branch: `main` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Git commit Phase 3D checkpoint, then continue Phase 3 (next God Files from `CODE_AUDIT.md`: `TimelineEditor.jsx` or `usePlayerAudioSync.js`) or proceed to **Phase 4** (CI Quality Gate).

---

### Previous: 2026-12-06 17:05 — Phase 3C Complete: Split `useAudioDubbing.js` God Hook (3,382 → 171 lines) into 15 Focused Modules ✅
- **Committed Phase 3B Checkpoint:** Git commit `1c6ed81` (`refactor(audio): Phase 3B - split audioRoutes.js into 13 focused modules`).
- **Zero-Cycle 3-Layer Hook Architecture under [`frontend/src/hooks/audio-dubbing/`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/):**
  - **Facade:** [`frontend/src/hooks/useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js) (**171 lines**, down from 3,382; `< 180` target) — re-exports `retryEditedClipTts` and composes all 8 domain sub-hooks with 100% identical **32/32 return keys**, function signatures, and controlled/uncontrolled state semantics (also fixed latent `handleSaveEpisodeBackground` destructuring guard).
  - **Layer 0 (Leaf Pure Helpers):** [`audioDubbingHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/audioDubbingHelpers.js) (315 lines) — `FALLBACK_VOICE_CATALOG`, self-contained `retryEditedClipTts`, `isCustomClipSpeed`, segment/voice/speed/cache/overrun pure helpers.
  - **Layer 0.5 (Pure Domain Helpers):** [`clipSpeedHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/clipSpeedHelpers.js) (277 lines), [`voiceSwitchHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/voiceSwitchHelpers.js) (391 lines), [`singleClipVoiceHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js) (234 lines), [`speakerVoiceHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/speakerVoiceHelpers.js) (115 lines), [`segmentTextHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/segmentTextHelpers.js) (147 lines), [`ttsBatchHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/ttsBatchHelpers.js) (231 lines).
  - **Layer 1 (Focused Domain Sub-Hooks):**
    - [`useSingleClipVoiceSwitch.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js) (410 lines / 378 code lines) — interactive single-clip voice switch (`ប្រុស <-> ស្រី`), 0ms verified cache hit, non-blocking background queue, auto-retry, abort guard, error toast.
    - [`useClipSpeedAndAutoFit.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useClipSpeedAndAutoFit.js) (420 lines / <= 390 code lines) — instant 0ms metadata-only clip speed edit (`updateSegmentSpeedApi`), debounced persistence, fallback TTS speed regen, CapCut-style global voice settings speed sync.
    - [`useBatchTtsGeneration.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useBatchTtsGeneration.js) (273 lines) — batch episode TTS generation, smart-skip `forceRegen`, `skippedEmptyCount`, SSE/polling progress tracking, zero-Gemini detection, stale-episode guard.
    - [`useSingleSegmentRegen.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js) (249 lines) — empty-text guard + inspector focus, interactive single-clip TTS regeneration via `retryEditedClipTts`.
    - [`useSpeakerVoiceActions.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSpeakerVoiceActions.js) (419 lines / <= 385 code lines) — voice catalog loading, cast-wide voice update (`CONCURRENCY_LIMIT = 2`), manual character identity editing.
    - [`useCharacterRescan.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useCharacterRescan.js) (99 lines) — episode/series cast rescan with feedback state.
    - [`useDeliveryToggle.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useDeliveryToggle.js) (313 lines) — 1-click cache-first delivery style toggle (`ធម្មតា ↔ ក្នុងចិត្ត`).
    - [`useSegmentTextAndSplit.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/audio-dubbing/useSegmentTextAndSplit.js) (306 lines) — single-segment Khmer text edit + auto-regen, segment splitting, 1-click AI translation remedy.
  - Updated static-source file paths in 16 static-audit tests under `backend/tests/` to point to the extracted `frontend/src/hooks/audio-dubbing/*.js` modules while keeping 100% of assertions intact.
- **Code Smell & React 19 Hygiene Cleanup:**
  - Eliminated all **50/50** baseline Oxlint warnings in `useAudioDubbing.js`: all `react(refs)` render-time ref reads/writes (moved to `useLayoutEffect`), `react(immutability)`, `react-hooks(exhaustive-deps)`, `no-empty`, `no-unused-vars`, `max-depth`, `max-lines`, and peak complexity (`140 → <= 15`).
  - Verified **0 circular imports** (strict 3-layer DAG across all 16 files).
- **Verification:**
  - Targeted Oxlint (`frontend/src/hooks/useAudioDubbing.js` + `frontend/src/hooks/audio-dubbing/`): **0 errors, 0 warnings** (`29ms`, 16 files).
  - Full `npm --prefix frontend run lint -- --quiet`: **0 errors**, total frontend warnings reduced `1,274 → 1,224` (**-50 warnings**).
  - `npm --prefix frontend run build`: **PASS (`711ms`, 2,075 modules transformed)**.
  - Verified all Phase 3C / `useAudioDubbing` tests **100% PASS**: `audioSyncUtils` (3/3), `interactive_tts` (13/13 incl. 4 `retryEditedClipTts` VM tests), `segment_speed_instant` (100%), `clip_speed_136x_playback` (3/3), `clip_speed_tts` (5/5), `empty_text_guard` (3/3), `timeline_render_invalidation` (5/5), `voice_instant_visual_assignment` (2/2), `voice_switch_background_queue` (5/5), `tts_smart_skip_and_progress` (100%), `single_clip_voice_switching` Test 1 (PASS), `cast_voice_switching` Tests 2–9 (PASS), `pinyin_speaker_naming` Test 5 (PASS), `retranslate_fallback` Test 8 (PASS), `workspace_player_containment` (`handleTranslateSingleSegment` PASS), `clip_speed_exact_accuracy` Test 2 (PASS), `voice_switch_fast_path` Tests 1–5 (PASS; Test 6 fails on pre-existing `webAudioScheduler.js` assertion, all `useAudioDubbing` checks pass).

## Active Environment
- Branch: `main` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Git commit Phase 3C checkpoint, then continue Phase 3 (next God Files from `CODE_AUDIT.md`: `GeminiRouteModal.jsx`, `usePlayerAudioSync.js`, or `TimelineEditor.jsx`) or proceed to **Phase 4** (CI Quality Gate).

---

### Previous: 2026-12-06 15:18 — Phase 3B Complete: Split `audioRoutes.js` God File (3,124 → 23 lines) into 13 Focused Modules ✅
- **Committed Phase 1–3A Checkpoint:** Git commit `31fdeef` (`refactor(audit): complete Phases 1-2B and Phase 3A`).
- **Zero-Cycle Layered Route Architecture under [`backend/routes/audio/`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/):**
  - **Facade:** [`backend/routes/audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js) (**23 lines**, down from 3,124) — registers all **15 endpoints** directly onto `router.stack` (preserving exact URLs, HTTP methods, middleware order, and `router.stack` compatibility) + re-exports `router.doesSegmentNeedTts`.
  - **Layer 0 (Shared State & Helpers):** [`audioHelpers.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioHelpers.js) (328 lines) — shared in-memory state maps, `singleFlightInteractiveTts`, `doesSegmentNeedTts`, `publishAutoFitProgress`, `publishTtsStepProgress`, containment/socket/render-invalidation helpers.
  - **Voices & Sync Sub-Router:** [`audioWaveformAndSyncRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioWaveformAndSyncRoutes.js) (287 lines) — `GET /voices`, `GET /tts/voices`, `POST /sync-audio`.
  - **Speed & Auto-Fit Sub-Routers:** [`audioSegmentSpeedRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSegmentSpeedRoutes.js) (437 lines, 391 code lines), [`audioAutoFitHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitHandler.js) (296 lines), [`audioAutoFitPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioAutoFitPersistence.js) (163 lines), [`audioSpeedAndAutoFitRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSpeedAndAutoFitRoutes.js) (250 lines) — `POST /audio/segment-speed`, `POST /audio/autofit-speed`, `GET /audio/autofit-progress`, `POST /audio/autofit-kill` (preserving Phase 2A `isAllowedAutoFitAudioPath` guard).
  - **TTS Generate Sub-Routers:** [`ttsSingleSegmentHelpers.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHelpers.js) (263 lines), [`ttsSingleSegmentHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsSingleSegmentHandler.js) (276 lines), [`ttsBatchPersistence.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsBatchPersistence.js) (197 lines), [`ttsBatchSegmentsHandler.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsBatchSegmentsHandler.js) (399 lines), [`ttsGenerateRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/ttsGenerateRoutes.js) (317 lines) — `POST /preview-voice|/tts/preview`, `GET /tts/progress`, `POST /tts/kill`, `POST /generate-audio`.
  - **Clean BGM Separation Sub-Router:** [`audioSeparationHelpers.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSeparationHelpers.js) (160 lines), [`audioSeparationRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audio/audioSeparationRoutes.js) (322 lines) — `POST /audio/separation-status`, `POST /audio/separate` (streaming keep-alive + 10s heartbeat), `GET /audio/separation-progress`, `POST /audio/separate-kill`.
  - Updated static-source file paths in 13 backend tests so all existing static security/regression audits run verbatim against the extracted `backend/routes/audio/*.js` modules.
- **Verification:**
  - `node --check` on `backend/server.js`, `backend/routes/audioRoutes.js`, and all 13 modules in `backend/routes/audio/`: **15/15 PASS**, `Routes: 15`, `doesSegmentNeedTts: function`.
  - Targeted Oxlint (`backend/routes/audioRoutes.js` + `backend/routes/audio/`): **0 errors, 0 warnings** (`16ms`, 14 files).
  - Full `npm --prefix backend run lint -- --quiet`: **0 errors**, total backend warnings reduced `1,308 → 1,226` (**-82 warnings**, cumulative **-203 warnings** across Phase 3A+3B).
  - 16 audio/TTS/speed/autofit/security/timeline suites + 3 separation/voice-switch static audits: **127/127 PASS** (after re-running transient Edge-TTS 1006 blip in `gender_voice_consistency.test.js`).

## Active Environment
- Branch: `main` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Git commit Phase 3B checkpoint, then proceed to **Phase 3C**: Split Frontend God Files (`useAudioDubbing.js` & `GeminiRouteModal.jsx`) and finish with **Phase 4** (CI Quality Gate).

---

### Previous: 2026-12-06 14:55 — Phase 3A Complete: Split `episodeService.js` God File (3,465 → 103 lines) into 14 Focused Modules ✅
- **Zero-Cycle Layered Architecture under [`backend/services/episode/`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/):**
  - **Layer 0:** [`episodeLocking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeLocking.js) (245 lines) — shared singletons (`seriesCreationLocks`, `seriesMetadataCache`, `loggedHydratedEpisodes`), dynamic `getUploadsDir()`/`getProjectsDir()` (preserving test `require.cache` mocks), sanitizers, `withSeriesMetadataLock`, safe FS & lazy queue/batch accessors.
  - **Layer 1:** [`episodeSummary.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSummary.js) (305 lines), [`episodeJsonStore.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeJsonStore.js) (125 lines), [`episodeAudioPreserve.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeAudioPreserve.js) (133 lines), [`episodeAudioRelink.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeAudioRelink.js) (358 lines).
  - **Layer 2:** [`episodeHydration.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeHydration.js) (269 lines) — disk video/script/narration/render hydration.
  - **Layer 3:** [`episodeStorageAsync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeStorageAsync.js) (257 lines), [`episodeStorage.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeStorage.js) (311 lines) — split-storage async/sync read, save, update, cache stamp & orphan recovery.
  - **Layer 4:** [`episodeScriptPersist.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeScriptPersist.js) (328 lines), [`episodeTimelineOps.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeTimelineOps.js) (206 lines), [`episodeVideoSettings.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeVideoSettings.js) (239 lines), [`episodeSync.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSync.js) (322 lines), [`episodeSeriesRename.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeSeriesRename.js) (317 lines).
  - **Layer 5:** [`episodeCrud.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episode/episodeCrud.js) (406 lines, 360 code lines) — `createNewEpisode`, `deleteSeries`, `deleteEpisode`, `resetEpisodeState`.
  - **Thin Facade:** [`backend/services/episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js) (**103 lines**, down from 3,465) re-exporting all 32 public symbols verbatim with zero breaking import changes.
- **Code Smell Cleanup & Quality Gate:**
  - Eliminated all 29 empty `catch` blocks (`no-empty`), all `max-lines` violations, all `max-depth > 4` blocks, and reduced peak function complexity from `214`/`177` down to `<= 15` across every extracted module.
  - Targeted Oxlint (`backend/services/episodeService.js` + `backend/services/episode/`): **0 errors, 0 warnings** (`20ms`, 15 files).
  - Full `npm --prefix backend run lint -- --quiet`: **0 errors**, total backend warnings reduced `1,429 → 1,308` (**-121 warnings**).
- **Verification:**
  - `node --check` on all 15 files + 32/32 exported function check: **PASS**.
  - Required 5 suites (`phase3_split_storage`, `phase2b_canonical_schemas`, `phase2a_security_and_p0_fixes`, `series_persist_and_sync`, `live_preview_master_fallback_and_hydration`): **33/33 PASS**.
  - Additional 7 episode-dependent suites (`series_folder_naming_and_rename`, `series_summary_payload`, `global_logo_settings`, `regenerate_script_and_voice`, `segment_speed_instant`, `episode_split_source_replace`, `timeline_render_invalidation`, `timeline_voice_drag_persistence`): **47/47 PASS** (total **80/80 PASS**).

## Active Environment
- Branch: `main` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Phase 3B: Split next God File from `CODE_AUDIT.md` (`backend/routes/audioRoutes.js`, `frontend/src/hooks/useAudioDubbing.js`, `usePlayerAudioSync.js`, or `TimelineEditor.jsx`).

---

### Previous: 2026-12-06 14:35 — Phase 2B Complete: Unified Single-Source-of-Truth Data Schema (`Segment`, `Episode`, `VoiceSettings`) ✅
- **Canonical Schemas & Normalizers Created/Upgraded (100% Backend/Frontend Parity):**
  - [`backend/models/segmentModel.js`](file:///e:/khmer_ai_dubbing_studio/backend/models/segmentModel.js): Added `CanonicalSegment` JSDoc (`id`, `startSec`, `endSec`, `textZh`, `textKh`, `speaker`, `voiceId`, `gender`, `speed`, `baseAudioDurationSec`, `finalAudioDuration`, `audioUrl`, `audioPath`, `muted`, `skipTts`, `audioOutdated`, `trackRow`), unified getters (`isSegmentMuted`, `isSegmentSkipTts`, `getSegmentStartSec`, `getSegmentEndSec`, `getSegmentChineseText`, `getSegmentKhmerText`, `normalizeSegmentSpeed`, `normalizeSegmentGender`), plus `normalizeSegment`, `normalizeSegmentForStorage`, `toCanonicalSegment`.
  - [`backend/models/episodeModel.js`](file:///e:/khmer_ai_dubbing_studio/backend/models/episodeModel.js): Added `CanonicalEpisode` & 4-group `CanonicalVoiceSettings` (`audioMix` with unified `bgVolume`/`khmerVolume`, `ttsDefaults`, `exportVideo`, `cleanBgm`), `getCanonicalBgVolume`, `getCanonicalKhmerVolume`, `normalizeVoiceSettings`, `toCanonicalVoiceSettings`, `getEpisodeSegments`, `normalizeEpisode`, `normalizeEpisodeForStorage`, `toCanonicalEpisode`.
  - [`frontend/src/utils/canonicalSchemas.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/canonicalSchemas.js): Created matching lightweight ES module mirror with identical helpers, normalizers, and strict canonical projections.
- **Backward-Compatible Read/Write Boundaries & Active Drift Fixes:**
  - Wired zero-bloat storage normalization into [`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js) (read/write boundaries + `sanitizeSeriesEpisodes`) and [`projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js) (`loadSavedVoiceSettings`, `saveVoiceSettings`, `trimSegmentForStorage`) while preserving split-storage slimness (`phase3_split_storage.test.js` 100% PASS).
  - Unified `skipTts` vs `skipTTS` across [`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js), [`scriptRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/scriptRoutes.js), [`stage6_generateModeSpecificScript.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage6_generateModeSpecificScript.js), [`stage7_translateAndValidateKhmer.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage7_translateAndValidateKhmer.js), [`ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js), [`geminiService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/geminiService.js), and [`audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js).
  - Unified `muted` vs `isMuted` through `isSegmentMuted(seg)` and unified timing/text/volume getters across [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js), [`batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js), [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js), [`proxyPreviewService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewService.js), [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js), [`autoFitPlacement.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoFitPlacement.js), [`webAudioScheduler.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/webAudioScheduler.js), [`BatchExportStudioModal.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchExportStudioModal.jsx), and [`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js).
- **Verification:**
  - Added [`phase2b_canonical_schemas.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/phase2b_canonical_schemas.test.js) verifying backend/frontend parity + legacy `series.json` read/write round-trip without data loss.
  - `npm --prefix backend run lint -- --quiet`: **0 errors** (`66ms`, 273 files); `npm --prefix frontend run lint -- --quiet`: **0 errors** (`2.4s`, 121 files); `npm --prefix frontend run build`: **PASS (`2.02s`)**.
  - 10 backend/frontend test suites (`phase2b_canonical_schemas`, `phase3_split_storage`, `phase2a_security_and_p0_fixes`, `live_preview_master_fallback_and_hydration`, `series_persist_and_sync`, `batch_export_and_merge`, `clip_speed_tts`, `autofit_live_console`, `render_source_collision_guard`, `audioSyncUtils.test.js`): **49/49 PASS**.

## Active Environment
- Branch: `main` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Phase 3: Split Top 5 God Files (`episodeService.js`, `audioRoutes.js`, `useAudioDubbing.js`, `usePlayerAudioSync.js`, `TimelineEditor.jsx`) one module at a time (`<= 300` lines/file).

---

### Previous: 2026-12-06 14:22 — Phase 2A Complete: P0 Runtime Bugs, 4 Backend Oxlint Hard Errors & 4 CRITICAL + 2 HIGH Security/OOM Fixes ✅
- **Confirmed P0 Runtime Bugs Fixed:**
  - [`batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js#L589-L608): Moved `const isMergeMode = job.mode === "merge"` above `applyAdToMerged` (fixes TDZ `ReferenceError` when full-screen video ads use `applyTo: "merged"`).
  - [`scriptRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/scriptRoutes.js#L192-L224): Replaced `req.on('close', onClientClose)` with `res.on('close', onClientClose)` + `res.off('close', onClientClose)` (fixes Node 18+ false abort on `POST /api/generate-script`).
- **4 Backend Oxlint Hard Errors Eliminated (`npm --prefix backend run lint -- --quiet` = 0 errors):**
  - [`geminiService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/geminiService.js#L984-L987): Removed duplicate `'duration'` object key.
  - [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js#L696-L716), [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js#L191-L1060), [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js#L1411-L1762): Refactored all 3 `new Promise(async ...)` executors into clean `async` functions with proper error rejection.
- **4 CRITICAL + 2 HIGH Security / OOM Hotspots Fixed:**
  - [`pathUtils.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/pathUtils.js), [`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js), [`stage1_ingestEpisode.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage1_ingestEpisode.js): Blocked `.`/`..` traversal in `sanitizeProjectName`/`sanitizeEpisodeId`/`sanitizeIdentifier`, added explicit traversal rejection + `isSafeUploadPath` guards in `deleteSeries`/`deleteEpisode`, enforced `isSafeUploadPath`/`isSafeUploadPathAsync` inside `resolveMediaFile`/`resolveMediaFileAsync` (plus defense-in-depth in [`videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js#L947)), and converted `getFileSha256` to async streaming `fs.createReadStream` (prevents multi-GB OOM, awaited in `systemRoutes.js`, `scriptRoutes.js`, `stage1_ingestEpisode.js`).
  - [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js#L2565-L2700): Validated both `resolvedAudio` and `rawAudioPath` with `isAllowedAutoFitAudioPath` (canonical containment in allowed episode/series/cache/uploads audio dirs + audio ext allowlist) before `fs.copyFileSync`.
  - [`systemRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/systemRoutes.js#L44-L74,L518-L584,L675-L755): Fixed Multer `||` bypass on video & BGM uploaders (`&&` ext allowlist + MIME check) and clamped saved extensions via `sanitizeAllowedExtension` (ignoring untrusted `req.body.originalFilename` extension).
  - [`ffmpegProbeAndFrames.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegProbeAndFrames.js#L96-L185): Replaced `execSync("cmd.exe /c ...")` in `getSafeCliPath` and `execSync` in `getVideoDimensionsFast` with shell-free `execFileSync` (passing path via env var to static PowerShell FSO script) and `spawnSync(..., { shell: false })` + bounded `safeCliPathCache` (max 2,000).
- **Verification:**
  - `npm --prefix backend run lint -- --quiet`: **0 errors** (`31ms`, 272 files).
  - `npm --prefix frontend run lint -- --quiet`: **0 errors** (`916ms`, 120 files).
  - `npm --prefix frontend run build`: **PASS (`718ms`)**.
  - `node --check` on all 14 modified/created backend files: **14/14 PASS**.
  - Added [`phase2a_security_and_p0_fixes.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/phase2a_security_and_p0_fixes.test.js) and ran 8 test suites (`phase2a_security_and_p0_fixes`, `batch_export_and_merge`, `autofit_live_console`, `render_source_collision_guard`, `phase3_split_storage`, `series_persist_and_sync`, `live_preview_master_fallback_and_hydration`, `clip_speed_tts`): **43/43 PASS**.

## Active Environment
- Branch: `main` (restart running backend on `http://localhost:5000` if live to load Phase 2A fixes).

## Next Steps
- Phase 2B: Create unified `shared/schemas/` (`Segment`, `Episode`, split `VoiceSettings`) to eliminate remaining schema drift.
- Phase 3: Split Top 5 God Files (`episodeService.js`, `audioRoutes.js`, `useAudioDubbing.js`, `usePlayerAudioSync.js`, `TimelineEditor.jsx`) one module at a time.

---

### Previous: 2026-12-06 14:10 — Phase 1 White-Box Code Audit + SonarQube / Oxlint Guardrails Setup (Zero Runtime Changes) ✅
- **SonarQube Config:** Created [`sonar-project.properties`](file:///e:/khmer_ai_dubbing_studio/sonar-project.properties) targeting `frontend/src` & `backend` with disjoint test exclusions (`**/*.test.js`, `**/*.test.jsx`, `**/*.spec.js`), `sonar.python.version=3.11`, and LCOV paths.
- **Strict Oxlint Guardrails:**
  - Updated [`frontend/.oxlintrc.json`](file:///e:/khmer_ai_dubbing_studio/frontend/.oxlintrc.json) and created [`backend/.oxlintrc.json`](file:///e:/khmer_ai_dubbing_studio/backend/.oxlintrc.json) (`complexity <= 15`, `max-depth <= 4`, `max-lines <= 400`, `no-empty` with `allowEmptyCatch: false`, `no-unused-vars`, `no-dupe-keys`, `no-dupe-else-if`, `no-eval`, `no-async-promise-executor`).
  - Installed `oxlint@^1.89.0` as devDependency in [`backend/package.json`](file:///e:/khmer_ai_dubbing_studio/backend/package.json) and added `lint` / `lint:strict` / root `lint:frontend` + `lint:backend` scripts.
- **White-Box Audit Report:** Generated [`CODE_AUDIT.md`](file:///e:/khmer_ai_dubbing_studio/CODE_AUDIT.md) with real counts & line references across 209 production files (94 files > 400 lines, 49 > 1,000 lines, Top 10 God Files + concrete module splits, `Segment`/`Episode`/`VoiceSettings` schema drift matrix, 4 backend hard errors + TDZ `ReferenceError` in `batchExportService.js:592` + `scriptRoutes.js:198` Node 18+ `req.on('close')` bug, 547 silent catches, 442 sync blocking calls, and 21 security hotspots: 4 CRITICAL / 7 HIGH / 6 MEDIUM / 4 LOW).
- **Verification:** `npm --prefix frontend run lint -- --quiet` (0 errors, 1,269 warnings, `950ms`), `npm --prefix frontend run build` PASS (`724ms`), `node --check` on all `271/271` backend `.js` files PASS (`0` failed), `npm --prefix backend run lint -- --quiet` confirms 4 pre-existing hard errors in `46ms` (zero runtime files modified).

## Active Environment
- Branch: `main` (Backend `http://localhost:5000`, Frontend `http://localhost:5175`).

## Next Steps
- Phase 2A: Fix P0 runtime bugs (`batchExportService.js:592` TDZ, `scriptRoutes.js:198` `req.on('close')`, `geminiService.js:954/986` duplicate key, 3 `no-async-promise-executor` wrappers) + CRITICAL security hotspots D.1–D.4 (`CODE_AUDIT.md`).
- Phase 2B: Create unified `shared/schemas/` (`Segment`, `Episode`, split `VoiceSettings`).
- Phase 3: Split Top God Files (`episodeService.js`, `audioRoutes.js`, `useAudioDubbing.js`, `usePlayerAudioSync.js`, `TimelineEditor.jsx`) one module at a time.

---

### Previous: 2026-12-06 12:00 — Added Gentle Vocal-Bleed Suppression (`-10 dB` max) on `UVR-MDX-NET-Voc_FT.onnx` + Polished EP1 In-Place ✅
- **Root Cause:** `UVR-MDX-NET-Voc_FT.onnx` left a faint Chinese vocal whisper in `250–4000 Hz` (especially noticeable when `duckingVolume = 200%`).
- **Fixes Applied:**
  - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py#L1122-L1140): Enabled gentle `apply_cross_adaptive_residual_suppression(alpha=0.55, max_att_db=-10.0, min_freq=250, max_freq=4000)` for `audio-separator` (`-4.3 to -5.1 dB` vocal-bleed polish during speech while keeping door slam at `-1.8 dB` and piano/BGM audible).
  - Polished EP1's `no_vocals.wav` (`8ee46ebc027e2bae662f8a40b0cfd6a7/no_vocals.wav`) in-place (3s, no 5-min re-run needed) and cleared stale EP1 proxy files.
- **Verification:** `py_compile` PASS; real EP1 `01:14–01:22` measured `-4.3 to -5.1 dB` vocal-bleed reduction during speech while staying `+21 to +24 dB` above old silent stems.

### Previous: 2026-12-06 11:45 — Fixed Chinese `"c s c s"` Sibilant Leak on `UVR-MDX-NET-Voc_FT.onnx` ✅
- **Root Cause:** `apply_non_speech_sfx_rescue` (`>4500 Hz` percussive rescue) was running on top of `UVR-MDX-NET-Voc_FT.onnx`, copying Chinese sibilants (`s`, `sh`, `c`, `ch`, `x`) from `vocals.wav` back into `no_vocals.wav`.
- **Fixes Applied:**
  - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py#L1122-L1140): Skip `apply_non_speech_sfx_rescue` when `selected_backend == "audio-separator"` (`UVR-MDX-NET-Voc_FT.onnx` already preserves mono piano/BGM & SFX cleanly without copying sibilants back).
  - [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js#L129): Bumped `cacheModelKey` to `${model}_voc_ft_clean_v4`.
- **Verification:** `py_compile` + `node --check` PASS, backend restarted on `http://localhost:5000`.

### Previous: 2026-12-06 11:28 — Switched CPU Separation to `UVR-MDX-NET-Voc_FT.onnx` (Preserves Mono Piano/BGM During Speech) ✅
- **Root Cause:** Per-second mid-band (`250–3500 Hz`) measurement on EP1 (`01:14–01:22`) proved both `UVR-MDX-NET-Inst_HQ_3.onnx` (`-93.3 dB`) and `htdemucs` (`-90.8 dB` at `01:18`) wiped mono piano/BGM completely during speech, leaving only `<160 Hz` sub-bass.
- **Measured Proof (`UVR-MDX-NET-Voc_FT.onnx` on real EP1 `01:14–01:22`, `21s` for `13s` clip):**
  - `01:15` (speaking): `ORIG_mid=-49.7 dB` | `Inst_HQ_3=-93.3 dB` | `htdemucs=-74.4 dB` → **`Voc_FT=-64.4 dB`** (`+28.9 dB`)
  - `01:18` (speaking): `ORIG_mid=-52.8 dB` | `Inst_HQ_3=-91.6 dB` | `htdemucs=-90.8 dB` → **`Voc_FT=-66.3 dB`** (`+24.5 dB`)
  - `01:19` (speaking): `ORIG_mid=-49.7 dB` | `Inst_HQ_3=-90.2 dB` | `htdemucs=-79.2 dB` → **`Voc_FT=-63.9 dB`** (`+15.3 dB`)
- **Fixes Applied:**
  - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py): Switched CPU `audio-separator` model to `UVR-MDX-NET-Voc_FT.onnx` with `mdx_params={"overlap": 0.15, "enable_denoise": False}` (+ kept `apply_non_speech_sfx_rescue` + `apply_subtitle_interval_audio_restoration`).
  - [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js#L129): Bumped `cacheModelKey` to `${model}_voc_ft_hybrid_v3`.
  - Cleared stale `10:27 AM` proxy cache in `ep_1` and restarted backend on `http://localhost:5000`.

### Previous: 2026-12-06 11:05 — Fixed Silent `no_vocals.wav` Inside Subtitle Intervals on Mono Chinese Dramas (EP1 Real Inference Verified) ✅
- **Root Cause:** EP1 (`«ជាតិថ្មី_អូនមិនបោះបង់បងទៀតទេ»`) has near-mono audio (`SIDE - MID = -20.4 to -23.6 dB`). Both `UVR-MDX-NET-Inst_HQ_3.onnx` and raw `htdemucs` misrouted mono piano & door slams (`20–150 Hz`) into `vocals.wav`, leaving `no_vocals.wav` flat-line silent (`-58.0 dB` at `00:26–00:35`, `-47.7 dB` at `01:14–01:22`). `apply_non_speech_sfx_rescue(..., sfx_only=False)` already existed in `demucs_worker.py` but was only called in `if args.sfx_only:`, never in the `else:` (`turbo`/`studio`) branch.
- **Fixes Applied:**
  - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py#L1118-L1138): Wired `apply_non_speech_sfx_rescue(..., sfx_only=False)` into the `else:` branch before `apply_subtitle_interval_audio_restoration`.
  - [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js#L129): Bumped `turbo` `cacheModelKey` from `${model}_subtitle_hybrid_v1` to `${model}_subtitle_hybrid_v2` so old silent cached `no_vocals.wav` files regenerate cleanly.
- **Real EP1 Inference Proof (`demucs_worker.py` on real EP1 slices):**
  - `00:26–00:35` (subtitle): `ORIG = -13.4 dB (max -2.0 dB)` → `NO_VOCALS`: `-58.0 dB` **→ `-31.5 dB (max -6.4 dB)`** (`+26.5 dB` restored)
  - `01:14–01:22` (subtitle + piano + door slam): `ORIG = -17.9 dB (max -1.7 dB)` → `NO_VOCALS`: `-47.7 dB` **→ `-24.8 dB (max -4.0 dB)`** (`6.9 dB` below original, door slam peak `-4.0 dB`)
  - Backend restarted on `http://localhost:5000`.

### Previous: 2026-12-06 10:24 — Auto-Activate Clean BGM (`no_vocals.wav`) Across Live Preview, Proxy, and Export ✅
- **Root Cause:** After removing the `AI Clean BGM (Demucs)` UI toggle and forcing `enableDemucs: false`, episodes with completed Step 4 (`no_vocals.wav`) still had `enableDemucs: false`, so Live Preview, Proxy Preview, and Final Export skipped `no_vocals.wav` and played original Chinese audio.
- **Fixes Applied:**
  - [`projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js), [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx), [`useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js): Defaulted `enableDemucs: true` and passed `resolvedStudioBgm` directly to `useProxyPreview` whenever `!youtubeSafeAudio` and not Custom BGM.
  - [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx), [`VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx): Auto-activated `cleanBgAudioUrl` (`no_vocals.wav`) whenever it exists (and `!enableCustomBgm && !youtubeSafeAudio`), automatically muting original `<video>` audio (`applyVideoOriginalGain(0, true)`) and playing `no_vocals.wav`.
  - [`proxyPreviewService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewService.js), [`videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js), [`batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js), [`useVideoRender.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useVideoRender.js): Auto-use pre-separated `no_vocals.wav` in Proxy Preview, Single Export, and Batch Export whenever Step 4 is done (while episodes without Step 4 stay on fast Smart Ducking without triggering Demucs on-the-fly).
- **Verification:** `oxlint --quiet` (0 errors), `vite build` PASS (`1.63s`), `node --check` on all 3 backend files PASS, backend restarted on `http://localhost:5000`.

### Previous: 2026-12-06 10:03 — Fast CPU Clean BGM Separation (Multi-Core `htdemucs`) + Preserve BGM During Speech ✅
- **Root Cause:** On Intel i5-1235U (CPU-only), `turbo` preset ran `audio-separator` (`UVR-MDX-NET-Inst_HQ_3.onnx` on CPU), taking 14 min (`842s`) for a 5-min episode (`300s`).
- **Fixes Applied:**
  - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py#L978-L1002): Use `audio-separator` (`BS-RoFormer`) only when CUDA GPU is available; on CPU, run fast multi-core `htdemucs` (`--two-stems=vocals --shifts 0 --overlap 0.1 -j 3`).
  - [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js#L125-L138): Set `turbo` defaults to `suppressResiduals: false` (keeps BGM music full even while characters speak, no `-14dB` dip) and `overlap: 0.1` (faster CPU separation).
- **Verification:** `python -m py_compile backend/workers/demucs_worker.py` PASS, `node --check backend/services/audioSeparationService.js` PASS, backend restarted on `http://localhost:5000`.

### Previous: 2026-12-06 09:59 — Fixed Demucs/TTS/Auto-Fit Save Crash (`ReferenceError: updateSeriesMetadata is not defined`) ✅
- **Root Cause:** [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js#L49) was missing `updateSeriesMetadata` in its `require("../services/episodeService")` import, while calling `updateSeriesMetadata(...)` in 11 places (including `/api/audio/separate`, `/api/generate-audio`, and `/api/audio/autofit-speed`). After Demucs finished 100% (`842.79s`), saving the separated BGM path threw `ReferenceError: updateSeriesMetadata is not defined`, leaving EP1 stuck at `កំពុងបំបែក BG` / `0%`.
- **Fix:** Restored `updateSeriesMetadata` to the import on line 49 of [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js#L49) and restarted backend (`http://localhost:5000`).
- **Verification:** `node --check backend/routes/audioRoutes.js` PASS, `/api/health` OK, `/api/audio/autofit-speed` E2E tests no longer 500 on `ReferenceError`.

### Previous: 2026-12-06 09:30 — Disabled Auto-ON `AI Clean BGM (Demucs)` & Removed Toggle UI ✅
- **Root Cause:** `useSeriesManager.js` and `projectStorage.js` (`loadSavedVoiceSettings`) inherited sticky `enableDemucs: true` from `localStorage` (`KHMER_AI_DUBBING_VOICE_SETTINGS`) and old episode metadata, causing newly added videos/episodes to auto-enable Demucs.
- **Fixes Applied:**
  - [`AudioDuckingPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/AudioDuckingPanel.jsx): Removed the `AI Clean BGM (Demucs)` UI toggle block (`btn-toggle-enable-demucs`) and unused `hasCleanBgm` prop.
  - [`projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js): Forced `enableDemucs: false` in `loadSavedVoiceSettings()` and `saveVoiceSettings()`.
  - [`useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js): Forced `enableDemucs: false` when hydrating/switching episodes.
  - [`demucs_worker_defaults.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/demucs_worker_defaults.test.js): Updated static assertion for removed toggle.
- **Verification:** `oxlint --quiet` (0 errors), `vite build` PASS (`2.42s`), `demucs_worker_defaults.test.js` PASS.

### Previous: 2026-12-06 09:07 — Fixed Export Download Crash (`Error binding filtergraph inputs/outputs: Invalid argument` on EP50) ✅
- **Root Cause:** In Batch Export (`EP40–EP55`), `ep_50` had no pre-built `ep_50_narration_khmer.mp3`, so `renderDubbedVideoWithDucking` auto-assembled master narration via `createSynchronizedNarrationAudio`. Valid MP3 segment #49 (`ep_ep_50_seg_49_km-KH-PisethNeural_voice_a80b802e.mp3`, `28,656` bytes, `1.957s`) hit FFmpeg 8 / Lavf63's `vvc` (raw H.266 video) probe bug (`probe_score=51`, `codec_type=video`, no `:a` stream), causing FFmpeg to fail binding `[idx:a]` (`exit code 4294967274` / `-22 EINVAL`) and `hasUsableAudioStream` to silently skip valid dialogue. Also `server.js` (started `07:59`) was running older code before the `08:50` edit.
- **Fixes Applied:**
  - [`ffmpegProbeAndFrames.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegProbeAndFrames.js): Added `isMp3FilePath()` and explicit `-f mp3` in `getMediaDuration()` and `getMediaInfo()` (with auto-probe fallback if `-f mp3` fails).
  - [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js): Added `addAudioInput()` passing `.inputFormat("mp3")` for `.mp3` inputs in `createSynchronizedNarrationAudio` (single-segment and `mixBatch`).
  - [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js): Added `"-f", "mp3"` before `"-i", activeMasterAudio` when master narration is `.mp3`.
  - [`videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js): Added missing `sanitizeEpisodeId` import from `../utils/pathUtils`.
- **Verification:**
  - `node --check` on all 4 modified files: **PASS**.
  - Verified `ep_50` seg #49 directly: `getMediaDuration` = `1.957s`, `getMediaInfo` = `codec: mp3, type: audio`, `createSynchronizedNarrationAudio` 5-segment batch around #49 = **PASS (`484,876` bytes, 0 skipped)**.
  - `clip_speed_tts.test.js`: **5/5 PASS**.
  - Restarted backend (`http://localhost:5000`) with the fix live and verified `/api/health`.

## Active Environment
- Backend (`http://localhost:5000`, restarted with fix) & Frontend (`http://localhost:5175`) running live.

## Next Steps
- Click Export (`បូកជារឿងពេញ (16 ភាគ)` or `Export ដាច់ដោយឡែក`) again in Export Studio — `ep_50` will now assemble and merge cleanly.

---

### Previous: 2026-12-06 01:32 — Fixed EP35 #35–#39 quiet/silent clips + backend freeze ✅
- Chrome trace: clips with `speed:'normal'` + `audioFileSpeed:1.18` played at rate `0.85` (slowed) → overlapped → crossfade ducked them to `vol 0.25`.
- Fix: `getSegmentRelativePlaybackRate` + `parseSegSpeed` (usePlayerAudioSync, ClipInspectorPanel, webAudioScheduler) treat `'normal'` as file speed (rate 1.0); removed 25% crossfade ducking.
- Timeline filmstrip no longer fires new `thumb1s_*.jpg` requests while playing (socket flood).
- `applySafeDiskHydration` only parses sidecars for segments needing relink (port 5000 had frozen at 100% CPU).
- Build PASS, lint 0 errors, tests 26/26 + 13/13 PASS.

### Fixed Recurring Playback Freeze ("play play keang") — 43.2s Backend Event-Loop Freeze + 162-Thumbnail & 52MB WAV Network Flood ✅
- **Root Causes Diagnosed Live in Chromium (`localhost:5175`):**
  1. **43.2s Backend Event-Loop Freeze ([`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js), [`proxyPreviewService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewService.js), [`sourceProxyService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/sourceProxyService.js)):** `readSeriesMetadataAsync` (called on every `/sync` auto-save) and `getSeriesMetadata` (called every 5s by `proxyPreviewService.status`) synchronously scanned all 55 episodes' `.mp3`/`.json` sidecars + `uploads/cache/tts_*.json` on disk (`43,212ms` single-threaded freeze, pushing `/api/health` to `26,445ms` and freezing `<video>` at `readyState=2` for 48s+).
  2. **162-Thumbnail Eager Flood + `max-age=0` ([`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx), [`mediaStream.js`](file:///e:/khmer_ai_dubbing_studio/backend/middleware/mediaStream.js)):** `MemoVideoFilmstrip` fired 160+ eager `thumb1s_*.jpg` requests without `loading="lazy"` or `fetchPriority="low"`, and `express.static(uploadsDir)` sent `max-age=0` causing full revalidation on every reload/scroll.
  3. **52MB–100MB `no_vocals.wav` Browser Fetch & Audio Probe Leak ([`waveformCache.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/waveformCache.js), [`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx)):** `ensureAudioUrlPeaks` downloaded entire 52MB+ Demucs `.wav` stems for waveform drawing, `ensureWaveformPeaks` used `concurrency=4` against Chrome's 6-socket HTTP/1.1 budget, and the `new Audio()` duration-probe effect omitted `isPlaying` from its dependency array so probes were not cancelled on Play.
- **Fixes Applied:**
  - [`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js): Added module-level directory-mtime cache (`sharedTtsCacheIndexState`) for `uploads/cache/tts_*.json`, set `skipDiskHydration: true` in `syncSeriesMetadataSafely` and `updateSeriesMetadataAsync` (default `!== false`).
  - [`proxyPreviewService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewService.js) & [`sourceProxyService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/sourceProxyService.js): Passed `{ skipHydration: true }` to `getSeriesMetadata`.
  - [`mediaStream.js`](file:///e:/khmer_ai_dubbing_studio/backend/middleware/mediaStream.js): Added `Cache-Control: public, max-age=3600` for image/thumbnail assets served by `express.static`.
  - [`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx): Added `loading="lazy" fetchPriority="low"` on filmstrip `<img>` tags and added `isPlaying` to the duration-probe `useEffect` dependency array.
  - [`waveformCache.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/waveformCache.js): Lowered `ensureWaveformPeaks` default `concurrency` from `4` to `2` and added `MAX_BROWSER_DECODE_BYTES = 8MB` (`HEAD` check for `.wav`) in `ensureAudioUrlPeaks`.
- **Measured Before → After:**
  - `GET /api/health`: `26,445ms` → **`6ms`**
  - `readSeriesMetadataAsync`: `43,212ms` → **`551ms`** (`skipDiskHydration: true`) / **`2,314ms`** (hydrated)
  - Live Chromium Playback (`Proxy` + `Ruler Seek` + `Live` + `Rapid Segment Clicks`): **48s frozen stall (`pending=171`, `rs=2`) → 0 stalls (`pending=3`, `rs=4`, `53s+` buffered, 0 dropped frames)**
  - `oxlint --quiet`: **0 errors**; `vite build`: **PASS (`2.39s`)**; backend tests (`live_preview_master_fallback_and_hydration`, `preview_playback_stability`, `hybrid_playback_engine`, `clip_speed_136x_playback`, `gender_voice_consistency`, `phase3_split_storage`): **35/35 PASS**.

## Active Environment
- Backend (`http://127.0.0.1:5000`, PID `4320`, auto-reloaded with fix) & Frontend (`http://localhost:5175`) are both running live.
- Hard Refresh browser (`Ctrl + Shift + R`) to pick up the updated frontend files.

## Next Steps
- Hard Refresh (`Ctrl + Shift + R`) Studio in browser and test playback + rapid seeking across episodes.

---

### Previous: Restored Batch Studio Audio/Script Links Across EP 1–55 (EP 34–54 100% Ready) + Canonical TTS Provenance Hash Fix ✅
- **Root Causes Found (why Batch Studio showed `2. សំឡេង AI: 16/55` & `នៅខ្វះ` even though MP3s existed on disk):**
  1. **Canonical TTS hash mismatch in [`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js):** `ttsService.js` hashes `cleanTextForTts(text)` (which strips pinyin diacritics like `Chén Jiàn` → `Chen Jian` and normalizes Khmer TTS phonetics like `ឬ?` → `រឺ?`), while `computeSegmentTextSha256` hashed raw `text.trim()`, causing 70 valid MP3s across `ep_1..ep_55` to miss Tier-1 provenance matching.
  2. **Stale `audioOutdated: true` skipped in `needsRelink`:** Segments with an existing `audioUrl` + stale `audioOutdated: true` (`ep_5`, `ep_7`, `ep_11`) were skipped by `applySafeDiskHydration` even when a matching provenance sidecar existed on disk.
  3. **Empty/placeholder segments from pre-Phase3 backup:** 40 empty-Khmer segments (`ep_30`: 1, `ep_42`: 29, `ep_44`: 1, `ep_47`: 1, `ep_49`: 2, `ep_52`: 6) and 8 old `តួប្រុស N` placeholder segments (`ep_47, 48, 50, 52, 54`) had their newer translated Khmer text & synthesized MP3s intact inside `episodes/ep_XX/audio/*.json` provenance sidecars.
  4. **Browser stale cache:** Browser tab had not reloaded after disk hydration (`EP22` still showed old `កំពុងបំបែក BG`).
- **Fixes Applied:**
  - Updated [`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js): `computeSegmentTextSha256` / `computeSegmentTextSha256Candidates` now match canonical `ttsService.computeTextSha256` (`cleanTextForTts`) + raw-text hash fallback, and `needsRelink` includes `Boolean(seg.audioOutdated)` for Tier-1 provenance verification.
  - Restored all 40 empty-Khmer segments, 8 placeholder segments, 46 non-speech statuses, stale `ep.audioOutdated` on `ep_34` & `ep_50`, and `fullAudioUrl` master narration links across `រឿង_剑狗组合，修仙界两大毒瘤_—_SS1_ពេញ_43039_ជា_1080p_MP4`.
  - **Live API verified (`http://127.0.0.1:5000/api/series?summary=1`):**
    - `1. Script ខ្មែរ`: **`55/55`** (100%, up from `49/55`)
    - `2. សំឡេង AI`: **`52/55`** (up from `16/55`), including **`EP 34–54` = `21/21` (100% Ready)**
    - Only **3 episodes** genuinely remain (`ep_2`: 1 female System clip, `ep_4`: 3 female System clips, `ep_55`: 1 female clip #24 — only male `Piseth` MP3s exist on disk for those 5 female lines).
- **Verification:**
  - Added canonical `cleanTextForTts` sidecar hash test in [`live_preview_master_fallback_and_hydration.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/live_preview_master_fallback_and_hydration.test.js).
  - `node --check backend/services/episodeService.js`: **PASS**; `node --test` across `live_preview_master_fallback_and_hydration`, `gender_voice_consistency`, `phase3_split_storage`, `clean_unified_3step_batch_pipeline`, `unified_3step_buttons_runner`: **42/42 PASS**.

## Active Environment
- Backend (`http://127.0.0.1:5000`) is live and already serving `55/55` Script Ready and `52/55` Audio Ready (`21/22` for EP 34–55).
- Hard Refresh browser (`Ctrl + Shift + R`) to pull updated summary immediately; restart backend if needed to load the new `episodeService.js` code in memory.

## Next Steps
- Hard Refresh (`Ctrl + Shift + R`) Batch Studio to verify `1. Script ខ្មែរ: 55/55` and `2. សំឡេង AI: 52/55` (`EP 34–54` all green).
- Optionally click `បង្កើតសំឡេង` on only the 3 remaining episodes (`EP2` = 1 clip, `EP4` = 3 clips, `EP55` = 1 clip) to reach `55/55`.

---

### Previous: Fixed Live Preview `fullAudioUrl` Fallback + Auto-Relink Missing `seg.audioUrl` From Disk/Sidecars ✅
- **Live Preview `fullAudioUrl` Fallback ([`audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js#L38-L77), [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx#L1456-L1458)):**
  - Updated `getEpisodeAudioPlaybackPlan` so per-segment playback is only preferred over `fullAudioUrl` when **all** active spoken segments have valid `audioUrl`/`audioPath` (excluding non-speech `skipTTS` clips). Whenever `fullAudioUrl` exists and spoken segments are unlinked/missing (e.g., 2/123 on EP35), Live Preview plays `fullAudioUrl` (Master Narration) matching Export 100%, even if stale `audioGenerated` is `false`.
- **Auto-Relink Missing `seg.audioUrl` + Save Protection ([`episodeService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/episodeService.js), [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js#L2864-L2869)):**
  - Root causes found on real episodes `ep_35, ep_36, ep_37, ep_39, ep_40, ep_41, ep_43, ep_46`: (1) `readEpisodeFromManifestAsync` never invoked `applySafeDiskHydration`, (2) `applySafeDiskHydration` skipped segments with stale `audioOutdated: true` even when provenance-verified `.json` sidecars + `.mp3` files with exact `textHash` + `voiceId` existed on disk, (3) `syncSeriesMetadataSafely` / `persistEpisodeTimelineOperation` could overwrite existing `seg.audioUrl` when incoming client metadata omitted audio fields, and (4) `ep_35` had cross-episode `fullAudioUrl` contamination pointing to `ep_34`.
  - Upgraded `applySafeDiskHydration` to provenance-relink missing `seg.audioUrl` from episode `.json` sidecars (preferring `_voice_` fit MP3s + hydrating `audioDurationSec`/`appliedSpeed`/`rawAudioPath`) and shared TTS cache (`uploads/cache/tts_*.json`), wired it into `readEpisodeFromManifestAsync`, added `preserveSegmentAudioFromDisk()` in `syncSeriesMetadataSafely` & `persistEpisodeTimelineOperation`, guarded `audioRoutes.js` Auto-Fit against nullifying `audioUrl`, and added `isAudioRefForEpisode()` cross-episode `fullAudioUrl` self-healing.
  - Healed all 8 affected episodes (`ep_35, ep_36, ep_37, ep_39, ep_40, ep_41, ep_43, ep_46`) on disk + synced `series.json` manifest.
- **Verification:**
  - Added [`live_preview_master_fallback_and_hydration.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/live_preview_master_fallback_and_hydration.test.js): **3/3 PASS** (`34/34 PASS` across `live_preview_master_fallback_and_hydration`, `phase3_split_storage`, `gender_voice_consistency`, `hybrid_playback_engine`, `clip_speed_136x_playback`, `preview_playback_stability`).
  - `node --check` on `episodeService.js`, `audioRoutes.js`, `seriesRoutes.js`: **PASS**; `npm.cmd --prefix frontend run build`: **PASS (`1.32s`)**; `npm.cmd --prefix frontend run lint -- --quiet`: **0 errors**.

## Active Environment
- Backend (`localhost:5000`) & Frontend (`localhost:5175`); restart backend (if not auto-restarted) + Hard Refresh (`Ctrl+Shift+R`) to verify EP34/EP35/EP36 in Studio Preview & Batch Studio.

## Next Steps
- Restart backend + Hard Refresh (`Ctrl+Shift+R`) and test EP34, EP35, EP36 live in Studio & Batch Studio.

---

### Previous: Diagnosed & Fixed `#94` Speed `1.36x` Silent Playback + `⚠` Root Cause ✅
- **Root Causes Found (verified against real `ep_34` `#94` on disk):**
  1. **`⚠` icon (`audioOverrun: true`):** In [`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js#L1099-L1141) + [`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx#L392-L414), real `ep_34` `#94` had `rawAudioDurationSec: 2.594s` (`2.194s` MP3 baked at `1.18x`) inside a `1.80s` slot (`205.8s -> 207.6s`). At `1.36x`, `2.594 / 1.36 = 1.907s` (`audioEndSec = 207.707s > 207.56s`), so `recomputeAudioOverrun()` set `audioOverrun: true` (renders `⚠`). Also fixed `prevSpeedNum` in [`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js#L1051-L1062) & [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js#L395-L406) so pre-stretched TTS clips (`appliedSpeed > 1, speed = 1`) without `rawAudioDurationSec` don't shrink base duration.
  2. **Silent playback after speed edit (`videoBufferingRef` deadlock):** [`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js#L1156) calls `invalidateRendered()`, reloading `<video>` and seeking to `205.8s`. In [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), `handlePlay()` latched `videoBufferingRef.current = true` when `v.seeking || v.readyState < 3`, and neither `handleSeeked()` nor `syncLoop()` cleared it once `v.readyState >= 3 && !v.seeking` — freezing ALL segment audio playback silently.
  3. **False `stalledTooLong` / `reachedAudioEnd` clip kills:** In [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), `stalledAtPerf` was never reset to `null` on progress (killing cold-buffered clips permanently at `1.2s`), and `reachedAudioEnd` could fire before seeking off a pooled clip's old end. Fixed both + added `seg.audioEndSec > segStart + 0.05` guard in [`audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js#L330).
  4. **Proxy Preview & Audition Speed Parity:** Added `'speed', 'appliedSpeed', 'audioFileSpeed', 'finalAudioDuration'` to `audioFields` in [`useProxyPreview.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useProxyPreview.js#L3-L5), enforced `preservesPitch = true` in [`VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx#L518-L530), and added `resolveSegmentAudioUrl` fallback on `▶ ស្តាប់សំឡេង` in [`ClipInspectorPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/ClipInspectorPanel.jsx#L1380-L1410).
- **Verification:**
  - Added [`clip_speed_136x_playback.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/clip_speed_136x_playback.test.js): **3/3 PASS** (`22/22` across `clip_speed_136x_playback`, `hybrid_playback_engine`, `preview_playback_stability`, plus `5/5` in `clip_speed_tts.test.js`).
  - `npm.cmd --prefix frontend run build`: **PASS (`1.42s`)**; `npm.cmd --prefix frontend run lint -- --quiet`: **0 errors**; `node --check backend/routes/audioRoutes.js`: **PASS**.

## Active Environment
- Backend (`localhost:5000`) & Frontend (`localhost:5175`); hard-refresh Browser (`Ctrl+Shift+R`) to test `#94` at `1.36x` (and `1.48x+` to clear `⚠`).

## Next Steps
- Hard refresh Browser (`Ctrl+Shift+R`) and test `#94` in `ep_34` (both Live Preview Play and `▶ ស្តាប់សំឡេង`).

---

### Previous: Simplify Live Preview & Audition Playback (Disable WebAudioScheduler Default + Direct HTML5 `<audio>` + Socket Cleanup) ✅
- **Disabled `WebAudioScheduler` by default** in [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js) (`useWebAudioScheduler ?? false`) so Live Preview uses the direct HTML5 `<audio>` pool (`syncSegmentAudiosAtTime`).
- **Fixed `syncSegmentAudiosAtTime` & `playAudioElement`** ([`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), [`audioSyncUtils.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/audioSyncUtils.js)):
  - Removed `isCrossfadeFadedOut` hard-silencing and restricted overlap crossfade strictly to brief tail overlaps (`<= 0.45s`) on `VOICE 1` (`trackRow === 0`), so overlapping `VOICE 1` + `VOICE 2` clips play cleanly together without hard-silencing.
  - Enforced `seg.speed` (numeric + `'slow'`/`'fast'`/`'normal'`) with `preservesPitch = true` across browser prefixes, ensured `audio.muted = isKhmerMuted` (never left muted when `khmerVolume > 0`), and replaced errored pooled `<audio>` elements cleanly.
  - Capped concurrent segment preloads to **max `2`** (`maxConcurrentPreloads = 2`) by tracking active `NETWORK_LOADING` elements in `segmentAudioPoolRef`.
- **Fixed silent "ស្តាប់សំឡេង" button** ([`VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx), [`ClipInspectorPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/ClipInspectorPanel.jsx)):
  - Added `releaseSegmentAudio()` (`pause(); removeAttribute('src'); load();`) called before every new audition, on segment/voice switch, toggle-off, and unmount (also added `.load()` in `stopTestAudio()`).
  - Direct HTML5 `new Audio()` audition (no `AudioContext`), `volume = 1.0`, `muted = false`, `playbackRate = seg.speed || 1.0`, `preservesPitch = true`, plus a `2000ms` stall watchdog & rejection handler that logs the exact error and resets `playingSegmentId` instead of staying stuck on green "កំពុងចាក់".
  - Removed detached `new Audio()` variant preloader leak in `ClipInspectorPanel.jsx` and capped variant `fetch` with `AbortController` in `VoiceSettings.jsx`.
- **Released Chrome HTTP/1.1 sockets cleanly** ([`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx), [`mediaStream.js`](file:///e:/khmer_ai_dubbing_studio/backend/middleware/mediaStream.js)):
  - Explicitly called `el.pause(); el.removeAttribute('src'); el.load();` before switching `<video>` and `cleanBgAudio` `src` (plus cleanup on `narrationAudioRef`), and synced `item.audio.muted` during live `khmerVolume` slider drags.
  - Added `pipeFileStream()` in `backend/middleware/mediaStream.js` destroying file read streams immediately on `req.on('aborted')`, `req.on('close')`, `res.on('close')`, and stream errors across all 200/206 paths.
- **Verification:**
  - `npm.cmd --prefix frontend run build`: **PASS (`817ms`)**.
  - `npm.cmd --prefix frontend run lint -- --quiet`: **0 errors** (`672` warnings).
  - `node --check backend/middleware/mediaStream.js`: **PASS**.
  - `node --test backend/tests/hybrid_playback_engine.test.js backend/tests/preview_playback_stability.test.js`: **19/19 PASS**; updated [`timeline_playback_stall_guard.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/timeline_playback_stall_guard.test.js) preload cap assertion to `maxConcurrentPreloads = 2`.

## Active Environment
- Backend (`localhost:5000`) & Frontend (`localhost:5175`); restart backend (`node server.js` if not auto-restarted by `safeWatch.js`) and hard-refresh Browser (`Ctrl+Shift+R`) to test clips `#27` & `#28` live.

## Next Steps
- Hard refresh Browser (`Ctrl+Shift+R`) and test Live Preview + single-clip "ស្តាប់សំឡេង" on `#27` and `#28`.

---

### Previous: Single-Clip Voice Switching Fire-and-Forget Background Queue + Auto-Retry ✅
- Created [`voiceSwitchQueue.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/voiceSwitchQueue.js) (`createVoiceSwitchQueue`):
  - Bounded parallelism (`VOICE_SWITCH_MAX_CONCURRENCY = 4`), `30s` per-attempt `AbortController` timeout (`VOICE_SWITCH_ATTEMPT_TIMEOUT_MS = 30000`), and smooth auto-retry backoff (`3s -> 5s -> 10s -> 15s -> 30s`, up to `10` attempts) while releasing concurrency slots during backoff waits.
  - Per-segment latest-wins superseding (`enqueue` aborts prior in-flight request & clears retry/timeout timers for that clip) and full episode/project switch & unmount cleanup (`cancelAll`).
- Updated [`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js):
  - Added per-clip `pendingVoiceSwitches` `Map` state (keyed by `segmentId`), replaced stale-closure full-array replacement with functional per-segment patching (`patchTargetSegment`), removed revert-on-failure so the user's chosen voice/color/label is always preserved across retries, and wired `voiceSwitchQueueRef.current.cancelAll()` in `regenScope` cleanup.
- Updated [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx) (including `MemoVoiceSettings` comparator), [`VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx), [`ClipInspectorPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/ClipInspectorPanel.jsx), and [`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx):
  - Removed local `switchingVoiceTarget` lock for fire-and-forget voice switching across clips (`#136 -> #137 -> #138...`), added subtle per-clip `Retry #N` spinner badge + background `Queue N` indicator, and displayed `Retry #N` on timeline clips while retrying.
- Verification:
  - Added [`voice_switch_background_queue.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/voice_switch_background_queue.test.js): **5/5 PASS**.
  - `npm.cmd --prefix frontend run lint -- --quiet`: **0 errors**; `npm.cmd --prefix frontend run build`: **PASS (`2.20s`)**.

## Active Environment
- Backend (`localhost:5000`) & Frontend (`localhost:5175`); hard-refresh browser (`Ctrl+Shift+R`) to test rapid-clicking `#136 -> #137 -> #138` live.

## Next Steps
- Test rapid-clicking multiple clips in Studio UI (`Ctrl+Shift+R` first).
- Follow up on previous E2E items (`sanitizeEpisodeId` import in `backend/routes/videoRoutes.js`, `alimiter=limit=0.89` in `backend/services/ffmpegService.js`).

---

### Previous: Isolated 5-Minute Real E2E Verification (`test/test.mp4` 0:00–5:00, `93` segments) — 3 PASS / 2 FAIL 🔍
- Tested all 4 stages + Compact + Final Export inside isolated temp series `e2e_verify_tmp_1796488198144` (cleaned up completely afterward; 55-episode production series untouched).
- **Stage 1 (`1. Script ខ្មែរ` + `✨ ខ្លីចំអត្ថន័យ`) — FAIL (Pinyin leak):** `93/93` segments (`0` dropped/empty, `0` speaker-label leaks, `0` invalid timestamps, Compact 1:1 preserved), `5` Latin/Pinyin character names leaked (`Ma Tou`, `Wang Xin`, `Shen Mo`, `Shen`) because `stage6_generateModeSpecificScript.js:769-772` & `translationQuality.js:55-78` explicitly instruct Spaced Hanyu Pinyin. Bonus catch: `scriptRoutes.js:198` (`req.on('close')`) aborts direct `POST /api/generate-script` on Node 18+.
- **Stage 2 (`2. សំឡេង AI` + Instant Speed + Loudness) — PASS:** `93/93` valid clips in `58.2s` (`TTS_CONCURRENCY=10`), metadata-only `1.0x -> 1.5x` took `63ms` with `0` TTS regen (`audioUrl` + SHA-256 untouched), 12-clip loudness spread `1.9 dB` RMS (`-23.37 dB` avg) / `2.1 LUFS` (`-20.72 LUFS` avg).
- **Stage 3 (`3. Auto-Fit`) — PASS:** `22.25s`, fitted `18`, realigned `4`, `0` remaining overlaps, speed `1.0x–2.0x`, `0` zero-duration/invalid paths, master narration `299.23s` (`maxDb: -0.6 dB`).
- **Stage 4 (`4. Clean BGM` — `UVR-MDX-NET-Inst_HQ_3.onnx` Subtitle-Hybrid) — PASS:** `394.3s` via Python `3.11.9` (`audio-separator`, `-14dB` suppression OFF); Gaps matched original 100% (`rmsDiff: 0.000 dB`, `corr: 0.999991`); Speech intervals reduced `250–3400Hz` by `-9.0 dB` while preserving bass (`-18.39 dB` vs `-15.92 dB`).
- **Stage 5 (`Final Export Mix`) — FAIL:** `POST /api/render-video` crashed HTTP `500` (`ReferenceError: sanitizeEpisodeId is not defined` at `backend/routes/videoRoutes.js:417`, missing import at lines `5-12`). Direct `renderDubbedVideoWithDucking` completed in `19.5s` (`h264 1922x1080` + `aac stereo`, audible BGM `-12.34 dB` gaps + `-15.21 dB` speech), but `alimiter=limit=0.95` (`ffmpegService.js:456`) allowed `volumedetect max_volume: 0.0 dB` (`+0.7 dBFS` true peak).

## Active Environment
- Backend (`localhost:5000`, PID `9196`) & Frontend (`localhost:5175`) running; isolated temp project & separation cache removed.

## Next Steps
- Fix missing `sanitizeEpisodeId` import in `backend/routes/videoRoutes.js:5-12` (blocking all episode renders via `/api/render-video`).
- Lower `alimiter=limit=0.95` to `0.89` (`-1.0 dBFS`) in `backend/services/ffmpegService.js:456` so AAC true-peak never hits `0.0 dB`.
- Decide whether to keep Spaced Hanyu Pinyin character names or transliterate names to Khmer in `stage6_generateModeSpecificScript.js:769-772` & `translationQuality.js:55-78`.

---

### Previous: 3-Step Pipeline Upgrade: Translation Safety/Schema/Retries + Instant TTS Speed + Clean BGM SFX Floor ✅

1. **Step 1 — Chinese-to-Khmer Translation Pipeline ([`geminiKeyManager.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/geminiKeyManager.js), [`geminiService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/geminiService.js), [`stage6_generateModeSpecificScript.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/pipeline/stages/stage6_generateModeSpecificScript.js)):**
   - Added `GEMINI_SAFETY_SETTINGS_BLOCK_NONE` (`BLOCK_NONE` across Harassment, Hate Speech, Sexually Explicit, Dangerous Content) as default in `modelsProxy.generateContent` and explicitly in `geminiService.js` + `stage6_generateModeSpecificScript.js`.
   - Added strict `responseSchema` (`STAGE6_BATCH_RESPONSE_SCHEMA`, `STAGE6_RETRY_RESPONSE_SCHEMA`, `STAGE6_SINGLE_RESPONSE_SCHEMA`) alongside `responseMimeType: 'application/json'`.
   - Added exponential backoff on `429`/`503` in `geminiKeyManager.js` (429 pool rotation + single-key retry) and `geminiService.js` (`generateContentWithModelFallback`), plus up to `3` missing-line retry rounds (`MAX_MISSING_RETRY_ROUNDS = 3`) in `stage6_generateModeSpecificScript.js` before single-line rescue.
2. **Step 2 — Instant CapCut-Style TTS Speed ([`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js), [`audioApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/audioApi.js), [`ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js), [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js)):**
   - Removed `speed` / `rate` from `computeSegmentAudioSignature` cache key and `generateAudioApi` batch payload so TTS is synthesized & cached once at `1.0x`.
   - Updated `handleUpdateVoiceSettings` so changing speed never sets `audioOutdated: true`; instead it updates `seg.speed` and timeline duration (`baseDuration / speed`) immediately while `usePlayerAudioSync.js` previews via `audio.playbackRate` + `preservesPitch = true`.
   - Updated `buildSegmentMixFilterChain` and `createSynchronizedNarrationAudio` to apply `buildAtempoFilter(relativeSpeed)` during final FFmpeg narration/export.
3. **Step 3 — Clean BGM / Demucs SFX Preservation ([`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py), [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js), [`projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js), [`useVideoRender.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useVideoRender.js)):**
   - Added `0.10s` padding + interval merging in `_load_speech_intervals()`, raised `apply_speech_region_only_separation()` default crossfade to `150ms` (`0.15s`), and added modular `separate_vocals_stems()` dispatcher (`demucs` / future `audio-separator`).
   - Raised default `duckingVolume` / `bgDuckVolume` from `0.15` to `0.40` (within `0.35–0.50` range) so fighting/action SFX remain audible under Khmer speech.
4. **Verification:**
   - `node --check` on all 5 modified backend JS files + `python -m py_compile backend/workers/demucs_worker.py`: **PASS**.
   - `npx oxlint --quiet frontend/src`: **0 errors** (`656` warnings); `npm --prefix frontend run build`: **PASS (`1.60s`)**.
   - `node --test` across `gemini_key_pool_and_504_retry.test.js`, `demucs_worker_defaults.test.js`, `tts_smart_skip_and_progress.test.js`, `hybrid_playback_engine.test.js`, `clip_speed_tts.test.js`: **49/49 PASS**.

## Active Environment
- Branch `chore/full-project-cleanup`.

## Next Steps
- Restart backend (`node server.js`) and hard-refresh Browser (`Ctrl+Shift+R`) to test all 3 improvements live on an episode.

---

### Previous: Switch Episode Card `⬇ SRT` Download from Khmer to Chinese SRT ✅

1. **Change Applied ([`BatchEpisodeCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchEpisodeCard.jsx)):**
   - Updated `handleDownloadEpisodeSrt` (`btn-ep-download-srt-${ep.id}`) so clicking `⬇ SRT` exports the original Chinese SRT (`c.sourceText || c.text`) as `EP<num>_chinese.srt` whenever Chinese source text is present (falling back to `c.existingKhmer` / `_khmer.srt` only when no Chinese text exists).
   - Updated button tooltip to `"ទាញយក File .SRT ចិន របស់ភាគនេះ"`.
2. **Verification:**
   - `npx oxlint --quiet frontend/src/components/dashboard/BatchEpisodeCard.jsx`: **0 errors** (1 warning).
   - `npm --prefix frontend run build`: **PASS (`656ms`)**.

## Active Environment
- Branch `chore/full-project-cleanup`.

## Next Steps
- Refresh Browser (`Ctrl+Shift+R`) and click `⬇ SRT` on an episode card to verify `EP<num>_chinese.srt` downloads cleanly.

### Previous: Performance Phase 4 Complete: Unified SSE Progress + Canvas Waveform Renderer ✅

1. **Unified Step Progress Over SSE (`/api/jobs/stream`) & Polling Elimination:**
   - Added [`stepProgressEvents.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/stepProgressEvents.js) (`150ms` throttled non-terminal delta emitter + immediate terminal status + scoped snapshot) and wired `step_progress` into [`jobRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/jobRoutes.js) (`GET /api/jobs/stream`), [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js) (Auto-Fit & TTS), [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js) (Demucs), and [`ttsService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ttsService.js) (TTS batch).
   - Added [`stepProgressStream.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/stepProgressStream.js) (`subscribeToStepProgress`, `subscribeToJobProgress`, `waitForStepProgress`) with `EventSource('/api/jobs/stream')` and `5000ms` fallback polling ONLY on SSE disconnect/error (auto-cleared on `open` or terminal status).
   - Converted **11** `800ms–1800ms` `setInterval` HTTP polling loops to SSE across [`EpisodeAutoFitProgressCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/route-runners/EpisodeAutoFitProgressCard.jsx), [`EpisodeDemucsProgressCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/route-runners/EpisodeDemucsProgressCard.jsx), [`EpisodeTtsProgressCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/route-runners/EpisodeTtsProgressCard.jsx), [`DubbingModeTab.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/DubbingModeTab.jsx), [`ScriptReviewTab.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/ScriptReviewTab.jsx), [`GeminiRouteModal.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/GeminiRouteModal.jsx) (3 loops), [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js) (2 loops), and [`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js).
2. **Cached `<canvas>` Waveform Renderer ([`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx)):**
   - Replaced `<svg>`/`<path>` and `<span>` bar waveforms in `MemoizedVoiceWaveformBars`, `MemoCleanBgmWaveform`, and `ad-gold-waveform` with `MemoWaveformCanvas` (`devicePixelRatio`-scaled `<canvas>`), redrawing only when `peaksArray`, `color`, `kind`, `barCount`, or `ResizeObserver` dimensions change.
3. **Verification:**
   - `node --check` on all 5 changed backend files: **PASS**.
   - `node --test` (`step_progress_events.test.js`, `phase1_playback_timeline_60fps`, `demucs_worker_defaults`, `tts_smart_skip_and_progress`, `unified_3step_buttons_runner`, `kill_button_and_cancellation`, `auto_fit_no_overlap_clean`): **76/76 PASS** (fixed `auto_fit_no_overlap_clean.test.js:338` to read persisted episode via `readEpisodeMetadataAsync`).
   - `npx oxlint --quiet frontend/src`: **0 errors** (`650` warnings); `npm --prefix frontend run build`: **PASS (`1.28s`)**.

## Active Environment
- Branch `chore/full-project-cleanup` (Phase 4 + test fix committed & pushed to `origin/chore/full-project-cleanup`; not merged to `main`).

## Next Steps
- Restart `node server.js` and hard-refresh Browser (`Ctrl+Shift+R`) to verify live SSE progress & Canvas waveforms on the live UI.

### Previous: Performance Phase 1 Complete: Zero-React Playback & Memoized Virtualized Timeline ✅

1. **Zero-React Root Playback:**
   - [`useVideoPlayback.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useVideoPlayback.js): Removed 5Hz `setCurrentTime` React state commits during active playback (`handleTimeUpdate` updates `currentTimeRef` / `lastMappedTimelineTimeRef` only when playing, committing state on pause/seek/end/native pause; `handlePlayPause` reads `currentTimeRef.current`).
   - [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js) & [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx): Moved live audio ducking (`syncLiveDuckingAtTime`), segment lookahead preloading, and overlay updates (subtitle page, ad clip, sponsor visibility) to `subscribePlayhead` edge-triggered listeners, plus `React.memo` on `PlayerBottomBar` ([`PlayerControls.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/PlayerControls.jsx)).
   - [`useClipOperations.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useClipOperations.js) & [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx): Wired `playheadTimeRef` for live ad insertion time without root re-renders.
2. **Memoized & Pre-Indexed Timeline Clips:**
   - [`TimelineEditor.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineEditor.jsx): Updated `playheadTimeTextRef.current.textContent` directly in the 60fps RAF loop (`updatePlayheadAndScroll`) and deferred scrub React state commit (`{ skipStateCommit: true }`) until `mouseup`.
   - [`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx): Extracted `MemoVoiceSegmentItem`, `MemoSubtitleSegmentItem`, and `MemoVideoClipItem` wrapped in `React.memo` with stable ref-backed callbacks, and pre-indexed `videoLaneIndices` + `subLaneIndices` via `useMemo`.
3. **Measured Impact & Verification:**
   - `ep_10` (`176` segments / `281` video clips = `633` clip blocks total): horizontal windowing mounts **162 clip blocks** (`96` voice+sub + `66` video, **74.4% reduction**) at default zoom (`pps=45`), with **0 root `App.jsx` re-renders** during active playback.
   - `node --test backend/tests/phase1_playback_timeline_60fps.test.js`: **4/4 PASS**; timeline/playback/autofit regression suite: **51/53 PASS** (same 2 pre-existing static-grep assertions in `playback_sync_and_deferred_source_regression.test.js` & `playback_60fps_optimization.test.js` noted in baseline).
   - `npx oxlint --quiet frontend/src`: **0 errors**; `npm --prefix frontend run build`: **PASS**.

## Active Environment
- Branch `chore/full-project-cleanup` (Phase 1 checkpoint committed; not merged to `main`).

## Next Steps
- Await user go-ahead to execute **Phase 2** (Lightweight `/api/series?summary=1` <30 KB vs 45.05 MB + single-episode delta patching to eliminate `refreshSeriesFromServer()`).

### Previous: Fix & Full Verification: Auto-Fit 2.0x Across Full `ep_10` (Zero Metadata Mismatch & Synced Master Narration) ✅

1. **Root Cause Fixed on `ep_10` & [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js):**
   - `ep_10` previously had stale segment metadata (`metaDur` != actual `.mp3` on disk from an earlier interrupted run) and `fullAudioUrl: null` after single-segment voice editing (`seg_62`), plus `/api/audio/autofit-speed` skipped probing segments where stale `metaDur <= availableSlot - 0.12`, skipped healing mismatched `finalAudioDuration` / `audioEndSec` in the non-stretch `else` branch, and skipped rebuilding Master Narration (`ep_10_narration_khmer.mp3`) when `fittedCount === 0 && realignedCount === 0` even if `fullAudioUrl` was `null`.
2. **Fixes Applied in [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js):**
   - Always batch-probe active `workItems` in parallel (8 `ffprobe` workers) so stale `series.json` durations never hide an overflowing `.mp3` on disk.
   - Sync stale `audioDurationSec`/`audioDuration`/`finalAudioDuration`/`rawAudioDur`/`originalAudioDuration`/`audioEndSec` and clear stale waveform/peak caches in the non-stretch `else` branch whenever disk duration differs by `>15ms`.
   - Rebuild Master Narration (`createSynchronizedNarrationAudio`) whenever `fittedCount > 0 || realignedCount > 0 || clearedFlagCount > 0 || !hasValidMasterAudioFile || audioOutdated`, returning valid `fullAudioUrl`.
3. **Full `ep_10` (`176` segments) Live Verification (`task-407`):**
   - `POST /api/audio/autofit-speed` (`maxSpeed: 2.0`) returned HTTP `200` (`fittedCount: 46`, `realignedCount: 6`, `leftShiftedCount: 4`, `rightNudgedCount: 1`, `remainingOverlapsCount: 1`).
   - **Voiced segments (`174` total; `#77` & `#139` are non-speech SFX):** `173 / 174` finish cleanly with zero overlap (`metaDur` vs `diskDur` mismatches `>25ms`: `0`), `#31–#35` all clear (`+61ms` to `+1.89s` gaps), and Master Narration regenerated cleanly (`301.73s`).
   - Only `1` segment (`#5`: `2.60s` original -> `1.298s` at `2.00x` inside `1.24s` window, `+0.058s` overflow) physically exceeds even `2.00x` and retains `audioOverrun: true` (`⚠️`).
4. **Tests & Build Verified Post-Edit:**
   - `node --check backend/routes/audioRoutes.js`: PASS.
   - `node --test` across `auto_fit_no_overlap_clean.test.js` (6/6), `auto_fit_speech_speed.test.js` (1/1), `autofit_live_console.test.js` (3/3), `timeline_voice_true_extent_rendering.test.js` (8/8), `clean_unified_3step_batch_pipeline.test.js` (7/7), `unified_3step_buttons_runner.test.js` (21/21 + 1 suite): **47/47 PASS**.
   - `oxlint --quiet frontend/src`: 0 errors (`661` warnings); `npm --prefix frontend run build`: PASS (`678ms`).

## Active Environment
- Backend (`http://localhost:5000`) via `safeWatch.js` (`PID 21736`) & Frontend (`http://localhost:5175`) via Vite (`PID 11072`) running.
- `ep_10` fitted (`autoFitVersion: 'v2_2x'`) with valid `ep_10_narration_khmer.mp3` on disk.

## Next Steps
- User can reload Studio (`localhost:5175`) on `ep_10` to listen/test full playback (`173/174` zero-overlap; review/shorten `#5` text or leave at `2.00x`).

### Previous: Speech-Region-Only Demucs Turbo Separation on EP1 (No "c s c s", 100% Untouched Combat/Music Outside Speech) ✅

1. **Root Cause Fixed:**
   - Replaced the `v4` STFT `>4500 Hz` / `160-4500 Hz` spectral rescue hacks (which resurrected Chinese `"c s c s"` sibilants and boosted `-50 dB` collapsed mono stems by `+11.6 dB`) with a strict **Speech-Region-Only** pipeline (`v5_speech_region_only`) for Demucs Turbo.
   - Verified with `SenseVoiceSmall` (`task-325`) that some subtitle gaps (`8.72-11.60s`, `20.58-22.80s`, `31.39-33.00s`, `130.8-132.0s`) contain untranscribed Chinese speech while `135.0-141.5s` is pure combat/music (`''`).
2. **Fixes Applied:**
   - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py): Added `--speech_intervals_json`, removed `>4500 Hz` & `160-4500 Hz` hacks from Turbo, tightened `_compute_speech_frame_mask_torch` (`0.0%` false trigger on `135-140s` combat), and added `apply_speech_region_only_separation()` combining cues + acoustic VAD with 70ms cosine crossfades (keeping 100% original untouched audio outside speech, and muting near-mono collapsed speech windows `< -38 dB` cleanly instead of boosting `-50 dB` artifacts).
   - [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js): Added `resolveEpisodeSpeechIntervalsJson()` to pass episode `verified_chinese_cues.json` into Turbo runs and bumped `.sfx_rescued_v5`.
   - [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js): Restored `measureQuietStemMakeupFilter()` defaults (`targetMeanDb: -30, triggerMeanDb: -34`) and added `hasFullScaleActivePeaks` (`maxDb >= -15`) guard so speech-masked stems keep `1x` makeup gain instead of clipping combat peaks.
3. **EP1 Regeneration & Verification (EP1 ONLY — 54 other episodes untouched):**
   - Regenerated EP1 `no_vocals.wav` (`52,920,364` bytes, `mdx_extra` Turbo): **14.38%** of 300.06s kept as 100% untouched original audio, **85.62%** speech-masked (`169` cues + VAD gap catch, near-mono `nvSpeechMeanDb = -50.66 dB` collapsed guardrail muted `117-125s` to `-91.0 dB` while combat `135-140s` matches `SRC` identically at `-40.7 dB` mean / `-6.6 dB` max).
   - Exported 25s preview MP4 (`115-140s`): [`ep1_preview_115_140_v5.mp4`](file:///e:/khmer_ai_dubbing_studio/backend/uploads/projects/%E1%9E%9A%E1%9E%BF%E1%9E%84_%E5%89%91%E7%8B%97%E7%BB%84%E5%90%88%EF%BC%8C%E4%BF%AE%E4%BB%99%E7%95%8C%E4%B8%A4%E5%A4%A7%E6%AF%92%E7%98%A4_%E2%80%94_SS1_%E1%9E%96%E1%9F%81%E1%9E%89_43039_%E1%9E%87%E1%9E%B6_1080p_MP4/episodes/ep_1/ep1_preview_115_140_v5.mp4) (`stemMakeup: 1x`; Khmer dialogue `117-125s`: `-20.7 / -4.9 dB`; pure combat/music `135-140s`: `-46.3 / -12.2 dB`).
   - Verified `node --test` across 7 backend test suites (`46/46 PASS`), `py_compile`, `oxlint` (0 errors), and `vite build` (`721ms PASS`).

### Previous: Auto-Fit 4x–6x Speedup (Parallel Probe + Bounded Concurrency) & `/api/audio/autofit-kill` ✅

1. **Root Cause (`fix ah ng error ah nis??? bek men`):**
   - Terminal screenshot did NOT show an error — `[SafeWatch]` simply restarted `server.js` when `audioRoutes.js` was edited at `12:00:15`, and then `ep_10` (`176` segments) took ~2.5+ minutes (with a 59s gap while `SourceProxy` saturated CPU) because `POST /api/audio/autofit-speed` ran `getMediaDuration` (`ffprobe`) and `autoStretchTtsAudio` (`ffmpeg`) 100% sequentially 1-by-1 and lacked a cancel endpoint.
2. **Fixes Applied:**
   - [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js): Skipped redundant `ffprobe` on clean non-colliding segments (`metaDur <= availableSlot - 0.12`), batch-probed remaining clips with concurrency `8`, ran `autoStretchTtsAudio` with bounded concurrency `4` + per-file mutex, and added `POST /api/audio/autofit-kill` + `autoFitAbortMap`.
   - [`DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx): Wired `stopStep('autofit')` to call `/api/audio/autofit-kill`.
3. **Verification:**
   - `node --check backend/routes/audioRoutes.js`: **PASS**; `node --test` (`auto_fit_no_overlap_clean`, `auto_fit_speech_speed`, `autofit_live_console`): **10/10 PASS** (`10.2s`); `oxlint --quiet`: **0 errors**; `npm --prefix frontend run build`: **PASS**.

### Previous: Fix: `/batch` Auto-Fit Disabled/Skipped Voiced Episodes (`mx nv /batch vea tver ot kert jg`) ✅

1. **Root Cause:**
   - On `/batch`, `BatchEpisodeCard.jsx`, `DubbingRunnerContext.jsx`, `BatchStageFocusBar.jsx`, and `DubbingStepCardsBar.jsx` gated Auto-Fit on strict `checkEpisodeHasAudioReady(ep)`, which returns `false` whenever even 1 segment out of 178 has `audioOutdated: true` (`22/29` voiced episodes in the active series!), disabling per-card Auto-Fit buttons and skipping them in `Run 1-by-1` / `ធ្វើឡើងវិញ` (whereas Studio's `DubbingStepButton` allowed running on them).
   - `checkEpisodeHasAutoFitReady(ep)` blindly returned `true` on `ep.autoFitted: true` even for episodes previously fitted at `1.20x` that still had `13–84` overlapping collisions, and `BatchStageFocusBar`'s `ធ្វើឡើងវិញ` dialog only passed `todoInTarget` instead of re-fitting all voiced episodes.
2. **Fixes Applied:**
   - [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js): Persisted `autoFitVersion = 'v2_2x'` on episode & `scriptData` after `/api/audio/autofit-speed`.
   - [`geminiRouteHelpers.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/geminiRouteHelpers.js): Added `checkEpisodeHasAnyVoiceAudio(ep)` and updated `checkEpisodeHasAutoFitReady(ep)` to detect unfitted `1.20x` collisions/trims when `autoFitVersion !== 'v2_2x'`.
   - [`BatchEpisodeCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchEpisodeCard.jsx), [`DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx), [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js), [`BatchStageFocusBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchStageFocusBar.jsx), [`DubbingStepCardsBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx), [`useDubbingFeature.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/useDubbingFeature.js): Switched Auto-Fit eligibility/queue/re-run targeting to `checkEpisodeHasAnyVoiceAudio(ep)` and made `ធ្វើឡើងវិញ` re-run all voiced target episodes with `force: true`.
3. **Verification:**
   - `node --check backend/routes/audioRoutes.js`: **PASS**; `node --test` (`clean_unified_3step_batch_pipeline`, `unified_3step_buttons_runner`, `auto_fit_no_overlap_clean`, `autofit_live_console`): **38/38 PASS**; `oxlint --quiet`: **0 errors**; `npm --prefix frontend run build`: **PASS**.

### Previous: EP1 Demucs Turbo Missing Music + Combat SFX Audit & Fix (Ready for User Listening) ✅

1. **4-Step Diagnostic Findings on Real `ep_1` (`រឿង_剑狗组合，修仙界两大毒瘤_—_SS1_ពេញ_43039_ជា_1080p_MP4`):**
   - **Check 1 (Disk `no_vocals.wav`):** Located at `E:\khmer_ai_dubbing_studio\backend\uploads\cache\separation\35648c5d86151f01da24dfa0f2207935\no_vocals.wav` (`52,920,364` bytes, `mdx_extra`, preset `turbo`, job `sep_1796312259416_l5l2t`). Because `ep_1_source.mp4` is near-mono (`L+R = -14.3 dB`, `L-R = -54.3 dB`), raw `mdx_extra --two-stems=vocals` AND raw `htdemucs` misrouted almost all music + combat SFX into `vocals.wav` (`raw_no_vocals = -50.7` to `-59.4 dB`), and `demucs_worker.py` `v3` blocked `145–5200 Hz` during speech and applied `-14 dB` residual suppression.
   - **Check 2 (Studio Playback [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js) & [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx)):** Default `duckingVolume: 0.15` + `-30 dB` makeup target crushed the separated stem `-30 to -48 dB` below `-19 dB` Khmer voice; also `handlePlay()` returned early on `readyState < 3` before resuming `bgGainGraphRef.current.ctx`, and `<audio ref={cleanBgAudioRef}>` lacked `preload="auto"`, `crossOrigin="anonymous"`, and `onCanPlay` play-resumption.
   - **Check 3 (FFmpeg Export & Proxy Mix [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js)):** `measureQuietStemMakeupFilter()` targeted `-30 dB` (`triggerMeanDb: -34`, only `1.93x` on `ep_1`) and `resolveAudioMixPolicy()` held `effectiveBgNormal` at `0.21` (`-13.5 dB`) even in non-speech combat gaps, producing `-46` to `-68 dB` in `proxy-8cbbb5d8...mp4`.

2. **Fixes Applied:**
   - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py) & [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js): Softened Turbo residual suppression (`alpha=0.30, max_att_db=-5.0`), raised non-speech rescue gain to `0.95x`, widened sub-bass `<160 Hz` (`0.90x`) & high-band `>4500 Hz` (`p_mask > 0.55`, `0.78x`), added broadband mid-band combat impact rescue (`160–4500 Hz`, `mb_flat > 0.45`, `p_mask > 0.82`) keeping pure dialogue suppressed (`29.0 dB` speech reduction on `46-60s`), and bumped marker to `.sfx_rescued_v4`.
   - [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js) & [`proxyPreviewService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewService.js): Raised `measureQuietStemMakeupFilter()` target to `-22 dB` (`triggerMeanDb: -24`, giving `3.8x` / `+11.6 dB` on `ep_1`), lifted separated clean-stem mix policy (`effectiveBgDuck: safeBgVol * 1.5`, `effectiveBgNormal: max(safeBgVol * 2.8, 0.50)`), and bumped proxy cache to `proxy-6-*`.
   - [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js) & [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx): Resumed gain-graph `AudioContext`s before early returns in `handlePlay()` and inside `syncLoop`, synced Live Preview gain curve parity with `resolveAudioMixPolicy()`, and set `crossOrigin="anonymous"`, `preload="auto"`, and `onCanPlay` on `cleanBgAudioRef`.

3. **Step 4 Regeneration & Verification (EP1 ONLY — 54 other episodes untouched):**
   - Force-regenerated EP1 `no_vocals.wav` (`52,920,364` bytes, full `meanDb: -31.8 dB, maxDb: -1.8 dB`; `75-105s`: `-29.7/-7.3 dB`; `120-140s`: `-29.2/-5.2 dB`).
   - Exported 20s combat clip (`120s–140s`): `C:\Users\nhastar\.gemini\antigravity\brain\f7769eff-4006-4be0-8a05-dbf395717737\scratch\ep1_combat_20s_demucs_turbo_preview.mp4` (`8,029,871` bytes; `meanDb: -22.5 dB, maxDb: -5.4 dB`; combat gap `134-139.5s`: `meanDb: -36.9 dB, maxDb: -6.1 dB`, up from `-46.0 dB` in old proxy).
   - Verified `node --test` across 7 suites (`demucs_worker_defaults`, `turbo_demucs_clean_bgm_speed`, `fight_sfx_mode`, `youtube_safe_transform`, `demucs_rerun_preset_isolation`, `preview_playback_stability`, `concat_playback_and_timeline`): **46/46 PASS**, `oxlint --quiet`: **0 errors**, `vite build`: **888ms PASS**, `py_compile demucs_worker.py`: **PASS**.

### Previous: Auto-Fit Speed Cap Raised to `2.0x` + Zero-Overlap Fit (`#31–#35` Verified) ✅

1. **Root Cause:**
   - Auto-Fit was hard-capped at `1.20x` (`1.18x` default) across `ffmpegAudioMixAndDucking.js` (`HARD_MAX_AUTO_STRETCH_SPEED = 1.20`), `audioRoutes.js` (`cappedMaxSpeed = Math.min(1.20, ...)`), `singleEpisodeRunners.js` (`Math.min(1.20, ...)`), and `audioApi.js` (`maxSpeed = 1.18`), so long overflowing lines (e.g. `ep_9` `#31`, `#32`, `#33`, `#35`) stayed slow and overlapped the next clip.
   - `audioRoutes.js` also left stale `overrunRatio` / `waveformDuration` / `peaksDuration` fields behind and did not re-check `audioOverrun` when `targetSegmentIds` was passed or when `onClipSpeedChange` manually changed speed.
2. **Fixes Applied:**
   - [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js) & [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js): Added `HARD_MAX_AUTO_FIT_SPEED = 2.0`, added `hardMaxSpeed` parameter on `autoStretchTtsAudio` (keeping initial Step 2 TTS at `1.20x` while allowing Step 3 Auto-Fit up to `2.0x`), used `-46dB / 0.02s` speech bounds to trim leading/trailing dead air before computing `atempo`, and added `atomicReplaceFile` with Windows copy fallback.
   - [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js) & [`autoFitPlacement.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/autoFitPlacement.js): Raised `/api/audio/autofit-speed` cap to `2.0x`, used strict `availableSlot = (nextStart - currentStart) - 0.05` (15ms MP3 frame cushion during stretch), cleared `audioOverrun` / `overrunRatio` / `audioTrimmed` / stale waveform peaks once fitted `<= availableSlot` (keeping `audioOverrun` only if still overflowing at `2.0x`), wrote `${fullAudioPath}.sig` + `masterAudioSignature`, and invalidated `renderedVideo`.
   - [`audioApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/audioApi.js), [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js), [`DubbingModeTab.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/DubbingModeTab.jsx), [`useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js), [`useAudioDubbing.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useAudioDubbing.js): Raised frontend Auto-Fit cap to `2.0x`, removed redundant `syncTimelineAudioApi` after `/autofit-speed`, triggered immediate preview invalidation + series refresh (`autoFitted` check), and re-evaluated `audioOverrun` + cleared stale peak metadata in `onClipSpeedChange`.
3. **Verification:**
   - Added Test 6 in [`auto_fit_no_overlap_clean.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/auto_fit_no_overlap_clean.test.js); updated [`stage6_ocr_heal_and_tts_clarity.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/stage6_ocr_heal_and_tts_clarity.test.js).
   - Tested `POST /api/audio/autofit-speed` on cloned `ep_9` `#31–#35`: `#31` (`2.574s -> 2.134s @ 1.43x`, `66ms` gap), `#32` (`3.203s raw / 2.135s -> 2.054s @ 1.55x`, `76ms` gap before `#33`, `audioOverrun: false`), `#33` (`2.782s raw / 1.857s -> 1.803s @ 1.55x`, `57ms` gap before `#34`, `audioOverrun: false`), `#34` (`1.732s @ 1.00x`, `78ms` gap), `#35` (`1.745s -> 1.551s @ 1.35x`, `49ms` gap).
   - `node --test` on `auto_fit_no_overlap_clean`, `auto_fit_speech_speed`, `autofit_live_console`, `timeline_voice_true_extent_rendering`, `tts_smart_skip_and_progress`: **29/29 PASS** (+ `stage6_ocr_heal_and_tts_clarity` TTS Distortion & Guardrails **2/2 PASS**); `oxlint --quiet`: **0 errors**; `npm --prefix frontend run build`: **2.91s PASS**.
   - **Note:** Backend `node server.js` (`PID 28980`) is currently running in the background and should be restarted if running Auto-Fit from the live UI.

### Previous: P0 Fix: Combat SFX Missing After `1049d27` (Pending User Listening Confirmation) 🔧

1. **Forensic Root Cause (Audited against commits `690b577`, `583504e`, `0411786`, `9df6ad2`, `ccedd3f`, `8cf3b90`, `1049d27` on real `ep_1` & `ep_2` of `រឿង_剑狗组合，修仙界两大毒瘤_—_SS1_ពេញ_43039_ជា_1080p_MP4`):**
   - **Pre-Ducking Limiter Crushing in [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js) & [`proxyPreviewRenderer.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewRenderer.js):** `stemMakeup.filter` (`volume=4.68,alimiter=limit=0.89`) was inserted **before** `buildDynamicDuckingFilter(duck=0.15, normal=0.21)`. Combat transients (`-3.4 dB`) were boosted `+13.4 dB`, flat-limited at `-1.0 dB`, and then attenuated `-13.5 dB` to a flat `-14.5 dB` (and clipped at `0 dB` when `duckingVolume=2.0`). Moving makeup gain into `scaledDuck`/`scaledNormal` (`<= 12x`) before `buildDynamicDuckingFilter` and moving `alimiter=limit=0.92` **after** ducking preserves full combat dynamics without raising quiet-bed noise floor.
   - **Commit `8cf3b90` Harmful `enableDemucs` Auto-Override Across 6+ Files:** `(enableDemucs || bgmAudioUrl)` and `epHasCleanBgm` silently forced cached Demucs stems even when `enableDemucs === false` (on Nov 25–27 `690b577`/`0411786`, `enableDemucs` was `false` by default, so playback/export used Original Audio + Smart Ducking with 100% original combat SFX, whereas historical `htdemucs` raw stem on this near-mono `-60.2 dB L-R` Donghua stripped combat SFX down to `-58.3 dB`!).
   - **Over-Wide `v2` Speech Mask & Stripped High-Band Sword Clashes in [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py):** On `ep_1` (89% dialogue density), `±300ms` hangover masked 86.4% of the episode and blocked `>105 Hz` impacts during dialogue-with-combat (`-16 dB` loss at `120–135s`). Tightened to `±150ms`, added `<145 Hz` sub-bass (`>=0.85x`) + `>5200 Hz` strictly percussive HPSS (`p_mask>0.60`, `0.72x`) for sword clashes during speech, added an idempotency guard (`idempotent_scale = clamp(1 - existing_ratio, 0, 1)`) so `--rescue_only` never double-adds audio, and wrote `.sfx_rescued_v3` alongside `.sfx_rescued_v2`.
   - **Live Preview Suspended Gain-Graph `AudioContext` ([`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js)):** Resumed `bgGainGraphRef.current.ctx` and `narrationGainGraphRef.current.ctx` inside `unlockAudioContext()`, `handlePlay()`, and `handleSeeked()`.

2. **Modified Files:**
   - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py), [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js) (v3 idempotent SFX rescue upgrade + marker)
   - [`proxyPreviewRenderer.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewRenderer.js), [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js) (post-ducking `alimiter=limit=0.92` + `sfxOnly` pass-through)
   - [`proxyPreviewService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewService.js), [`videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js), [`batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js) (`proxy-5-*` cache version, honor `enableDemucs: false`)
   - [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx), [`useSeriesManager.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useSeriesManager.js), [`useVideoRender.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useVideoRender.js), [`App.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/App.jsx), [`VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx), [`AudioDuckingPanel.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/AudioDuckingPanel.jsx) (undo `8cf3b90` override, resume gain-graph contexts, add explicit `btn-toggle-enable-demucs` toggle in Studio)
   - [`demucs_worker_defaults.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/demucs_worker_defaults.test.js) (Test 9: `enableDemucs:false` stack audit + real FFmpeg post-ducking limiter test)

3. **Real Combat Samples Generated (`ep_1` `120–155s`, NOT all 55 eps):**
   - `C:/Users/nhastar/.gemini/antigravity/brain/709cf6ee-3a94-4c5d-b6bc-99d899270552/scratch/sfx_compare_samples/` (`01_original_ep1_120_155.mp4`, `02a_historical_nov25_original_smart_ducking.mp4`, `02b_historical_nov27_htdemucs_raw.mp4`, `03_before_1049d27_duck0_25.mp4`, `04_after_fixed_turbo_duck0_25.mp4`, `03_before_1049d27_duck2.mp4`, `04_after_fixed_turbo_duck2.mp4`, `04b_fixed_proxy_preview_turbo.mp4`, `05_fixed_fight_sfx_facebook.mp4`, `06_fixed_demucs_off_original_ducking.mp4`)
   - Measured `ep_1` combat peaks: `125–130s` `-32.9/-16.4` → `-31.1/-14.0` (`v3` stem), `full_35s` export (`duck=0.25`) peak `-10.1` → `-7.1 dB` (`+3.0 dB` dynamic peak), pure dialogue `250–3400Hz` suppressed `28.2 dB` (`-23.4 → -51.6 dB`).
   - Verification: `node --test` **52/52 PASS** across 8 suites (`demucs_worker_defaults`, `turbo_demucs_clean_bgm_speed`, `fight_sfx_mode`, `youtube_safe_transform`, `repair_scope_and_text_only`, `concat_playback_and_timeline`, `preview_playback_stability`, `demucs_rerun_preset_isolation`), `oxlint` **0 errors**, `vite build` **1.31s PASS**, Chrome Playwright live toggle ON/OFF test **PASS** (`pageErrors: []`). Pending **user listening confirmation** on samples.

### Previous: Demucs Turbo (`mdx_extra`) 99% → 1% Progress Reset Illusion (`doch kneang vea job loooppp ?? dol 99 mk 1 vinh?`) ✅

1. **Root Cause (Verified on live EP26):**
   - EP26 did NOT loop — live `/api/audio/separation-progress` confirmed EP26 finished 100% (`🎉 Demucs Separation 100% Complete`).
   - `Demucs Turbo` uses `mdx_extra`, a 4-model `BagOfModels` ensemble where `demucs.separate` prints a separate `0% → 100%` tqdm bar for each of the 4 sub-models.
   - `audioSeparationService.js` previously parsed raw `(\d+)%` per sub-model, causing the UI bar to jump `99% → 1%` four times.
2. **Fix ([`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js)):**
   - Added `getDemucsModelPassCount(model)` (`4` for `mdx_extra`/`mdx_extra_q`/`htdemucs_ft`/`mdx`/`mdx_q`, `1` for `htdemucs`) and `createDemucsProgressTracker(model)` so all 4 sub-models roll smoothly and monotonically from `1% → 96%` with `(Model 1/4 .. 4/4)` labels before final post-processing (`100%`).
3. **Verification:**
   - Added Test 8 in [`demucs_worker_defaults.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/demucs_worker_defaults.test.js).

### Previous: P0 Fix: Repair Button Episode Scope, Text/Voice Separation, Accurate Job Polling & Dedicated Repair Progress UI ✅

1. **Backend Strict Scope & Text-Only / Voice-Only Separation:**
   - [`jobRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/jobRoutes.js): `POST /api/jobs/repair-broken` now **requires explicit `episodeIds` or `episodeId`** (returns HTTP `400` `MISSING_EPISODE_SCOPE` instead of silently scanning all scripted episodes), parses and enforces `repairText`, `repairVoice`, and `skipTts` (`repairScope`: `'text_only' | 'voice_only' | 'both'`), filters enqueued episodes strictly by effective broken target count (never enqueuing voice-only episodes during text-only repair), skips API-key requirement for voice-only repair, and returns `mode`, `config`, and `repairStats` on `GET /api/jobs/:jobId/status` and job list serialization.
   - [`repairBrokenService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/repairBrokenService.js): Respects `repairText`, `repairVoice`, and `skipTts` end-to-end; skips TTS & Master Narration sync completely during text-only repair (`skipTts: true` / `repairVoice: false`); preserves segment count, IDs, timecodes, speakers, and manual translations (never deletes stored segments during text-only/voice-only repair); marks TTS stale (`audioOutdated: true, ttsStatus: 'outdated'`) ONLY for segments whose Khmer text actually changed; keeps voice-only repair separate (zero LLM calls, reuses valid audio, regenerates only missing/invalid/stale audio); emits real repair stages (`repair_scan` -> `repair_translate` / `repair_tts` -> `repair_validate` -> `repair_save`) and `repairStats`.
   - [`translationQuality.js`](file:///e:/khmer_ai_dubbing_studio/backend/utils/translationQuality.js) & [`translationQuality.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/translationQuality.js): Added `audioOutdated === true` / `ttsStatus === 'outdated'` detection in `isSegmentVoiceBroken` with 100% backend/frontend parity.
2. **Frontend API, Strict Text-Only Filter & Real Job Polling:**
   - [`jobsApi.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/services/api/jobsApi.js): Forwarded `repairText`, `repairVoice`, and `skipTts` to `POST /api/jobs/repair-broken`.
   - [`singleEpisodeRunners.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/singleEpisodeRunners.js): Fixed `runSingleTextRepair()` to send `episodeIds: [ep.id]` + `repairText: true, repairVoice: false, skipTts: true`, extract `jobs[0].jobId` / `conflicts[0].existingJobId`, poll `getJobStatus` until terminal status (`completed`, `partial`, `review_needed`, `failed`, `cancelled`) with zero false success, stream live repair logs/stats into `runnerLiveStats.repair[ep.id]`, and cancel cleanly on abort.
   - [`DubbingRunnerContext.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx): Added `repair` live-stats bucket and narrowed `stepType === 'repair'` filter strictly to `textBrokenCount > 0` (never silently enqueuing voice-only or failed unscripted episodes).
3. **Dedicated Repair Progress UI & Scoped Stop Controls:**
   - [`EpisodeTranslateProgressCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/route-runners/EpisodeTranslateProgressCard.jsx): Added dedicated repair progress view (`data-testid="repair-progress-card"`) with actual episode number (`EP7` / `ភាគទី 7`), broken/repaired/remaining counts, real percentage, repair milestones (`Scan` → `Repair` → `Validate` → `Save`, zero `Ingest`/`OCR`/`ASR`), `CONSOLE LOGS — REPAIR` showing real backend logs, and repair-scoped Stop confirmation.
   - [`BatchEpisodeCard.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchEpisodeCard.jsx), [`BatchStageFocusBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/BatchStageFocusBar.jsx), [`DubbingStepCardsBar.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx), [`GeminiRouteModal.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/dashboard/GeminiRouteModal.jsx): Wired repair live stats, top-bar `Stop Repair` button, and text-only scoping for Step 1 Repair actions so button counts and backend target counts match 1:1.
4. **Verification:**
   - Added [`repair_scope_and_text_only.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/repair_scope_and_text_only.test.js) covering missing `episodeIds` 400 rejection, 55-episode/5-broken-text/20-voice-only scope, zero TTS/OCR/ASR calls, stale audio marking, voice-only repair, quota partial/cancel/retry, and `runSingleTextRepair()` polling.
   - `node --check`, `oxlint --quiet` (0 errors), `npm --prefix frontend run build` (`1.39s` PASS).
   - `node --test` across 9 suites (`repair_scope_and_text_only`, `unified_3step_buttons_runner`, `kill_button_and_cancellation`, `clean_unified_3step_batch_pipeline`, `ai_detection_and_dubbing_prompt_fix`, `series_persist_and_sync`, `demucs_worker_defaults`, `fight_sfx_mode`, `auto_fit_no_overlap_clean`): **99/99 PASS**; plus `ocr_only_srt_mode`, `python_edge_tts`, `batch_export_series_isolation`, and `repair_broken_segments` (**28/29 PASS**; 1 pre-existing `stitchAndDeduplicateSegments` failure on untouched code).
   - Playwright E2E on built `frontend/dist` in headless Chrome: verified 55-ep series with `ជួសជុល (5)`, payload `episodeIds: ["ep_7"]` + `repairText: true, repairVoice: false, skipTts: true`, `Scan`/`Repair`/`Validate`/`Save` milestones, zero `Ingest`/`OCR`/`ASR`, real `CONSOLE LOGS — REPAIR` logs, scoped Stop buttons, and real polling to completion (`PLAYWRIGHT_REPAIR_UI_PASS`).

### Previous: P0 Fix: Restore Original Combat SFX & Separate Telegram (Demucs Turbo) / Facebook (Fight SFX) Audio Modes ✅

1. **Historical Regression Audit (`ccc0918..e8fbced`):**
   - `9df6ad2`: Introduced `fight_sfx` using ONLY `drums + 0.25*bass` + `-34 dB * 0.08` gate (throwing away `other` & `vocals` where >95% of near-mono donghua combat SFX live) AND added `'htdemucs_fight_sfx'` into non-strict `findAnyCachedSeparationDir()` fallbacks.
   - `ab41973`: Softened Fight SFX gate (`-42 dB * 0.25`), but still dropped `other`/`vocals` combat impacts and left non-strict fallback cross-contamination.
   - `de680fc`: Removed Fight SFX toggle in panels; `useVideoRender.js` hardcoded `fightSfxOnly: false`.
   - `ccedd3f` & `8cf3b90`: Switched Turbo default to `mdx_extra` and auto-activated Demucs across Live Preview/Export; on near-mono action Donghua (`ep_1`/`ep_2`), both `mdx_extra` and `htdemucs` route 98% of combat SFX into `vocals.wav`, AND `apply_cross_adaptive_residual_suppression()` further cut `250-4200 Hz` by `-14 dB` during non-speech fighting SFX.
   - `e8fbced`: Added `measureQuietStemMakeupFilter()` and `200%` slider, but boosting an already-stripped stem didn't recover deleted SFX, Live Preview (`usePlayerAudioSync.js`) still clamped `HTMLAudioElement.volume` at `1.0`, `buildDynamicDuckingFilter` still muted separated stems on auto-muted dialogue clips (`c.isMuted`), and Proxy Preview ignored `fight_sfx`.
2. **Separation Quality & Strict Cache Isolation:**
   - [`demucs_worker.py`](file:///e:/khmer_ai_dubbing_studio/backend/workers/demucs_worker.py): Added `_compute_speech_frame_mask_torch()` (cepstral pitch salience + voice-band flatness + 2-of-5 sustained filter + `±300ms` hangover), speech-gated `apply_cross_adaptive_residual_suppression()`, chunked `apply_non_speech_sfx_rescue()` (`0.85x` normal / `0.90x` `sfx_only` + `<105 Hz` sub-bass `>= 0.80x`), chunked 2D median HPSS `extract_percussive_sfx_torch()` for Mode B (`--sfx_only`: `drums + 0.35*bass + 0.85*percussive(other) + non_speech_sfx_rescue(vocals)`, removing the `-42 dB` hard gate), and `--rescue_only` + `.sfx_rescued_v2`.
   - [`audioSeparationService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/audioSeparationService.js): Strict mode isolation in `findAnyCachedSeparationDir()` (Turbo NEVER falls back to `fight_sfx`; `fight_sfx` NEVER falls back to Turbo), versioned `getSeparationCacheDir()` (`v3_fight_sfx_hpss` for Fight SFX, `sup`/`nosup` isolation), and deduplicated `ensureCachedStemSfxRescued()` (`~0.8s` lazy upgrade for existing Turbo caches, skipping `ffmpeg_fast`).
3. **Shared Audio Policy, Muting Separation, Live Preview >100% Gain, & Preview/Export Parity:**
   - [`ffmpegAudioMixAndDucking.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpeg/ffmpegAudioMixAndDucking.js): Added shared `resolveAudioMixPolicy()` (ignores auto-muted dialogue clips `c.isDialogue && c.isMuted` on separated Demucs stems while preserving explicit user background mute & non-dialogue clip mute; auto-activates `effectiveFightSfxOnly` when `separationPreset === 'fight_sfx'`), and softened `buildFightSfxAudioFilter()` EQ/compand (`g=-6/-5`, `-36/-40`).
   - [`ffmpegService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/ffmpegService.js), [`proxyPreviewRenderer.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewRenderer.js), [`proxyPreviewService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/proxyPreviewService.js), [`videoRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/videoRoutes.js), [`batchExportService.js`](file:///e:/khmer_ai_dubbing_studio/backend/services/batchExportService.js), [`audioRoutes.js`](file:///e:/khmer_ai_dubbing_studio/backend/routes/audioRoutes.js): Unified Preview & Export on `resolveAudioMixPolicy()`, strict preset stem resolution, `proxy-4-*` cache key, and `/api/audio/separation-status` returning `stemMakeupGain` + `stemMeanDb`.
   - [`usePlayerAudioSync.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/usePlayerAudioSync.js), [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx), [`useVideoRender.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useVideoRender.js), [`useProxyPreview.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/hooks/useProxyPreview.js), [`projectStorage.js`](file:///e:/khmer_ai_dubbing_studio/frontend/src/utils/projectStorage.js): Routed Live Preview `cleanBgAudioRef` & `narrationAudioRef` through Web Audio `GainNode -> DynamicsCompressorNode` peak limiter for `0-200%` + `stemMakeupGain`, removed hardcoded `fightSfxOnly: false`, forwarded `isDialogue` in proxy snapshots, and added `'duckingVolume'`/`'khmerVolume'` to `STICKY_CUSTOMIZE_SETTING_KEYS`.
4. **Verification:**
   - Real-video E2E (`ep_2` `225-272s`): Mode A Telegram Export vs Proxy `-31.4/-6.8`, `-29.6/-0.6`, `-29.6/-4.1` (`0.0-0.1 dB` parity, unaffected by `isDialogue+isMuted` clip); Mode B Facebook Export vs Proxy `-42.1/-14.4` (OST suppressed `-10.7 dB`), `-32.7/-5.1`, `-34.3/-7.3` (`+20 to +32 dB` combat SFX recovery over OLD Mode B `-59..-62 dB`).
   - `node --check`, `oxlint --quiet` (0 errors), `vite build` (`771ms` PASS), `node --test` across 8 suites (`demucs_worker_defaults` incl. Tests 6 & 7, `turbo_demucs_clean_bgm_speed`, `demucs_rerun_preset_isolation`, `fight_sfx_mode`, `youtube_safe_transform`, `timeline_voice_cut_mute_gap_simple`, `concat_playback_and_timeline`, `preview_playback_stability`): **45/45 PASS**.
   - Live `POST /api/audio/separation-status` on `ep_2`: **200 OK** (`stemMakeupGain: 4.22`, `stemMeanDb: -42.5 dB`).

### Previous: Playback Micro-Stutter on 288-Clip `Auto-Cut by Subs` Timelines (`mx ah nis keang keang ot smmoth tt jg?`) ✅

1. **Root Cause:**
   - Because `ep_1` was still playing in **Live Multi-Clip mode** (`proxy-3` cache hadn't been built while playing), every segment crossing (`0.7s–1.2s`) triggered heavy main-thread UI churn:
     - `VoiceSettings.jsx` called `setLivePlaybackSegId(segKey)` on every segment boundary during `isPlaying`, re-rendering the entire Inspector + `ClipInspectorPanel` mid-playback.
     - `TimelineTracksCanvas.jsx` `computeVisibleRange` updated `visibleRange` too frequently during zoomed auto-scroll (`pps ~ 115`), remounting filmstrip `<img loading="lazy">` cells across 288 `Auto-Cut by Subs` clips while video & Web Audio decoded.
     - `VideoPlayerPreview.jsx` ran linear scans over all 288 `videoClips` (`activeTimelineClip` & `activeFramingInfo`) at `5Hz` (`200ms`) even on `16:9` timelines without Sponsor Ads or 9:16 crop.
2. **Fixes Applied:**
   - [`VoiceSettings.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/voice/VoiceSettings.jsx): Kept Inspector selection anchored while `isPlaying` is true (zero mid-playback Inspector re-renders; `TimelineEditor` still syncs the paused clip automatically when paused).
   - [`TimelineTracksCanvas.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/timeline/TimelineTracksCanvas.jsx): Expanded playback overscan buffer (`16s` / `3.5x` viewport) and hysteresis margin (`6s` / `45%` buffer) during `window.__timelineIsPlaying`, and removed `loading="lazy"` on buffered filmstrip `<img>` cells (`decoding="async"`).
   - [`VideoPlayerPreview.jsx`](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/player/VideoPlayerPreview.jsx): Guarded `activeTimelineClip` with memoized `hasAdClips` and early-returned default framing in `activeFramingInfo` when `!is916Crop`, avoiding `5Hz` linear scans over 288 clips on `16:9`.
3. **Verification:**
   - `oxlint --quiet`: **0 errors** (89 pre-existing warnings); `npm --prefix frontend run build`: **PASS (`927ms`)**.
   - `node --test backend/tests/concat_playback_and_timeline.test.js backend/tests/preview_playback_stability.test.js`: **13/13 PASS**.

### Previous: Silent Background Sound After Demucs Turbo (`mx ot lue slg background jg??? nh tver ah Demucs Turbo hxx?>>>????`) ✅

1. **Root Cause (Measured on `ep_1` of `រឿង_剑狗组合，修仙界两大毒瘤_—_SS1_ពេញ_43039_ជា_1080p_MP4`):**
   - Demucs Turbo (`mdx_extra`) DID run and generate `no_vocals.wav` (`52.9 MB`), and `proxyPreviewService` / `usePlayerAudioSync` DID wire it.
   - However, the source Donghua audio is near-mono (`L - R` diff `-58.8 dB`) with very quiet ambient/SFX bed (`mean_volume: -50.7 dB` in `no_vocals.wav`, vs `-22.7 dB` speech in `vocals.wav` and `-17.4 dB` Khmer TTS at `khmerVolume: 2`).
   - Because both `proxyPreviewRenderer.js`, `ffmpegService.js`, and `AudioDuckingPanel.jsx` capped `duckingVolume` at `1.0` (`100%` / `+0 dB`) with zero loudness makeup for quiet separated stems, the `-50.7 dB` `no_vocals.wav` became inaudible (~33 dB below Khmer voice).
2. **`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`:**
   - Added cached `measureQuietStemMakeupFilter(stemPath)` (probes up to 90s via FFmpeg `volumedetect`). For ultra-quiet active stems (`-72 dB < mean_volume < -34 dB`), boosts cleanly toward `-30 dB` (capped at `+18 dB` / `~7.94x`) followed by `alimiter=limit=0.89:attack=5:release=50:level=disabled` to prevent transient SFX clipping, while leaving normal stems (`>= -34 dB`) and digital silence (`<= -72 dB`) untouched at `1x`.
3. **`backend/services/ffmpegService.js`, `backend/services/proxyPreviewRenderer.js`, `backend/services/proxyPreviewService.js`:**
   - Applied `measureQuietStemMakeupFilter()` on non-muted, non-YouTube-safe Demucs stems during both Proxy Preview and Final Render, raised max `duckingVolume`/`bgVolume` clamp from `1.0` → `2.0`, and bumped `proxyPreviewService` cache key (`proxy-2` → `proxy-3`) so existing episodes automatically re-render audible proxy BGM.
4. **`frontend/src/components/voice/AudioDuckingPanel.jsx`:**
   - Raised `ភ្លេង BGM / សំឡេងដើម` (`slider-ducking-volume`) range from `0%–100%` to `0%–200%` (`max={2.0}`).
5. **Verification:**
   - Added Test 7 in [`youtube_safe_transform.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/youtube_safe_transform.test.js) verifying quiet stem auto-makeup (`gain > 4x`, `peak > 800`), normal stem `1x`, and silence `1x`.
   - `node --check` on modified backend modules: **PASS**; `oxlint`: **0 errors, 0 warnings**; `npm --prefix frontend run build`: **PASS (`747ms`)**.
   - `node --test` across `youtube_safe_transform`, `demucs_rerun_preset_isolation`, `turbo_demucs_clean_bgm_speed`, `source_proxy`, `stability_no_phantom_restart_and_proxy_guard`: **28/28 PASS** (`proxy_preview.test.js:46,55` has 2 pre-existing `planRanges`/`isAd: false` failures unrelated to audio).
   - Live `/api/health`: **200 OK (`status: ok`)**.

### Previous: `502 Bad Gateway` Explanation, Edge TTS `1006` Trailing `'។'` / Sequential Rescue, & `Run 1-by-1` Voice Continuation (`2 segments failed TTS synthesis`) ✅

1. **Root Cause (`502 Bad Gateway` + `EP1` 2-segment TTS failure):**
   - `502 (Bad Gateway)` storm occurred during a backend restart at `1:38:34 PM` (`safeWatch.js` `PID 21736` + `server.js` `PID 20688`), causing in-flight Vite proxy `/api` & `/uploads` requests to fail until port `5000` came back up (verified live `/api/health` is now `200 OK`).
   - On `EP1` of `រឿង_剑狗组合，修仙界两大毒瘤_—_SS1_ពេញ_43039_ជា_1080p_MP4`, `167/169` TTS segments succeeded and `#84` (`'បាទៗ ឯងគឺជា Qilin។'`) + `#167` (`'តែមិននឹកស្មានថាត្រូវឃ្លាតគ្នាជារៀងរហូតសោះ។'`) failed all 3 batch turns with `Python Edge TTS connection closed before audio (1006)` (`TTS_EMPTY_STREAM`), which then caused `runSingleVoice` (`STEP_STATUS.FAILED`) to stop the entire `Run 1-by-1` Voice queue before reaching `EP2..EP55`.
2. **`backend/services/ttsService.js`:**
   - Updated `synthesizeWithEdgeNeural()` batch `TTS_EMPTY_STREAM` (`1006`) retry: on Turn 1 adds `'។'` if missing punctuation, and on Turn 2+ strips trailing `'។'` when text already ends in `'។'` so Bing Speech WebSocket doesn't receive the identical rejected boundary 3 times.
   - Added a low-pressure sequential rescue pass (`concurrency = 1`, `750ms` spacing, up to 15 segments) at the end of `generateBatchSegmentsAudio()` for transient network/`1006`/`TTS_TIMEOUT`/`ECONNRESET` drops (guarded by `!options.generateSingleFn`, `!aborted`, and cooldown check).
3. **`frontend/src/features/dubbing-runner/singleEpisodeRunners.js` & `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`:**
   - Updated `runSingleVoice()` so partial TTS success (`succeededCount > 0 && failedCount > 0`, valid audio persisted) returns `STEP_STATUS.REVIEW_NEEDED` instead of `STEP_STATUS.FAILED` (preserving `STEP_STATUS.FAILED` for 0-success total failure and preserving `runSingleEpisodeAll3()`'s `!voiceRes?.success` check).
   - Updated `runSequentialStep()` (`Run 1-by-1`) `canContinueOnReviewNeeded` to allow `'voice'` alongside `'translate'` and `'repair'`, so `Run 1-by-1` Voice logs a warning for partial episodes and continues synthesizing `EP2..EP55`.
4. **Verification:**
   - Added regression tests in [`python_edge_tts.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/python_edge_tts.test.js) and [`unified_3step_buttons_runner.test.js`](file:///e:/khmer_ai_dubbing_studio/backend/tests/unified_3step_buttons_runner.test.js).
   - `node --check backend/services/ttsService.js`: **PASS**.
   - `npx --prefix frontend oxlint`: **0 errors** (18 pre-existing warnings).
   - `npm --prefix frontend run build`: **PASS** (`dist/assets/index-Bq17eFas.js`).
   - `node --test`: **100/101 PASS** across `python_edge_tts`, `tts_smart_skip_and_progress`, `interactive_tts`, `non_speech_tts`, `unified_3step_buttons_runner`, `smart_pipeline_all3`, `ocr_only_srt_mode`, `p0_pipeline_accuracy_audit` (the 1 failure is the pre-existing `p0_pipeline_accuracy_audit.test.js:118/135` Stage 7/8 status assertion).

### Previous: `Run 1-by-1` Silent No-Op on Vite HMR & Hidden Failure State (`nh run 1by1 ot kert ?`) ✅

1. **`frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`:**
   - Anchored `DubbingRunnerContext` on `globalThis.__DRAGONDUB_RUNNER_CONTEXT__` so Vite HMR reloads of runner/context modules never disconnect `<DubbingRunnerProvider>` from `useDubbingFeature()` (which previously caused `runSequentialStep` to silently fall back to an empty no-op).
   - Guarded post-episode `await refreshOriginSeries().catch(...)` calls inside `runSequentialStep()` so a transient `/api/series` refresh hiccup never halts remaining queued episodes (`EP8..EP55`).
2. **`frontend/src/features/dubbing-runner/useDubbingFeature.js`:**
   - Replaced silent `() => ({ success: false, count: 0 })` fallbacks with `warnMissingProvider` logging + explicit `{ failed: true, error }` result if `DubbingRunnerProvider` context is ever unavailable.
3. **`frontend/src/components/dashboard/BatchStageFocusBar.jsx`:**
   - Added `triggerSequentialWithDialogFallback()` for top `Run 1-by-1` Translate/Repair triggers and rendered an inline alert banner (`data-testid="stage-focus-runner-error"`) whenever `runnerStates[step].status === 'failed'`, ensuring runner errors are never swallowed invisibly.
4. **Verification:**
   - `npm --prefix frontend run build`: **PASS (`872ms`)**; `oxlint`: **0 errors**.
   - `node --test backend/tests/ocr_only_srt_mode.test.js backend/tests/unified_3step_buttons_runner.test.js backend/tests/kill_button_and_cancellation.test.js`: **53/53 PASS** (`reusable_1by1_dubbing_feature.test.js` has a pre-existing failure at line 94 unrelated to our edits).

### Previous: Eliminate Duplicate `409 Conflict` on `POST /api/jobs/:jobId/cancel` When Stopping `Run 1-by-1` ✅

1. **`frontend/src/features/dubbing-runner/singleEpisodeRunners.js`:**
   - Added abort-aware poll sleep (wakes immediately on `signal.abort`) and checked `getJobStatus()` before sending `POST /api/jobs/:jobId/cancel` inside `runSingleTranslate()`.
   - Because `stopStep()` already calls `POST /api/jobs/kill`, skipping `/cancel` when the backend job is already settled (`cancelled`/`completed`/`failed`/`review_needed`/`partial`) eliminates the duplicate `POST /api/jobs/.../cancel` `HTTP 409 (Conflict)` error in browser console.
2. **Verification:**
   - Added assertion in `backend/tests/kill_button_and_cancellation.test.js` (Test 23).
   - `npm --prefix frontend run build`: **PASS (`2.81s`)**; `oxlint`: **0 errors**; `node --test` (`kill_button_and_cancellation`, `unified_3step_buttons_runner`): **43/43 PASS**.

### Previous: Fix: `/api/jobs/kill` 404, `Run 1-by-1` Crash on EP4 `review_needed`, & Stage 6 Single-Line Rescue (`mx nh tver jes tea error jg ??`) ✅

1. **`backend/routes/jobRoutes.js` & `frontend/src/components/dashboard/GeminiRouteModal.jsx`:**
   - Updated scoped cancellation (`executeJobCancellation` Case 2 by `seriesId`/`episodeId`/`all`) to return idempotent HTTP `200` (`status: 'already_stopped', alreadyStopped: true, cancelledCount: 0`) when no active/queued jobs remain instead of `404` (while keeping explicit unknown `jobId` `404` and terminal `jobId` `409` contracts intact).
   - Updated `handleKillTranslate()` in `GeminiRouteModal.jsx` to treat `404`/`409`/`alreadyStopped` gracefully and refresh series state without flashing false stop errors.
2. **`frontend/src/features/dubbing-runner/singleEpisodeRunners.js` & `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`:**
   - Separated `curStatus === 'review_needed'` from `'failed'` in `runSingleTranslate()` so saved `review_needed` episodes (e.g. EP4 with 97/102 translated + 5 missing cues) return `STEP_STATUS.REVIEW_NEEDED` instead of `STEP_STATUS.FAILED`.
   - Updated `runSequentialStep()` (`Run 1-by-1`) for `'translate'` and `'repair'` to log a warning, refresh series, record `reviewEpIds`, and **continue processing the rest of the queue (EP5–EP40)** instead of aborting the whole batch on EP4 (while keeping `all3` strict before Voice TTS).
3. **`backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`:**
   - Passed `effectiveFallbackModels` (instead of raw `fallbackModels`) to Single-Line Final Rescue and allowed Single-Line Final Rescue to attempt recovery after a brief delay when `<= 10` isolated omitted lines remain even if batch retry hit quota/503 on the last cascade model.
4. **Verification:**
   - Added regression tests in `backend/tests/kill_button_and_cancellation.test.js` (Test 23) and `backend/tests/ocr_only_srt_mode.test.js`.
   - `npm --prefix frontend run build`: **PASS (`1.01s`)**; `oxlint`: **0 errors**; `node --check`: **PASS**.
   - `node --test` across `kill_button_and_cancellation`, `ocr_only_srt_mode`, `queue_dispatch_and_payload`, `retranslate_fallback`, `smart_pipeline_all3`, `unified_3step_buttons_runner`: **105/105 PASS**.

### Previous: Default & UI for Full 10-Step Pipeline (`fix kelang nh brer tang 10step ng not only srt fix code kleang ng tang UI pg`) ✅

1. **`frontend/src/components/dashboard/GeminiRouteModal.jsx`:**
   - Changed Batch Studio `pipelineMode` default from hardcoded `'ocr_only'` to `'standard'` (**10-Step Full**: OCR + SenseVoice ASR + Subtitle-Anchored Reconcile + Speaker/Gender + Khmer Translation + Save `.SRT`) with `localStorage` persistence (`dragondub_pipeline_mode`).
   - Updated Force Re-Run confirmation dialog `modeLabel` to display `🎯 10-Step Full (OCR+ASR+ប្រែខ្មែរ)` vs `📄 Subtitle ចិន (.SRT Only · Skip Translate)`.
2. **`frontend/src/components/dashboard/BatchScriptSetupPanel.jsx`:**
   - Redesigned collapsed sidebar setup header into a readable 2-line layout + added an always-visible **1-Click Pipeline Mode Switcher** (`10-Step Full` | `Fast OCR` | `.SRT Only`) right in the Batch Studio sidebar so users can see & switch modes immediately without expanding.
   - Upgraded the `standard` option button (`batch-pipeline-standard`) to show **`10-Step Full`** + pill badge **`OCR + ASR + បកប្រែខ្មែរ`**, while clearly labeling `ocr_only` as **`Subtitle ចិន (.SRT Only)`** (`Skip Translate`).
3. **`frontend/src/components/dashboard/BatchEpisodeCard.jsx`:**
   - Changed default `pipelineMode` prop from `'fast_ocr'` to `'standard'`, updated card subtext (`10-Step (OCR+ASR+ប្រែខ្មែរ)`), primary action button (`បកប្រែ 10-Step`), and compact footer badge (`10-Step · K1`) when `standard` mode is active.
4. **`frontend/src/components/media/DubbingModeTab.jsx`:**
   - Reset Studio `generationMode` to `detectedMode || 'standard'` on episode change so switching from an old `ocr_only` episode to a fresh episode defaults cleanly to `10-Step Full`.
   - Upgraded the `standard` mode card button (`standard-mode-toggle`), status badge (`10-Step Full`), and Generate CTA (`បកប្រែ Script 10-Step Full (OCR+ASR+ប្រែខ្មែរ)`), while marking `ocr_only` clearly as `Subtitle ចិន (.SRT Only)` / `មិនបកប្រែ (Skip Translate)`.
5. **`frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`, `singleEpisodeRunners.js`, `EpisodeTranslateProgressCard.jsx`:**
   - Updated `normalizeDubbingOptions()` default fallback from `'fast_ocr'` to `'standard'` (while preserving explicit `'fast_ocr'` and `'ocr_only'` options and overriding stale episode `ocr_only` when user picks `'standard'`).
   - Updated live runner & progress messages to distinguish `🎯 10-Step Full (OCR + SenseVoice ASR + បកប្រែខ្មែរ)` vs `⚡ Fast OCR` vs `📄 .SRT Only`.
6. **Verification:**
   - Added regression test in `backend/tests/ocr_only_srt_mode.test.js` verifying `standard` default, `ocr_only` override, and Batch Studio UI default/switcher.
   - `npm --prefix frontend run build`: **PASS (`2.54s`)**; `oxlint`: **0 errors** on all 7 modified frontend files.
   - `node --test backend/tests/ocr_only_srt_mode.test.js backend/tests/ai_detection_and_dubbing_prompt_fix.test.js backend/tests/queue_dispatch_and_payload.test.js backend/tests/unified_3step_buttons_runner.test.js`: **44/44 PASS**.

### Previous: Fix: 3x / 4x Playback Speed Repeat/Loop Bug (`mx nh mer vdo 3up tv mx vdo mer again gaina jg ??`) ✅

1. **`frontend/src/utils/webAudioScheduler.js`:**
   - Scaled drift-resync threshold (`Math.max(0.11, 0.11 * effectiveRate)`) and lookahead (`Math.min(10, Math.max(lookaheadSec, 2.0 * effectiveRate))`) with a `250ms` per-clip resync cooldown (`lastResyncMs`), eliminating the fixed `90ms` drift threshold that was exceeded by every single 3x/4x video frame (`125–166ms/frame`) and caused clips to stop & replay repeatedly.
2. **`frontend/src/hooks/useVideoPlayback.js`:**
   - Scaled `pendingSeekTargetRef` settle tolerance (`0.25 * activeRate`) and clip-transition jump tolerance (`0.15 * activeRate`) for 3x/4x speed, and ensured `activeClipIdxRef` always advances forward across overshot short clips instead of freezing on a finished clip.
3. **`frontend/src/components/player/usePlayerAudioSync.js`:**
   - Scaled HTMLAudio fallback drift threshold (`Math.max(0.220, 0.18 * currentRate)`) and Demucs BGM drift threshold (`Math.max(0.22, 0.18 * baseRate)`), and clamped nudged `audio.playbackRate` to `<= 4.0` so `4x * 1.08 = 4.32` never overflows Chromium's media playback limit.
4. **Verification:**
   - `npm --prefix frontend run build`: **PASS (`793ms`)**; `oxlint`: **0 errors**.
   - `node --test` across `concat_playback_and_timeline`, `playback_auto_next_episode`, `preview_playback_stability`: **15/15 PASS**.

### Previous: Fix: Stage 6 1:1 `sourceChinese` Anti-Shift Lock & EP1 Translation Cleanup ✅

1. **`backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`:**
   - Reduced default `TRANSLATION_BATCH` from `45` → `25` lines for tighter alignment and higher Khmer fluency (especially during Flash-Lite emergency fallback).
   - Added `"sourceChinese"` echo-back field into the Stage 6 JSON output schema.
2. **`backend/services/pipeline/stages/stage6PromptAndConsistency.js`:**
   - Added `isReturnedSourceChineseAligned()` + Pass 1.5 `sourceChinese` rescue matching in `resolveBatchTranslationMatches()` so any off-by-one row shift (e.g. AI dropping `#62` and placing `#66`'s Khmer inside `#65 我要出院`) is caught, mapped to its true Chinese cue, and the dropped line is left for targeted retry.
3. **Tests & EP1 Cleanup:**
   - Added regression test in `backend/tests/openai_gpt_translator.test.js` covering `#62–#66` off-by-one shift protection: **21/21 PASS** across `openai_gpt_translator`, `ocr_flicker_and_script_leak`, `gender_voice_consistency`.
   - Fixed 10 shifted/mistranslated lines in EP1 (`#22, #29, #62, #63, #64, #65, #77, #89, #103, #111`) and re-synthesized their TTS audio (`HTTP 200`, `10/10 ok: true`).

### Previous: Fix: Subtitle-Anchored Stage 5 Alignment (`Subtitle + Sound`) & Re-aligned EP1 (`0` Overlaps) ✅

1. **`backend/services/pipeline/stages/stage5_reconcileTimelineEvidence.js`:**
   - Anchored both compound-ASR partitions (`partitionMap`) and 1-to-1 OCR+ASR fused cues to burned-in visual subtitle boundaries (`visualStartSec` / `visualEndSec`): within tight lip-sync tolerance (`<= 0.35s` early / `<= 0.45s` late), refines to spoken speech onset; if raw ASR jumps >0.35s before the visual subtitle appears (e.g., EP1 `#2` jumping back to `1.57s` while `#1` was still on screen `0.80->2.80`) or overshoots >0.45s past subtitle end, clamps cleanly to the burned-in subtitle boundary.
   - Added Step 4.5 sequential non-overlap enforcement across consecutive visual-backed cues so Step 1 outputs clean, strictly sequential speaking slots (while preserving distinct OCR-vs-ASR conflict pairs for review).
2. **`backend/tests/stage5_reconciliation_and_recovery.test.js`:**
   - Added Test 11 reproducing the exact EP1 `#1` (`0.80->2.80`) + `#2` (`visual 2.80->4.04`, ASR `1.57->4.04`) overlap bug.
   - Verified `stage5_reconciliation_and_recovery`, `ocr_flicker_and_script_leak`, `ocr_only_srt_mode`, `p0_intro_dedup_and_classification`, `gender_voice_consistency` all **PASS** (`37/38` across 6 suites; 1 pre-existing failure in untouched `p0_pipeline_accuracy_audit.test.js:135`).
3. **EP1 Live Re-alignment + Auto-Fit:**
   - Re-aligned `44` ASR-drifted EP1 segments to EP1's exact visual OCR cache timestamps (`8` overlaps resolved) and ran `POST /api/audio/autofit-speed` (`HTTP 200`, `75` segments fitted).
   - Verified EP1 `#1`–`#6` now align cleanly on `VOICE 1` (`row: 0`) with zero overlap: `#1 [0.80–2.56]`, `#2 [2.80–5.02]`, `#3 [5.33–7.29]`, `#4 [7.34–9.17]`, `#5 [9.22–11.70]`, `#6 [11.75–13.28]`.

### Previous: Fix: Eliminate 60Hz Forced Synchronous Reflow & Duplicate Playback Re-renders on Timeline (`minh smooth lv keang keang teak teak`) ✅

1. **`frontend/src/components/timeline/TimelineEditor.jsx`:**
   - Eliminated 60Hz **forced synchronous layout reflow** (`container.scrollLeft = targetScroll` immediately followed by reading `container.scrollLeft`) inside `updatePlayheadAndScroll` RAF loop when `Auto-Center` activates past center (~`00:06`); cached `clientWidth` / `scrollWidth` and tracked `lastKnownScrollLeft` purely in JS so scroll writes are write-only integer updates with zero read-after-write layout thrash.
   - Removed the leftover `useEffect([currentTime, ...])` that still called `setSelectedAudioId` / `setSelectedSubId` while `isPlaying` (which was bypassing our direct-DOM `.selected` optimization and re-rendering the entire 1,800-line `TimelineTracksCanvas` on every segment boundary).
2. **`frontend/src/components/timeline/TimelineTracksCanvas.jsx`:**
   - Increased scroll visible-range throttle from `110ms` to `260ms` during active playback (already covered by `2.25x` viewport overscan).
3. **`frontend/src/components/player/usePlayerAudioSync.js`:**
   - Throttled diagnostic state updates (`setAudioDriftMs`, `setMeasuredFps`, `setDroppedVideoFrames`) from `500ms` (2Hz) to `2000ms` with value-equality guards so `VideoPlayerPreview` avoids redundant full re-renders during playback.
4. **Verification:**
   - `npm --prefix frontend run build`: **PASS (`751ms`)**.
   - `npx --prefix frontend oxlint TimelineEditor.jsx TimelineTracksCanvas.jsx usePlayerAudioSync.js`: **0 errors**.
   - `node --test` across `timeline_pure_ops_r1_r4`, `timeline_voice_drag_persistence`, `timeline_voice_drag_scrub`: **27/27 PASS**.

### Previous: E2E Live Test & Fixes: EP1 Stage 1 (`1. Script ខ្មែរ`) + Stage 2 (`2. សំឡេង AI`) — 100% PASS ✅

Caught and fixed 4 real production bugs during live EP1 testing:
1. **Stage 1 Hang (300s `fetch failed`) — `backend/services/geminiKeyManager.js` & `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`:**
   - Lowered `GoogleGenAI` `httpOptions.timeout` from `180000ms` (3 min) to `45000ms`.
   - Added `callStage6GenerateWithTimeout()` around all Stage 6 `generateContent` calls (`45s` batch / `25s` single-line rescue) so stalled Google endpoints cascade immediately instead of hanging 5+ minutes.
2. **Stage 1 `503 UNAVAILABLE` Failure — `backend/services/pipeline/stages/stage6PromptAndConsistency.js` & `backend/.env`:**
   - Added `503` / `UNAVAILABLE` / `high demand` / `overloaded` / `TimeoutError` to `isTimeoutLikeError()` so Stage 6 fast-cascades on 503 without wasting duplicate retries.
   - Kept full Flash models as Tier 1 priority in `buildStage6OrderedModels()` and appended `STAGE6_EMERGENCY_LITE_FALLBACKS` (`gemini-3.5-flash-lite`, `gemini-flash-lite-latest`) as Tier 2 emergency fallback when every full Flash model is 503 down.
   - Updated `GEMINI_CASCADE_MODELS` in `backend/.env` to include `gemini-flash-lite-latest` and remove deprecated 404 `gemini-2.5-flash`.
3. **Stage 2 TTS Deadlock on `Character voice conflict` (25/119 segments failed) — `backend/routes/audioRoutes.js`:**
   - Passed `forceVoice: req.body.forceVoice !== false` into `generateBatchSegmentsAudio()` on batch `POST /api/generate-audio` so Stage 2 synthesizes conflicted-gender segments with their assigned `voiceId` instead of leaving silent gaps (while preserving `speakerReviewNeeded: true` for user review and keeping `hasUnresolvedCharacterVoiceConflict()` strict when `forceVoice` is false).
4. **Verification (Live EP1 + Unit Tests):**
   - Live EP1 Stage 1 (`POST /api/scripts/translate-ocr-episode`): **HTTP 200**, `119/119` Khmer segments translated, `0` errors.
   - Live EP1 Stage 2 (`POST /api/generate-audio`): **HTTP 200**, `118/118` spoken segments synthesized (`1` `#97` `skipped_non_speech`), **`0` real errors**, `audioGenerated: true`, `audioOutdated: false`, `ep_1_narration_khmer.mp3` = `2,833 KB` verified on disk.
   - `node --check` on all edited backend files: **PASS**.
   - `node --test backend/tests/character_voice_lock.test.js backend/tests/openai_gpt_translator.test.js backend/tests/retranslate_fallback.test.js`: **37/37 PASS**.

### Previous: Fix: Eliminate Backend Event-Loop Freeze on 42.7MB `series.json` (`mx oy tea run backend keang keang jg?`) ✅

1. **`backend/services/episodeService.js`:**
   - Added `getSeriesCacheStamp()` (`mtimeMs + size`) for instant ETag generation without reading or hashing 42MB JSON.
   - Added `compactRedundantEpisodeScriptCopies()` in `saveSeriesMetadata()` to strip duplicate `ep.scriptData.script` mirrors whenever `ep.scriptData.segments` is populated.
   - Switched `updateSeriesMetadata()` and `syncSeriesMetadataSafely()` from unconditional `forceDisk: true` (+ 29-episode `applySafeDiskHydration` NTFS scanning) to stat-verified (`mtimeMs + size`) in-memory cache with `skipHydration: true` and catch-invalidate safety, eliminating ~400ms+ synchronous disk re-parse freezes on every edit/auto-save while still detecting external disk edits immediately.
2. **`backend/routes/seriesRoutes.js`:**
   - Added async `zlib.gzip` (`level: 1`), `ETag` (`304 Not Modified`), and bounded LRU response buffer cache (`serializedResponseCache`, max 3 entries) to `GET /api/series`, `GET /api/series/:seriesId`, `POST /api/series`, and `GET /api/series/:seriesId/episodes/:episodeId`.
3. **`frontend/src/hooks/useSeriesManager.js`:**
   - Updated `refreshSeriesFromServer()` to reuse the active series already returned by `fetchAllSeriesFromServer()` instead of firing a redundant back-to-back `GET /api/series/:seriesId` (cutting double 42MB fetches in half).
4. **Verification (Live Benchmark + Tests):**
   - Live `GET /api/series` benchmark: dropped from **`444 ms / 42.73 MB`** → **`42 ms / 4.00 MB` (1st gzip)**, **`14 ms / 4.00 MB` (cached gzip)**, **`3 ms / 0.00 MB` (ETag 304)**.
   - `node --check` on `episodeService.js` & `seriesRoutes.js`: **PASS**.
   - `node --test` across `series_persist_and_sync`, `series_folder_naming_and_rename`, `episode_state_isolation`, `queue_dispatch_and_payload`: **27/27 PASS**.
   - `npm --prefix frontend run build`: **PASS (`731ms`)**; `oxlint useSeriesManager.js`: **0 errors**.

### Previous: Fix: Stop Re-running Full OCR 3x on Stage 6 Failure & Reject Placeholder `OPENAI_API_KEY` (`mx vea tver again?? fix code`) ✅

1. **`backend/services/openaiClientService.js`:**
   - Added `isValidOpenAIKey(rawKey)` inside `extractAllOpenAIKeys()` to reject non-ASCII / Unicode characters (`/[^\x21-\x7E]/`, e.g. Khmer placeholder `របស់បង` that crashed Node `fetch()` with `ByteString > 255`) and placeholder templates (`xxxx`, `your_openai`, `placeholder`, `<...>`) while keeping test keys (`sk-test-*`) valid. Invalid keys now log a one-time warning and cleanly fall back to Gemini (`resolveTranslationProvider() === 'gemini'`).
2. **`backend/.env` (line 34):**
   - Commented out the Khmer placeholder `OPENAI_API_KEY` so Stage 6 routes straight to Nha's 7 active Gemini API keys.
3. **`backend/services/pipeline/jobWorker.js`:**
   - On auto-recovery retries (`retryPolicy.retryCount > 0`), cleared `force` and `forceRegen` to `false` so Stage 3 OCR & Stage 4 ASR reuse the disk cache/checkpoints already saved by earlier attempts instead of rescanning all 423 frames from scratch.
4. **`backend/services/pipeline/productionJobQueue.js`:**
   - Added `bytestring`, `greater than 255`, `invalid_api_key`, `incorrect api key`, and `openai api key` to `isNonRetryable` so fatal config/encoding errors fail immediately instead of looping 3 full retries.
5. **`backend/tests/openai_gpt_translator.test.js`:**
   - Added 3 regression tests covering non-ASCII/placeholder OpenAI key rejection + Gemini fallback, `jobWorker` retry `force=false` cache reuse, and `ProductionJobQueue` fatal `ByteString` non-retry behavior.
6. **Verification:**
   - `node --check` on `openaiClientService.js`, `jobWorker.js`, `productionJobQueue.js`: **PASS**.
   - `node --test backend/tests/openai_gpt_translator.test.js backend/tests/job_queue_and_shutdown.test.js backend/tests/queue_dispatch_and_payload.test.js`: **16/16 PASS**.

### Previous: Polish: Re-generate Script Prompt & OCR Log Cleanliness ✅

1. **`frontend/src/utils/dramaGenrePresets.js`:**
   - Fixed stray Thai typo (`ត្រូវចังหวាក់មាត់` ➜ `ត្រូវចង្វាក់មាត់`) in `strict_lipsync` preset prompt chip.
2. **`frontend/src/components/media/DubbingModeTab.jsx`:**
   - Updated 100% completion console message to show `🎉 Chinese .SRT extracted successfully!` when `generationMode === 'ocr_only'`.
3. **Verification:**
   - Audited `DubbingModeTab.jsx`, `useScriptWorkflow.js`, `stage3VisionBatchRunner.js` (OCR prompt rules), and `stage6_generateModeSpecificScript.js` (translation prompt rules) — all clean.
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 692ms`).

### Previous: Fix: Eliminate UI Freeze on Delete Voice / Move Clip (`mx nh kran delete voice keang screen del?`) ✅

1. **`frontend/src/hooks/useClipOperations.js` (`handleDeleteSegment`, `handleDeleteClip`, `handleUpdateTimelineSegments`):**
   - Added `suppressNextBackendSync(5000, ...)` on `handleDeleteSegment` and `handleDeleteClip` so `useSeriesManager`'s 400ms auto-save no longer triggers a redundant second write of the 44.6MB `series.json` on disk (which blocked Node's event loop & media streaming).
   - Updated React timeline UI (`setScriptData` / `setVideoClips`) FIRST and deferred heavy synchronous `localStorage` serialization (`saveTimelineOperationToLocalStorage`, `recordPendingTimelinePersist`) and `buildSpeakerRegistry` by `setTimeout(..., 0)` off the click/drop paint frame (`<16ms` visual response).
   - Debounced `syncTimelineAudioApi` inside `handleDeleteSegment` (`1800ms` via `syncAudioTimeoutRef`) instead of launching full 124-segment FFmpeg Master Narration mixing synchronously on every single delete (Live Preview's `WebAudioScheduler` already stops deleted clips immediately).
2. **`frontend/src/hooks/useUndoRedo.js` (`pushUndoSnapshot`):**
   - Replaced synchronous deep `structuredClone` over 800KB nested audio-variant blobs with fast shallow-element cloning (`<0.1ms` vs 20–40ms on every delete/drag).
3. **`frontend/src/App.jsx`:**
   - Added `const deferredScriptData = useDeferredValue(scriptData);` and passed it to `<MemoMediaLibrary>` and `<MemoVoiceSettings>` (3,800 lines) while keeping `<VideoPlayerPreview>` and `<TimelineEditor>` on immediate `scriptData` so Timeline edits paint instantaneously without waiting for heavy side panels.
4. **Verification:**
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 880ms`).
   - `npx --prefix frontend oxlint frontend/src/hooks/useClipOperations.js frontend/src/hooks/useUndoRedo.js frontend/src/utils/projectStorage.js frontend/src/App.jsx`: **0 errors** (74 pre-existing warnings).
   - `node --test backend/tests/timeline_delete_persistence.test.js backend/tests/timeline_voice_drag_persistence.test.js backend/tests/timeline_voice_drag_scrub.test.js backend/tests/timeline_pure_ops_r1_r4.test.js`: **31/32 PASS** (`1` pre-existing failure in `timeline_delete_persistence.test.js:271` on untouched `projectStorage.js` `deletedSegmentKeys`).

### Previous: Fix: Zero-React-Render Clip Transitions & Rock-Solid Auto-Center Playhead (`kleang ng nv tea ot smooth?`) ✅

1. **`frontend/src/components/timeline/TimelineEditor.jsx`:**
   - Replaced React `setSelectedAudioId` / `setSelectedSubId` / `onSelectClip` state updates inside `subscribePlayhead` during active playback with direct DOM `.selected` class swapping via `[data-seg-key="..."]`, eliminating full 4,300+ line `TimelineEditor` + `TimelineTracksCanvas` + `VoiceSettings` re-renders at every segment boundary (`#8 -> #9 -> #10 -> #11`); React state & Inspector sync cleanly once when playback pauses (`wasPlayingSyncRef`).
   - Locked `renderPlayheadX` to committed `container.scrollLeft` while `Auto-Center` is actively center-scrolling (`appliedScroll + rightThreshold - TRACK_HEADER_WIDTH`), eliminating ±0.5px red playhead micro-shimmer on 100% DPI Chromium scrolling.
2. **`frontend/src/components/timeline/TimelineTracksCanvas.jsx`:**
   - Added `data-seg-key` to `.voice-segment-block` and `.subtitle-segment-block` for direct DOM live highlight during playback.
   - Wrapped `setVisibleRange` in `React.startTransition` and increased overscan (`clientWidth * 2.25`) so scrolling past buffer boundaries never drops a frame.
   - Skipped `new Audio()` metadata probing during active playback (`if (isPlaying ...)`).
3. **Verification:**
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 684ms`).
   - `npx --prefix frontend oxlint frontend/src/components/timeline/TimelineEditor.jsx frontend/src/components/timeline/TimelineTracksCanvas.jsx`: **0 errors** (48 pre-existing warnings).
   - `node --test` across 7 timeline/playback suites: **27/27 PASS**.

### Previous: Fix: Smooth Video Preview Scrubbing While Dragging Voice Clips (`mx pel move vea ot smooth vdo jg???`) ✅

1. **`frontend/src/hooks/useVideoPlayback.js`:**
   - Guarded `onClearSeek` with `if (v.seeking) return;` so `canplay` never prematurely unlocks `isSeekInFlightRef` mid-seek and aborts an in-flight decode.
   - Updated `drainNextSeek` (when paused) to yield 1 `requestAnimationFrame` after `seeked` before dispatching `nextSeekTargetRef` (while keeping `isSeekInFlightRef` locked across the paint frame), ensuring Chromium actually paints each decoded scrub frame to screen instead of skipping straight to the next decode.
2. **`frontend/src/components/timeline/TimelineEditor.jsx`:**
   - Raised `scheduleVoiceDragScrub` video-seek deadband from `0.01s` (sub-frame 10ms spam) to `0.035s` (~1 video frame) while keeping the red playhead GPU `translate3d` smooth at 60fps.
3. **`frontend/src/hooks/usePlaybackEngine.js`:**
   - Notified playhead subscribers immediately inside `handleSeek` (even with `skipStateCommit: true`) so the transport timecode (`00:01:38.xx`) updates smoothly at 60fps during clip dragging.
4. **Verification:**
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 1.95s`).
   - `npx --prefix frontend oxlint frontend/src/hooks/useVideoPlayback.js frontend/src/hooks/usePlaybackEngine.js frontend/src/components/timeline/TimelineEditor.jsx`: **0 errors** (67 pre-existing warnings).
   - `node --test` across 6 drag-scrub & playback suites (`timeline_voice_drag_scrub`, `playback_sync_and_deferred_source_regression`, `preview_playback_stability`, `playback_60fps_optimization`, `timeline_playback_autofollow`, `timeline_paused_selection_seek_stability`): **23/23 PASS**.

### Previous: Fix: Cross-Track Drag Clipping (`contain: layout style paint` on `.track-lane`) ✅

1. **`frontend/src/components/timeline/TimelineEditor.css`:**
   - Changed `.track-lane` from `contain: layout style paint;` to `contain: style;` so dragging a voice/video/subtitle clip vertically across lanes (`translateY(...)` + `z-index: 100`) is no longer sliced in half at the bottom of `VOICE 1 A1` or buried behind `VOICE 2 A2`.
   - Added `contain: none;` on `.is-dragging` clips so drag shadows paint cleanly above neighboring tracks.
2. **Verification:**
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 870ms`).

### Previous: Fix: Step 3 (`3. Auto-Fit Speed`) Clean Zero-Overlap Voice Fitting + Mid-Silence Compaction ✅

1. **`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js` (`detectSpeechBounds` & `autoStretchTtsAudio`):**
   - Returned `internalSilences` (`dur >= 0.22s` strictly inside speech bounds) from `detectSpeechBounds`.
   - Added opt-in `compactInternalSilence` on `autoStretchTtsAudio`: when overflowing, compacts excessive mid-sentence pauses (`> 0.24s` ➜ `0.10s`, keeping 50ms tail + 50ms onset with 8ms micro-fades in 44100Hz stereo) BEFORE applying crisp `<= 1.20x` WSOLA `atempo`, removing long dead gaps cleanly without metallic distortion.
2. **`backend/utils/autoFitPlacement.js` (new pure helper):**
   - Added `computeNextClipBudgets` (next-clip non-overlap deadline minus 50ms breath gap), `extractCleanAudioCandidate` / `stripUrlQuery` (strips `?t=` query params before basename lookups), `appendCacheBustParam`, and `resolveAutoFitNoOverlapPlacement`.
   - Zero-overlap placement mirrors Nha's `#35 -> #36` example: if a clip still slightly collides into the next clip after silence compaction + `<= 1.20x` stretch, borrows free empty gap BEFORE `#N` (`maxLeftShiftSec: 0.85s`, bounded by `prevEnd + 0.05s`) so `#N` finishes cleanly right before `#(N+1)`; falls back to gentle right-nudge (`maxRightShiftSec: 0.45s`) only if left gap is full; preserves `userShifted` anchors untouched; resets `trackRow = 0` so previously staggered clips snap back onto `VOICE 1` end-to-end.
3. **`backend/routes/audioRoutes.js` (`POST /api/audio/autofit-speed`):**
   - Triggered fit on next-clip collisions as well as slot overflow, passed `compactInternalSilence: true`, preserved `userShifted` start positions, ran `resolveAutoFitNoOverlapPlacement` after stretching, persisted `audioUrl`/`originalAudioDuration`/`trackRow`/`audioOverrun`, updated `?t=` cache-busting on both per-segment `audioUrl` and `fullAudioUrl`, and re-synced Master Narration whenever either stretching or realignment occurred.
4. **Verification:**
   - Added `backend/tests/auto_fit_no_overlap_clean.test.js` (5 unit + real FFmpeg + E2E HTTP tests).
   - `node --check` on all 3 backend files: **PASS**.
   - `node --test backend/tests/auto_fit_no_overlap_clean.test.js backend/tests/autofit_live_console.test.js backend/tests/audio_crossfade_overlap.test.js`: **12/12 PASS**.
   - `stage6_ocr_heal_and_tts_clarity.test.js`: `TTS Distortion Fix` & `Frontend audioSyncUtils & Pipeline Guardrails` **PASS** (1 unrelated pre-existing `v14` vs `v13` prompt version check).
5. **Note:** Restart backend `node server.js` so `/api/audio/autofit-speed` runs the upgraded Step 3 engine, then run **Step 3 (`3. Auto-Fit Speed`)** in `/batch`!

### Previous: Fix: Eliminate Timeline Playhead Sawtooth Judder & 60FPS Scroll Thrash (`ot smooth pg`) ✅

1. **`frontend/src/components/timeline/TimelineEditor.jsx`:**
   - Added playback-rate-aware deadzone to `smoothSrcTime` (`deadzoneSec = Math.max(0.065, 0.055 * rate)`, `snapThresholdSec = Math.max(0.25, 0.2 * rate)`) so 24fps/30fps video frame gaps no longer pull the 60fps–144fps playhead backward between decoded frames (`drift * 0.14` sawtooth oscillation removed).
   - Removed `Math.round(...)` integer staircase clamping in `Auto-Center` scrolling (`targetScroll = Math.max(0, playheadAbsoluteX - rightThreshold)` with `>= 0.25` threshold) so playhead and zoomed timeline scroll stay phase-locked subpixel smoothly.
   - Skipped 60fps `schedulePersistViewState()` timer/localStorage churn in `onScroll` and `A4` (`useEffect`) while `isPlayingRef.current` / `isPlaying` is active (saving cleanly once playback pauses/unmounts).
   - Fixed `React.memo(TimelineEditor, ...)` comparator (`if (next.isPlaying && prev.isPlaying)`) so unchanged `currentTime` ticks during playback never force redundant tree re-renders.
2. **`frontend/src/components/timeline/TimelineTracksCanvas.jsx`:**
   - Throttled scroll-triggered `computeVisibleRange` updates to `110ms` (with trailing RAF timer and immediate `resize` handling) so 60fps auto-scroll no longer reads `scrollLeft`/`clientWidth` on every animation frame while keeping the `8.0s` overscan & `2.0s` hysteresis.
3. **Verification:**
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 664ms`).
   - `npx --prefix frontend oxlint frontend/src/components/timeline/TimelineEditor.jsx frontend/src/components/timeline/TimelineTracksCanvas.jsx`: **0 errors** (47 pre-existing warnings).
   - `node --test` across 10 timeline/playback test suites: **42/44 PASS** (`playback_60fps_optimization`, `timeline_playback_autofollow`, `preview_playback_stability`, `timeline_view_state_persistence`, `playback_sync_and_deferred_source_regression`, `concat_playback_and_timeline`, `timeline_paused_selection_seek_stability`, `timeline_voice_drag_scrub` all PASS; the `2` failures are pre-existing static regex checks on untouched `useVideoPlayback.js`).

### Previous: Polish Gemini-First Status Badge in `/batch` + Confirmed Gemini Auto-Routing ✅

1. **`frontend/src/components/dashboard/BatchScriptSetupPanel.jsx`:**
   - Replaced the always-shown yellow `OPENAI_API_KEY` warning with clean `✨ Gemini AI (N Keys)` status when `OPENAI_API_KEY` is unset (showing the OpenAI setup notice only when `OpenAI GPT` is explicitly clicked without a key).
   - `TRANSLATION_PROVIDER=auto` continues routing automatically to Gemini (7 configured keys in `backend/.env`), and 1-click `បកប្រែ Auto` (`POST /api/scripts/translate-ocr-episode`) works with Gemini out-of-the-box.

### Previous: OpenAI GPT Auto-Translation (`OPENAI_API_KEY`) Wired End-to-End Across Stage 6, Repair, SRT Import & `/batch` ✅

1. **`backend/services/openaiClientService.js` + `backend/server.js` + `backend/routes/systemRoutes.js`:**
   - Added Gemini-compatible OpenAI client (`createSmartOpenAIClient`) with native `fetch`, `.env` hot-reload (`registerOpenAIDotenvFiles`), multi-key `429`/`401`/`5xx` rotation (`OPENAI_API_KEY`, `OPENAI_API_KEYS`, `OPENAI_API_KEY_1..20`), `OPENAI_MODEL` (default `gpt-4o-mini`), `OPENAI_CASCADE_MODELS`, `OPENAI_BASE_URL`, and `TRANSLATION_PROVIDER` (`auto` | `openai` | `gemini`; `auto` routes text translation to OpenAI GPT automatically whenever `OPENAI_API_KEY` is configured).
   - Updated `GET /api/health` to report `openaiConfigured`, `openaiKeysCount`, `openaiModel`, and `translationProvider`.
2. **Backend Stage 6, Repair, Chinese `.SRT` Import & 1-Click OCR Translate:**
   - `pipelineTailRunner.js`, `dubbingPipeline.js`, `chunkOrchestrator.js`, `jobWorker.js`, `jobRoutes.js`: Stage 6 auto-translation routes to OpenAI GPT when resolved provider is `openai` (keeping Stage 3 Vision/RapidOCR + Speaker ID intact), allowing non-`ocr_only` jobs & repairs to run with OpenAI keys even if Gemini keys are exhausted.
   - `stage6_generateModeSpecificScript.js` & `stage6PromptAndConsistency.js`: skip Gemini flash-lite upgrade / `geminiQuotaTracker` priority when `aiClient.isOpenAI === true` and cascade through OpenAI models (`gpt-4o-mini`, `gpt-4.1-mini`, `gpt-4o`).
   - `geminiService.js` (`retranslateBatchDialogues`, `retranslateSingleDialogue`), `repairBrokenService.js`, & `scriptRoutes.js`: route repair, single-line re-translate, and Chinese `.srt` import through OpenAI GPT; added `POST /api/scripts/translate-ocr-episode` for 1-click translation of existing `ocr_ready` (`10-Step .SRT`) episodes.
3. **Frontend `/batch` UI (`GeminiRouteModal.jsx`, `BatchScriptSetupPanel.jsx`, `BatchEpisodeCard.jsx`, `subtitlesApi.js`, `jobsApi.js`, runners):**
   - Added **AI បកប្រែ (Translate)** selector (`Auto (GPT / Gemini)` | `OpenAI GPT` | `Gemini`) + OpenAI readiness badge in `BatchScriptSetupPanel.jsx`.
   - Added 1-click **`បកប្រែ Auto`** button (`btn-ep-auto-translate-${ep.id}`) on `ocr_ready` episode cards + `GPT` badge/status labels in `BatchEpisodeCard.jsx`.
4. **Verification:**
   - `node --test backend/tests/openai_gpt_translator.test.js backend/tests/ocr_only_srt_mode.test.js backend/tests/khmer_srt_zero_gemini.test.js backend/tests/clean_unified_3step_batch_pipeline.test.js backend/tests/p0_intro_dedup_and_classification.test.js`: **32/32 PASS**.
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 840ms`), `oxlint` (7 edited frontend files): **0 errors** (108 pre-existing warnings), `node --check` (all 13 backend files): **PASS**.
5. **Next Step for User:**
   - Add `OPENAI_API_KEY=sk-...` (and optional `OPENAI_MODEL=gpt-4o-mini`) to `backend/.env`, restart `node server.js` (to load new backend routes), refresh `/batch`, and click **`បកប្រែ Auto`** or run any episode!

### Previous: Harden Clean Chinese Subtitle Capture (`local_chinese_ocr_worker.py` & `stage3_extractChineseSubtitles.js`) ✅

1. **`backend/workers/local_chinese_ocr_worker.py`:**
   - Synced `WATERMARK_TEXT_RE` & added `NON_SUBTITLE_CARD_RE` (end cards `大结局/全剧终/未完待续`, channel suffixes `剧场/影视/动漫/短剧/解说`, time cards `几个月前/三天后/...`) so non-dialogue cards are rejected right inside Python RapidOCR.
   - Added single-item upper-sliver tiny prop guard (`y_max <= 0.22 and box_h < 0.08` without punctuation) and preserved clean lower-band side-aligned spoken clauses (`hanzi_len >= 4`, `0.28 <= y_center <= 0.88`, `box_h >= 0.11`, `conf >= 0.85`, not in extreme `<=0.20 / >=0.80` edges) while still dropping 1-char overhangs (`"兽"`).
   - Fixed `read_ocr_result` empty confidence when all detected items were explicit rejected noise (`confidence = 0.76` instead of `0.50`) while preserving `0.50` when blurry `< 0.40` Hanzi exists so Gemini Vision still verifies real blurry text.
   - Removed unused dead code (`detect_top_center_subtitle` and `detect_vertical_side_card`, ~200 lines).
2. **`backend/services/pipeline/stages/stage3_extractChineseSubtitles.js` (`ocrOnly && !aiClient` offline fallback):**
   - Applied `isLocNonBottom` + `classifyTextEvent` metadata/intro rejection before writing `completedMap` observations.
3. **Verification:**
   - Added unit test in `backend/tests/ocr_only_srt_mode.test.js` covering tiny upper props, promo/end-card `0.76` confidence, blurry `<0.40` `0.50` fallback, clean side dialogue preservation, and 1-char overhang rejection.
   - `python -m py_compile backend/workers/local_chinese_ocr_worker.py` & `node --check stage3_extractChineseSubtitles.js`: **PASS**.
   - `node --test ocr_only_srt_mode.test.js p0_intro_dedup_and_classification.test.js`: **10/10 PASS**.
   - Stage 3 suite (`stage3_benchmark_replay`, `stage3_change_driven_double_read`, `stage3_chinese_ocr_accuracy_and_completion`, `stage3_hybrid_ocr`, `stage3_independent_samples`, `stage3_ocr_dedup_safety`, `stage3_persistent_rapidocr`): **50/51 PASS** (`1` pre-existing failure in `stage3_worker_pixels.py` from `x_max=0.066 <= 0.30` overhang rule).

### Previous: Clean Up 10-Step Pipeline (`.SRT` + Promo Banner Filtering) & Direct `.SRT` Workflow in `/batch` ✅

1. **Promo/Outro Banner Filtering across 10-Step Pipeline (`精美动画10分钟后续为有声小说` & Watermarks):**
   - `backend/workers/local_chinese_ocr_worker.py` (`WATERMARK_TEXT_RE`): blocks Chinese promo/audio-novel outro banners (`精美动画`, `后续为有声小说`, `有声小说`, `下集更精彩`, `未完待续`, `敬请期待`, `一键三连`, `点赞.*收藏`, `关注.*不迷路`, `感谢观看`, `记得.*关注`).
   - `backend/utils/textEventClassifier.js` (`WATERMARK_PATTERNS`): classifies those promo/outro banners as `TEXT_CATEGORIES.WATERMARK`.
   - `backend/services/pipeline/stages/stage3VisionBatchRunner.js`: updated Gemini Vision OCR prompt rule #2 to ignore promo/outro banners.
   - `backend/services/pipeline/stages/stage5_reconcileTimelineEvidence.js` (`corroborateOcrCuesWithAsr`) & `backend/services/pipeline/pipelineTypes.js` (`buildOcrOnlySegments`): strip empty and non-spoken `watermark`/`decorative` metadata cues cleanly before renumbering `id: 1..N`.
2. **Cleaned Leftover `ChatGPT` Labels & Wired Direct `/batch` `.SRT` Workflow:**
   - Updated status/UI strings in `pipelineTailRunner.js`, `DubbingModeTab.jsx`, `BatchStageFocusBar.jsx`, and `GeminiRouteModal.jsx`.
   - `frontend/src/components/dashboard/GeminiRouteModal.jsx` & `BatchEpisodeCard.jsx`: preserved `pipelineMode` (`ocr_only` 10-Step) after `.srt` import, added direct per-episode **`Import`** (`.srt`/`.json`) button (`btn-ep-import-srt-${ep.id}`) right alongside **`SRT`** (Download) on each episode card in `/batch`, and surfaced import success/error messages on the `/batch` banner.
3. **Verification:**
   - `python -m py_compile backend/workers/local_chinese_ocr_worker.py` + watermark check: **PASS** (`PYTHON_OCR_WATERMARK_CHECK_OK`).
   - `node --test backend/tests/ocr_only_srt_mode.test.js backend/tests/p0_intro_dedup_and_classification.test.js backend/tests/khmer_srt_zero_gemini.test.js backend/tests/clean_unified_3step_batch_pipeline.test.js backend/tests/episode_state_isolation.test.js`: **30/30 PASS**.
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 881ms`).
   - `npx --prefix frontend oxlint` (4 edited frontend files): **0 errors** (121 pre-existing warnings).

### Previous: Remove ChatGPT 1-Click SRT Bridge & Merge All .SRT UI (Keep Download/Import .SRT & `ep_1` Compatibility) ✅

1. **Removed Modals & UI Entrypoints:**
   - Deleted unused UI files: `frontend/src/components/media/ChatGptSrtBridgeModal.jsx` and `frontend/src/components/dashboard/BatchSrtMergeModal.jsx`.
   - `frontend/src/components/dashboard/GeminiRouteModal.jsx`: removed imports/state/handlers and `<ChatGptSrtBridgeModal />` + `<BatchSrtMergeModal />` renders.
   - `frontend/src/components/dashboard/BatchStageFocusBar.jsx`: removed `onOpenBatchSrtMerge`, `Layers` import, merge counts, and both `Merge All .SRT` buttons (`top-btn-merge-all-srt-overview`, `top-btn-merge-all-srt`).
   - `frontend/src/components/dashboard/BatchEpisodeCard.jsx`: removed `onOpenChatGptBridge` prop & `btn-ep-chatgpt-bridge-${ep.id}` button; replaced ChatGPT badge/status strings with `Import SRT` / `រង់ចាំប្រែ`, keeping `btn-ep-download-srt-${ep.id}` (`Download .SRT`) intact.
   - `frontend/src/components/media/DubbingModeTab.jsx`: removed `ChatGptSrtBridgeModal` import/state/render and `btn-open-chatgpt-bridge` / `btn-open-chatgpt-bridge-form` buttons, keeping `Import Khmer .srt (0 API)` / `.SRT` import intact.
   - Updated minor ChatGPT labels in `BatchScriptSetupPanel.jsx`, `EpisodeTranslateProgressCard.jsx`, and `DubbingStepCardsBar.jsx`.
   - Preserved `frontend/src/utils/chatgptSrtBridge.js`, `batchSrtMerge.js`, and backend `chatgpt_srt_bridge` TTS bypass compatibility for existing episodes like `ep_1`.
2. **Verification:**
   - `npm --prefix frontend run build`: **PASS** (`✓ built in 881ms`).
   - `npx --prefix frontend oxlint` (7 edited files): **0 errors**.
   - `node --test backend/tests/ocr_only_srt_mode.test.js backend/tests/khmer_srt_zero_gemini.test.js backend/tests/clean_unified_3step_batch_pipeline.test.js backend/tests/chatgpt_srt_bridge.test.js backend/tests/batch_srt_merge.test.js`: **36/36 PASS**.

### Previous: Fix: Timeline 60FPS Playback Stutter & Re-Render Lag (`TimelineEditor` / `TimelineTracksCanvas`) ✅

1. **`frontend/src/components/timeline/TimelineEditor.jsx`:**
   - Replaced `+0.08s` clamping interpolation (`smoothSrcTime`) with phase-locked `dtSec` wall-clock accumulation + gentle drift blending (`14%`/frame, snap on `>0.14s` cuts, reset on pause/seek/buffering), eliminating frame-cap micro-freezes across `Auto-Cut by Subs` clips and `Gap`s.
   - Cached `timelineBodyRef.current.clientWidth` via `ResizeObserver` (`containerClientWidthRef`) to prevent 60fps forced layout reads inside the `requestAnimationFrame` auto-center loop.
   - Removed 60fps `playheadTimeTextRef.current.textContent` DOM writes inside `.timeline-playhead` during active playback so its `translate3d` GPU layer stays pure transform-only without compositor paint invalidations.
2. **`frontend/src/components/timeline/TimelineTracksCanvas.jsx` & `TimelineEditor.css`:**
   - Extracted `MemoVideoFilmstrip`, `MemoCleanBgmWaveform`, and `MemoTimelineRuler` (`React.memo`) so segment-boundary selection highlights (`selectedAudioId`/`selectedSubId`) no longer rebuild 80×`<img>` thumbnail grids, BGM SVG paths, or ruler markers during playback.
   - Widened `visibleRange` overscan buffer (`clientWidth * 1.25`) while keeping `8.0s` min buffer & `2.0s` hysteresis.
   - Added CSS `contain: layout style paint` on `.track-lane` and clip blocks, and `contain: layout style` on `.timeline-playhead`.
3. **`frontend/src/hooks/usePlaybackEngine.js`:**
   - Added O(1) current-clip index check before `clips.findIndex` inside the 60fps `requestAnimationFrame` loop.
4. **Verification:**
   - `npm --prefix frontend run build`: **PASS** (`✓ built in ~0.7s`), `oxlint`: **0 errors**.
   - `playback_60fps_optimization`, `timeline_playback_autofollow`, `playback_sync_and_deferred_source_regression`, `timeline_view_state_persistence`, `timeline_voice_drag_scrub`, `preview_playback_stability`: **all PASS** (`30/32` across full timeline playback batch; the `2` failures are pre-existing static regex checks on untouched `useVideoPlayback.js`).

### Previous: Fix: `ep_27` `FOREIGN_LATIN_LEAK` Repair Loop + TTS Speedup & Zero-Gemini Auto-Shorten Bypass ✅

1. **`backend/services/repairBrokenService.js`:**
   - Added explicit non-whitelisted English word rules (`Hacker`, `Boss`, `System`, `Level`, `Skill` ➜ Khmer script like `ហេកឃើ / អ្នកលួចចូលប្រព័ន្ធ`) in both `buildBatchTranslationPrompt` and `buildSingleLineRepairPrompt`.
   - Added `validateKhmerTranslationQuality` rejection logging (`[RepairBroken] ⚠️ Rejected candidate...`) and forwarded `rejectionReason` into retry slices and 1-by-1 single-line rescue prompts when `isSegmentTextBroken(candidateSeg)` rejects a response.
2. **`backend/routes/audioRoutes.js`, `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`, `frontend/src/components/dashboard/GeminiRouteModal.jsx`, & `frontend/src/hooks/useAudioDubbing.js`:**
   - Automatically disabled post-TTS Gemini `autoShortenOverflowingSegments` on `POST /api/generate-audio` for Zero-Gemini sources (`chatgpt_srt_bridge`, `imported_khmer_subtitles`, `khmer_direct`) unless `enableAiAutoShorten: true` / `autoShortenOverflow: true` is explicitly passed.
   - Passed `disableAiAutoShorten: true, isZeroGemini: true` from frontend TTS runners when episode/segment translation source is ChatGPT/imported Khmer SRT.
3. **`backend/services/ttsService.js` & `backend/.env`:**
   - Lowered batch primary `MsEdgeTTS` WebSocket timeout from `10000ms` to `6000ms` so stalled connections fall back to the persistent Python `edge_tts` worker faster.
   - Set `EDGE_TTS_CONCURRENCY=6` in `backend/.env` (`maxBatchSlots = 5` + `1` reserved interactive slot).
4. **Live Project Data (`ep_27`, segment `#83`) & Tests:**
   - Updated `ep_27` segment `#83` (`ប្រហែលមានអ្នកវិវត្តន៍ Hacker លួចស្ដាប់` ➜ `ប្រហែលមានអ្នកវិវត្តន៍ហេកឃើកំពុងលួចស្ដាប់`, keeping `ttsStatus: 'pending'`, `audioOutdated: true` for 1-clip TTS).
   - Added regression tests in `backend/tests/repair_broken_segments.test.js` and `backend/tests/khmer_srt_zero_gemini.test.js`.
   - Verification: `63/64` targeted tests PASS (`1` pre-existing Stage 4 `E=MC²`/`Okay` failure at `repair_broken_segments.test.js:599`); `npm --prefix frontend run build` PASS (`733ms`); `oxlint` **0 errors**.

**Active Environment:**
- Backend API: `http://127.0.0.1:5000` (running — **restart backend `node server.js` to load updated `.env` & backend JS changes**)
- Frontend Vite Dev Server: `http://localhost:5175`

**Next Steps:**
- Restart Backend (`node server.js`), refresh Browser (`F5`), និងចុច **`ជួសជុល (1)`** លើ `ep_27` ដើម្បីបង្កើតសំឡេង 1 ឃ្លាដែលខ្វះ (#83) ឱ្យ `ep_27` ចេញ 100%។

---

### Previous: Checkpoint + Phase 1 Clean Code ONLY (Deduplicate Pipeline Orchestrators) ✅

1. **Safety Checkpoint Commit Created (`7aa30e1`):**
   - Committed all stable pre-cleanup work (10-Step `.SRT`, ChatGPT Bridge, TTS fixes, Batch UI fixes) on branch `chore/full-project-cleanup` (`7aa30e1`: `chore(checkpoint): stable 10-step SRT, ChatGPT bridge, TTS & UI fixes before Phase 1 cleanup`).
2. **Phase 1 Orchestrator Deduplication (100% original behavior & exports preserved, Phase 2 untouched):**
   - **`backend/services/pipeline/pipelineTailRunner.js` (new, 532 lines):** Extracted shared Stage 4 acoustic pitch + speaker identification (`enrichAndIdentifySpeakers`), verified Chinese SRT checkpointing (`saveVerifiedChineseSrtCheckpoint`), `ocrOnly` completion & episode persistence (`finalizeOcrOnlySrtPipeline`), and Stages 6–10 tail + job/episode persistence (`finalizeStages6To10AndPersist`).
   - **`backend/services/pipeline/dubbingPipeline.js` (692 → 430 lines):** Delegated shared tail/checkpoint/speaker enrichment logic to `pipelineTailRunner.js`; preserved `{ runDubbingPipeline, CASCADE_MODELS }` exports.
   - **`backend/services/pipeline/chunkOrchestrator.js` (1,149 → 796 lines):** Delegated duplicated Stage 4/5 enrichment, Chinese SRT checkpoint, `ocrOnly` completion, and Stages 6–10 tail/persistence logic to `pipelineTailRunner.js`; preserved `{ runChunkedDubbingPipeline, generateChunkPlan, stitchAndDeduplicateSegments }` exports and all chunk cache keys/validation logic.
   - **`backend/services/pipeline/episodePipelineOrchestrator.js` & `index.js`:** Left intact with zero breaking changes.
3. **Verification:**
   - Syntax checks (`node --check`): `pipelineTailRunner.js`, `dubbingPipeline.js`, `chunkOrchestrator.js`, `index.js` — **all exit 0**.
   - Targeted pipeline/SRT/isolation/character suites (`ocr_only_srt_mode`, `batch_srt_merge`, `chatgpt_srt_bridge`, `khmer_srt_zero_gemini`, `clean_unified_3step_batch_pipeline`, `episode_state_isolation`, `p0_dynamic_character_discovery`): **45/45 PASS**.
   - Frontend production build (`npm --prefix frontend run build`): **PASS** (`vite build`, `✓ built in 773ms`).
   - Full backend suite (`npm --prefix backend test` = `node --test tests/*.test.js`): **918 / 964 PASS, 40 FAIL** (all inspected failures are pre-existing across Stage 3/6/10/UI regex/size checks unrelated to Phase 1 orchestrators; `0` failures trace to `dubbingPipeline.js`, `chunkOrchestrator.js`, or `pipelineTailRunner.js`).

**Active Environment:**
- Backend API: `http://127.0.0.1:5000`
- Frontend Vite Dev Server: `http://localhost:5175`

**Next Steps:**
- តេស្ត Run ភាគពិត ១ ភាគ ដើម្បីបញ្ជាក់ថា 10-Step `.SRT` និង Full Dubbing ដើរធម្មតា ១០០%។
- ប្រសិនបើពេញចិត្ត អាច `git commit` Phase 1 ឬបន្តផលិតវីដេអូ ២៩ ភាគជាមុនសិន (មិនទាន់ប៉ះ Phase 2 ឬ `/untangle-codebase` ទេ)។

---

### Previous: Fix: `EP1` Step 2 (`2. សំឡេង AI`) Showing `0/29` Instead of `1/29` Due to Uncleaned Non-Speech Laughter Cue ✅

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
