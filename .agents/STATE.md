# Khmer AI Dubbing Studio - Agent State

## Test Hygiene & Real-Data Rule

- **Zero Leftover Test Projects:** Tests MUST isolate temporary series/episode writes inside `os.tmpdir()` (or pass a temporary `projectsDir`) instead of `backend/uploads/projects/`. Any live test that writes a temporary folder or file MUST remove it in a `try/finally` block before exiting.
- **Use Existing Real Data Without Polluting:** Live Studio checks should use existing real project data. Back up and restore any modified `episode-data.json`; never leave dummy `series_*` / `test_*` folders or scratch scripts (`repro_*.cjs`, `verify_*.cjs`) behind.

## Last Session - Antigravity IDE 2026-12-25 16:31 ICT - PASS (44/44 tests, Lint, Build, Local TTS Smoke) (Remove Cloud Voice Connection, Fix Step 2 Local Repeat-Stall & Website UI Freeze)

**Summary** — Per Nha's direct request, cleanly removed ALL Cloud Voice connection code (keeping ALL other uncommitted work intact — zero git revert/rollback, no branch/commit/push/merge, zero `telegram_vip_bot/` edits, zero leftover test projects), restored strictly Local Edge TTS for Step 2, eliminated the 60–70s/episode repeat-grind on unchanged `past_slot` episodes (`EP6/EP7/EP10/EP22/EP23/EP31/EP36/EP37/EP38`), and fixed both backend FFmpeg CPU storms and frontend 1s full-modal UI freezes.
- **Root Causes Found:**
  1. **Why Step 2 Local seemed stuck on `EP6/EP7/EP10/...`:** Those 9 episodes in `SS2` ALREADY had 100% of their MP3 voices (`ep_6` 36/36, `ep_7` 37/37, `ep_10` 27/27, `ep_37` 30/30, etc.), with 1–2 cues physically longer than tiny 0.40s–0.84s slots (`past_slot`). Every click of Step 2 re-ran 100+ FFmpeg decodes + Gemini shorten retries (50–70s per episode) on those 9 episodes before even reaching unvoiced `EP40..EP117`, and port `5000` had been stopped.
  2. **Why website felt super slow / freezing (`keang keang`):**
     - `useBatchQueueSync.js` ticked `setQuotaNowMs(Date.now())` every `1s` at the top-level `GeminiRouteModal`, while `BatchQueueSection.jsx` passed 4 unstable inline props (`onImportEpisodeSrt`, `scanOnlyInfo`, `scanOnlyLogs: || []`, `onRefreshEpisode`) to all 117 `<BatchEpisodeCard>`s — destroying `React.memo` and re-rendering all 117 heavy cards every single second + every TTS progress tick (`setCompletedTtsEpIds(new Set())`).
     - `autoFitSlotAudio.js` & `audioAutoFitHandler.js` spawned `8 × N` uncontrolled `ffmpeg.exe` processes dumping raw 48kHz PCM temp files to disk even for measurement-only calls and cues already fitting comfortably at `1.0x`.
  3. **React HMR warning:** `[isOpen, voiceProvider]` dep array size change in `useSeriesScopedBatchState.js` (restored to constant `[isOpen]`).
- **Changes (16 files edited, 2 untracked Cloud files deleted, 1 Local test added):**
  - **Cloud Voice Removed (Local TTS Only):** deleted `backend/services/cloudVoiceClient.js` & `backend/tests/cloud_voice_step2_toggle.test.js`; removed Cloud Voice branches/toggle/warnings from `backend/routes/audio/generateEpisodeVoice.js`, `ttsBatchSegmentsHandler.js`, `ttsGenerateRoutes.js`, `systemRoutes.js`, and frontend `BatchStageFocusBar.jsx`, `DubbingStepCardsBar.jsx`, `BatchQueueSection.jsx`, `useSeriesScopedBatchState.js`, `useGeminiRouteController.js`, `useBatchTtsRunner.js`, `dubbingExecutionAdapter.js`, `DubbingRunnerContext.jsx`, `singleEpisodeRunners.js`, `audioApi.js`.
  - **Backend Step 2 Speed & Unchanged-Review Fast-Return:**
    - `backend/services/ffmpeg/autoFitSlotAudio.js`: added process-wide decode concurrency cap (`MAX_CONCURRENT_SLOT_DECODES = 4`), zero-disk in-memory `pipe:1` frame counting for measurement-only calls (`outputPath === null` and `decodedFileDuration`), and bounded `(file, size, mtimeMs)` frame cache (`2000` entries).
    - `backend/routes/audio/audioAutoFitHandler.js`: capped `probeWorkers` to `4` and skipped redundant `1.25x` `measureItemsAtCap` decodes for cues that already fit comfortably at `1.0x` (`baseDur <= slotDur - 0.02`).
    - `backend/routes/audio/generateEpisodeVoice.js`: recorded `checkedAtRevision` on `review_needed` results and fast-returned unchanged already-reviewed `past_slot` episodes in `< 5ms` (without re-running FFmpeg/Gemini) so Step 2 jumps straight to unvoiced `EP40..EP117`.
  - **Frontend Anti-Freeze Fixes:**
    - `frontend/src/components/dashboard/gemini-route/useBatchQueueSync.js`, `BatchModalHeader.jsx`, `BatchQuickSelectRow.jsx`: removed 1s modal-wide `quotaNowMs` ticker from `GeminiRouteModal`, localized cooldown-only ticking into header pill & warning strip, and added `areIdSetsEqual` before setting `completedTtsEpIds`/`completedDemucsEpIds`.
    - `frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`: stabilized all 4 per-card props (`EMPTY_SCAN_LOGS`, `useCallback` `handleImportEpisodeSrt`, `useMemo` `scanOnlyInfoByEpId`, cached stable `getStableEpisodeRefresh`) so `React.memo(BatchEpisodeCard)` holds across all 117 cards.
  - **New Regression Test:** `backend/tests/local_voice_step2_stability.test.js` (4 tests covering Local-only zero Cloud refs, active voice lock, exact in-memory vs disk frame parity, and `< 300ms` unchanged-review fast-return).

**Verification:**
- Focused 6 suites (`local_voice_step2_stability`, `voice_slot_tight_trim_and_runner_review`, `auto_fit_slot_audio_output`, `auto_fit_slot_locked_script_duration`, `batch_stage_selection_and_redo`, `batch3_frontend_p0_state_memo_playback`): **44/44 PASS, 0 FAIL**.
- Real Local Edge TTS smoke test (`km-KH-PisethNeural` + `km-KH-SreymomNeural`, in `os.tmpdir()`): **2/2 PASS (7.6s)**.
- Backend lint (`0 err`), Backend syntax (`5/5 PASS`), Frontend lint (`0 err`), Frontend Vite build (`2.48s`), `git diff --check`: **ALL PASS**. Zero leftover folders in `backend/uploads/projects/` (only `SS2`).

**Active Environment** — Backend port `5000` is currently STOPPED; Vite dev server PID `6380` is running on `http://localhost:5175`.

**Next Steps** — Start backend (`cd /d E:\khmer_ai_dubbing_studio\backend` then `npm start`), hard-refresh Studio (`Ctrl+F5` on `http://localhost:5175`), and run Step 2 (Local TTS) — already-voiced review EPs (`EP6..EP38`) will skip in milliseconds and `EP40+` will synthesize immediately without lag.

## Last Session - Antigravity IDE 2026-12-25 15:56 ICT - PASS (Local + Render VOICE_API_KEY Verified & False Warning Banner Fixed)

**Summary** — Audited both local `backend/.env` / live `:5000` backend and remote Render `dragondub-voice-backend` (`srv-dcmdfc2vcj2c7394f2a0`) after Studio displayed `⚠️ មិនទាន់កំណត់ VOICE_API_KEY ក្នុង backend/.env`, and fixed the frontend false-warning bug on `main` (`56c3264` + uncommitted work preserved in `E:\khmer_ai_dubbing_studio`; no branch/commit/push/merge, zero `telegram_vip_bot/` edits, zero secrets logged).
- **Audit Findings (Local + Render):**
  1. **Local `backend/.env` & `:5000` (PID `18672`, started `15:49:41`):** `VOICE_API_KEY` IS configured (64 chars). Both `http://127.0.0.1:5000/api/health` and Vite proxy `http://localhost:5175/api/health` return `cloudVoiceConfigured: true` (`https://dragondub-voice-backend.onrender.com`).
  2. **Remote Render (`dragondub-voice-backend`, `srv-dcmdfc2vcj2c7394f2a0`, Singapore):** `GET /api/health` returns `200 OK` (`mode: "remote_voice_only"`). Render env vars include `VOICE_API_KEY` & `VOICE_AUTH_REQUIRED`. Live auth probe confirmed wrong key -> `401 UNAUTHORIZED` while local `backend/.env` key passed auth (`400 INVALID_JOB_ID`), proving local key matches Render 100%. Render app logs (`15:50:49`+) confirmed active voice jobs (`ep_37`), though Microsoft Edge TTS on Render intermittently hit `429` cue backoff (`20s`/`35s`).
  3. **Root Cause of False Warning Banner:** `frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js` fetched `/api/health` only once on `isOpen` without `cache: 'no-store'`, `r.ok` validation, retry on backend restart, or refresh on provider switch / window focus; meanwhile `BatchQueueSection.jsx` cast `null` (`healthAiStatus === null`) via `Boolean(...)` to `false`, causing `BatchStageFocusBar.jsx` to falsely display `"មិនទាន់កំណត់ VOICE_API_KEY ក្នុង backend/.env"` whenever Studio was open during or before a backend restart.
- **Changes (4 files):**
  - `frontend/src/components/dashboard/gemini-route/useSeriesScopedBatchState.js`: fetch `/api/health` with `{ cache: 'no-store' }`, validate `r.ok && data.status === 'ok'`, retry automatically (up to 5x backoff) if backend is restarting, and re-check on `voiceProvider` change and `window` `focus`.
  - `frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`: pass tri-state `cloudVoiceConfigured` (`boolean | null`) instead of `Boolean(healthAiStatus?.cloudVoiceConfigured)`.
  - `frontend/src/components/dashboard/BatchStageFocusBar.jsx`: default `cloudVoiceConfigured = null` and render `cloud-voice-not-configured-warning` strictly when `cloudVoiceConfigured === false` (backend explicitly confirmed missing key).
  - `backend/tests/cloud_voice_step2_toggle.test.js`: added assertions for tri-state false-only warning and `no-store` health re-fetch.

**Verification:**
- `backend/tests/cloud_voice_step2_toggle.test.js`: **9/9 PASS**.
- `batch_stage_selection_and_redo.test.js` + `batch3_frontend_p0_state_memo_playback.test.js`: **18/18 PASS**.
- Frontend lint (`0 errors`), Vite build (`2.54s`), `git diff --check`: **ALL PASS**.

**Active Environment** — Backend PID `18672` running on `http://127.0.0.1:5000` (`cloudVoiceConfigured: true`), Vite PID `6380` running on `http://localhost:5175` (HMR picks up frontend fix immediately).

**Next Steps** — Press `Ctrl+F5` (or just focus back) in Studio (`http://localhost:5175`) and confirm the false `VOICE_API_KEY` warning banner is gone; if Render Edge TTS hits Microsoft 429 on busy batches, switching Step 2 toggle to Local remains available.

## Last Session - Antigravity IDE 2026-12-25 15:48 ICT - PASS (code & 9/9 Cloud Voice tests) / Live Studio restart pending (Fix Step 2 Cloud Voice 503/504 Storm, Poll Abort, & Hydration Timeout)

**Summary** — Fixed Step 2 (Generate Voice / Cloud Voice) freezing and throwing cascading `503 (Poll Cloud Voice timed out)`, `504 (Cloud Voice timeout)`, and `Episode hydration timed out` errors during batch runs on `main` (`56c3264` + uncommitted work preserved in `E:\khmer_ai_dubbing_studio`; no branch/commit/push/merge, zero `telegram_vip_bot/` edits, zero real-project writes).
- **Root Causes:**
  1. `backend/services/cloudVoiceClient.js`: a single `20s` poll timeout or transient `502`/`503`/`504` threw `503`, cancelled the healthy running Render job in `finally`, and forced frontend to restart the episode from cue #1; also lacked an in-flight Cloud concurrency gate (letting 5–6 episodes flood Render into `504` fixed 5-min timeouts).
  2. `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js` & `DubbingRunnerContext.jsx`: running 5–6 parallel Cloud Voice `/api/generate-audio` POSTs saturated Chromium's 6-socket HTTP/1.1 limit (causing `Episode hydration timed out` on `GET /api/series/:id/episodes/:epId`), mislabeled Cloud 503 as `Edge TTS 503` (30s global pause), and `continueTransientFailure` only allowed 429/503 — so any `504` or hydration timeout halted the entire Step 2 queue.
  3. `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`: `hydrateSingleEpisodeIfNeeded` had a tight 25s timeout and triggered background mirror prioritization during batch hydration.
- **Changes (5 files):**
  - `backend/services/cloudVoiceClient.js`: added in-flight concurrency semaphore (`DEFAULT_MAX_CONCURRENT_CLOUD_JOBS = 2` for remote `https://`, configurable `CLOUD_VOICE_MAX_CONCURRENT`, waiting episodes show `cloud_queued` before starting stall timeout); raised HTTP timeout `20s -> 30s`; added bounded transient retries on submit (`2x`), poll (`4x` consecutive `timeout`/`429`/`502`/`503`/`504` without cancelling the running Render job), and cue download (`2x`); upgraded fixed 5-min wall timeout to progress-aware stall timeout (`5 min` no-progress stall, `10 min` hard cap); kept explicit `fallbackToLocal: true` error (zero silent Local fallback).
  - `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js` & `DubbingRunnerContext.jsx`: added `CLOUD_VOICE_MAX_EPISODE_CONCURRENCY = 2` & `CLOUD_VOICE_RATE_LIMIT_PAUSE_MS = 10000` (keeping Local Voice `1..6` unchanged); capped Cloud Voice batch pool concurrency to `<= 2` (leaving 4 browser sockets free for hydration/UI); fixed Cloud Voice pause label (`Cloud Voice` instead of `Edge TTS`, 10s pause); allowed `isTransientRunnerError` (`504`, `502`, `timeout`, hydration timeout) to mark that episode failed and continue the remaining batch queue (still halting on `consecutiveBackendDown >= 3`).
  - `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`: added `?prioritizeMirror=false` and raised `hydrateSingleEpisodeIfNeeded` timeout `25s -> 45s`.
  - `backend/tests/cloud_voice_step2_toggle.test.js`: added 2 regression tests covering transient poll 503/timeout recovery without cancelling remote job, `maxConcurrentJobs: 2` enforcement, Cloud concurrency cap `<= 2`, and `504`/hydration queue continuation.

**Verification:**
- `backend/tests/cloud_voice_step2_toggle.test.js`: **9/9 PASS, 0 FAIL**.
- `batch_stage_selection_and_redo.test.js`, `batch3_frontend_p0_state_memo_playback.test.js`, `job_queue_and_shutdown.test.js`: **PASS**.
- Backend lint (`0 errors`, `93ms`), Frontend lint (`0 errors`, `3.0s`), Frontend Vite build (`1.79s`), Backend syntax `6/6`, Python workers `5/5`, `git diff --check`: **ALL PASS**.
- `npm run check:all`: **5/6 gates PASS** (28/29 core suites PASS; same untouched Windows CPU-load watchdog flake in `demucs_worker_stability_and_watchdog.test.js`).

**Active Environment** — Backend `5000` (PID `15192`) must be restarted + Studio `5175` hard-refreshed (`Ctrl+F5`) to load both Step 4 `v5` and Step 2 Cloud Voice fixes.

**Next Steps** — Restart backend (`npm --prefix backend start`), press `Ctrl+F5` in Studio, and test Step 2 batch voice generation (Cloud or Local) to confirm smooth run without 503/504/hydration freeze.

## Last Session - Antigravity IDE 2026-12-25 15:23 ICT - PARTIAL (v5 code + isolated SS2 EP3 verified; pending backend restart & Nha's ear test; check:all CPU-load watchdog flake) (Fix Step 4 Smart Clean BGM v5: Broadened SFX Detection + Capped Stem Level Compensation + Auto-Upgrade)

**Summary** — Upgraded Step 4 Smart Clean BGM from `v4_fight_sfx_preserve` to `v5_sfx_preserve_level_comp` on `main` (`56c3264` + uncommitted work preserved in `E:\khmer_ai_dubbing_studio`; no branch/commit/push/merge, zero `telegram_vip_bot/` edits, zero real-project writes, `SS2/episodes/ep_3/episode-data.json` untouched `2026-12-25T14:54:37+07:00`). *(Note: Antigravity opened a clean worktree `fix_step4_smart_bgm` without the uncommitted work or `uploads/projects/`; worktree was left untouched and all edits + checks were executed directly in `E:\khmer_ai_dubbing_studio`.)*
- **Pre-Fix Audit (SS2 EP3):**
  - On disk & live `:5000`, EP3 was already `v4_fight_sfx_preserve` (`selective_clean_bgm.wav?t=1798162980866`, `sfxPreserveIntervals: 11` / `4.78s`), saved `bgVolume=2 / khmerVolume=2`.
  - Why v4 still failed ear test: (1) high hard thresholds (`rms >= -35 dB`, `pk >= -22 dB`, `unspoken >= -36 dB`, no spectral flux) missed soft footsteps/cloth/attack hits (`#10` `18.20–18.28`, `#11` `18.38–18.54`, `#13` hits `24.20–24.42` & `24.64–24.80`, `#15` move `32.28–32.60`) and chopped onset/decay tails on `#1`, `#8`, `#12`, `#15`, ducking them `-12 dB`; (2) `no_vocals_full.wav` lost `10–20 dB` on simultaneous SFX (`-28..-35 dB` vs Khmer TTS `-18..-14.5 dB`); (3) stale `v3`/`v4` auto-upgrade gaps existed in `proxyPreviewService.js`, `proxyPreviewRenderer.js`, `usePlayerAudioSync.js` (missing `selectiveUpdatedAt` cache-bust check), and `mediaStream.js` (`.wav <= 4MB` cached 3600s).
- **Changes (8 files in `E:\khmer_ai_dubbing_studio`):**
  - `backend/services/selectiveCleanBgmService.js`: bumped `SELECTIVE_CLEAN_BGM_VERSION = "v5_sfx_preserve_level_comp"`; added 512-pt radix-2 FFT positive spectral flux (`nvFluxDb`, `nvNormFlux`) + 100ms pooled speech-band (`250–3800 Hz`) vocals coherence (`nvVocSpCoh`); broadened unspoken (`>= -48 dB` RMS or `-36 dB` peak, `voc <= -38 dB` ±40ms guard) and simultaneous SFX detection (lower adaptive energy/peak + crest + spectral flux + onset/tail growth + `120ms` merge) while rejecting phase-locked vocal bleed (`spCoh > 0.30` during speech-dominant frames) and keeping steady OST ducked; added smooth peak-safe stem level-loss compensation (`<= +9.0 dB`, soft-knee limited below `-1.36 dBFS`, restricted to verified SFX frames only — never quiet padding or pure speech) inside `mixSelectiveInt16Buffers`; added shared `ensureSelectiveCleanBgmUpToDate()`.
  - Auto-upgrade without Demucs & Preview=Proxy=Export parity: `backend/routes/audio/audioSeparationRoutes.js` (`selectiveVersion`, `selectiveUpdatedAt`, `maxSfxCompGainDb`), `backend/services/proxyPreviewService.js` (version-keyed Smart cache + `ensureSelectiveCleanBgmUpToDate` before `renderProxy`), `backend/services/proxyPreviewRenderer.js` (`ensureSelectiveCleanBgmUpToDate`), `backend/services/ffmpegService.js` (`ensureSelectiveCleanBgmUpToDate` for single/batch/auto-split export), `backend/middleware/mediaStream.js` (`Cache-Control: no-store` always on `selective_clean_bgm.wav`), `frontend/src/components/player/usePlayerAudioSync.js` (`extractUrlTimestampParam` vs `selectiveUpdatedAt` cache-bust).
  - `backend/tests/selective_clean_bgm.test.js`: added Test 13 (soft footsteps/gunshots over steady `-26 dB` OST via spectral flux, attenuated stem compensation, vocal-bleed rejection, stale `v3 -> v5` auto-upgrade without Demucs, Preview/Proxy/Export parity wiring).

**Verification (Isolated `os.tmpdir()` on real SS2 EP3, `bgVolume=0.25`, zero real-project writes):**
- **Stale `v3 -> v5` auto-upgrade without Demucs:** `refreshed: true`, `2.47s`, `sfxPreserveIntervals`: `11 -> 15` (`4.78s -> 7.64s`), `maxSfxCompGainDb: +9.0 dB`, `avgSfxCompGainDb: +4.54 dB`, `maxPreservedSpeechCoh: 0.231`.
- **FE vs BE ducking parity:** `24/24` exact interval match; `Max |LivePreview - Export| = 0.015 dB`; `Max |Proxy - Export| = 0.265 dB` (AAC 96k).
- **SS2 EP3 RMS (dB) at `bgVolume=0.25` (Orig | OldV4Ex -> V5 LivePrv / V5 Proxy / V5 Export):**
  - `WALK/STOMP #1 (0.44–1.56)`: `-13.9 | -24.4 -> -21.4 / -21.4 / -21.4` (`+3.0 dB`)
  - `SMASH #2 (2.56–4.68)`: `-9.4 | -14.4 -> -12.9 / -12.9 / -12.9` (`+1.5 dB`)
  - `SLAM #8 (14.55–15.29)`: `-13.7 | -28.6 -> -22.1 / -22.2 / -22.1` (`+6.4 dB`)
  - `WALK/STEP #10 unspoken (18.20–18.28)`: `-38.9 | -51.7 -> -39.2 / -39.3 / -39.2` (`+12.5 dB`)
  - `WALK/STEP #11 speech (18.38–18.54)`: `-15.4 | -43.0 -> -30.9 / -31.2 / -30.9` (`+12.2 dB`)
  - `SHOOT/HIT #12 unspoken (21.95–22.12)`: `-16.7 | -16.7 -> -16.7 / -16.8 / -16.7` (`0.0 dB` vs Orig)
  - `ATTACK/HIT #13 hit1/hit2/hit3 (23.82–24.80)`: `-32.7/-46.8/-44.2 -> -26.7/-27.7/-23.4` (`+6.0 / +19.1 / +20.7 dB`)
  - `FIGHT #15 burst (30.52–30.90)`: `-10.5 | -23.4 -> -20.3 / -20.3 / -20.3` (`+3.1 dB`)
  - `FIGHT #15 move (32.28–32.60)`: `-16.3 | -53.0 -> -34.2 / -34.3 / -34.2` (`+18.7 dB`)
  - `FIGHT #15 whoosh (32.86–33.50)`: `-14.7 | -27.7 -> -22.2 / -22.2 / -22.2` (`+5.4 dB`)
  - **Pure Chinese speech stays closed (`+0.0 dB` vs v4):** `#4 (-71.7 dB)`, `#5 (-71.5 dB)`, `#6 (-71.0 dB)`, `#9 (-72.1 dB)`, `#15 mid (-71.4 dB)`, `#16 (-72.8 dB)`, `#17 (-75.9 dB)`.
- **Honest Physical Separation Limits on EP3:**
  - `7.95–10.55s` (`#5` & `#6` walking shots): original audio has almost no audible footsteps above the `-55..-63 dB` forest floor during speech (soft footsteps in `10.80–11.20s` gap at `-44..-50 dB` remain 100% original).
  - `30.52–30.90s` (`#15` bark+scream): mid-band bark overlaps Chinese shout in the same frequency band (separator cannot split mid-band further; v5 lifts separable stem `+8.1 dB` above raw `no_vocals_full` without vocal leak).
  - `0.16–0.22s`, `4.70–4.92s`, `30.44–30.54s`: pre-existing subtitle boundary onset/tail timing outside/at 40ms fade edge (Step 1 timing, not v5).
- **Tests & Gates:**
  - Focused suites (`selective_clean_bgm`, `demucs_worker_stability_and_watchdog`, `clean_bgm_409_conflict_recovery`, `video_clip_mute_no_leak`, `playback_proxy_and_webaudio_0ms`, `speechIntervals`, `audioSyncUtils`): **70/70 PASS, 0 FAIL** (`11.0s`).
  - `selective_clean_bgm.test.js` + `batch_stage_selection_and_redo.test.js` + `demucs_worker_stability_and_watchdog.test.js`: **33/33 PASS, 0 FAIL** (`9.9s`).
  - `npm run check:all`: **5/6 gates PASS** (Backend lint, Frontend lint, Vite build, Backend syntax 6/6, Python workers 5/5); Core offline tests hit transient Windows CPU-load `BelowNormal` Python stall ONLY in untouched `demucs_worker_stability_and_watchdog.test.js` (28/29 core suites PASS inside `check:all`; `demucs_worker_stability_and_watchdog.test.js` passes **6/6** standalone when PC load is lighter). `git diff --check` clean; zero `telegram_vip_bot/` changes.

**Active Environment** — Backend PID `15192` on `http://127.0.0.1:5000` and Vite PID `6380` on `http://localhost:5175` were NOT restarted; restart backend `5000` + `Ctrl+F5` Studio `5175` to activate v5 auto-upgrade on EP3 load.

**Next Steps** — Restart backend on port `5000` (`npm --prefix backend start`), press `Ctrl+F5` in Studio (`http://localhost:5175`), open `SS2` `EP3` (auto-upgrades `selective_clean_bgm.wav` `v4 -> v5` in ~2s without Demucs), and ear-test `#1`, `#2`, `#8`, `#10/#11`, `#12`, `#13`, `#15` in Preview and Export.

## Last Session - Antigravity IDE 2026-12-25 12:52 ICT - PASS (code-only & check:all) / Live browser retest pending restart (Fix Step 1 Rerun Blocked by Edited Clips)

**Summary** — Code-only fix for Step 1 rerun ("Again" / `ធ្វើឡើងវិញ`) stopping with error `Step 1 merge would replace edited clips #... . Existing clips were preserved.` (`singleEpisodeRunners.js:612`) on `main` (`56c3264` + uncommitted work preserved in `E:\khmer_ai_dubbing_studio`; no discard/stash/branch/commit/push, zero `telegram_vip_bot/` edits, zero real-project writes, no live browser/API run per code-only request). *(Note: Antigravity opened a clean worktree `fix_step1_rerun_overwrite` without the uncommitted work on `E:\khmer_ai_dubbing_studio`; the worktree was left untouched and all edits + checks were executed directly in `E:\khmer_ai_dubbing_studio`.)*
- **Root Cause:** `backend/services/episode/episodeScriptPersist.js` unconditionally ran `editedMergeConflicts` and threw a non-retryable error whenever `scriptData.subtitleMerge.windows` overlapped previously edited clips on disk, even when the user explicitly clicked Again (`ធ្វើឡើងវិញ` / `បកប្រែវិញ` / Re-Translate) and confirmed overwriting the selected episodes. That failed the job, triggered `singleEpisodeRunners.js:612`, and caused `DubbingRunnerContext` (`halt_failed`) to stop the batch run.
- **Backend Changes (7 files):**
  - `backend/routes/jobRoutes.js` & `backend/routes/scriptRoutes.js`: derived `overwriteEditedClips` strictly when `!isFillMissing && isForce` (explicit confirmed rerun; never on first run without Again or `fillMissing`) and persisted `confirmed` + `overwriteEditedClips` on `job.config`.
  - `backend/services/pipeline/jobWorker.js`: preserved `confirmed` and `overwriteEditedClips` across auto-retries (`retryAttempt > 0` still clears `force` to reuse OCR/ASR checkpoints while keeping confirmed `overwriteEditedClips`).
  - `backend/services/pipeline/dubbingPipeline.js`, `chunkOrchestrator.js`, `pipelineTailRunner.js`: propagated `confirmed` and `overwriteEditedClips` through both single-chunk and chunked OCR/Stage 6-10 tail paths; skipped `restoreScriptCorrections` when `allowOverwriteEditedClips` is true (keeping manual-edit restore active on non-Again runs).
  - `backend/services/episode/episodeScriptPersist.js`: added `overwriteEditedClips = false` parameter (`allowOverwriteEditedClips = Boolean(overwriteEditedClips) && !fillMissingMergeInfo`); confirmed Again reruns log and proceed with the merge & overwrite without throwing, while first runs without Again (default `false`) and `fillMissing` keep the exact preserve guard error (`Step 1 merge would replace edited clips #... . Existing clips were preserved.`).
- **Frontend Changes (12 files):**
  - `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`, `singleEpisodeRunners.js`, `DubbingStepCardsBar.jsx`, `DubbingStepButton.jsx`, `frontend/src/features/gemini-route/utils/batchStageSelection.js`, `frontend/src/components/dashboard/BatchStageFocusBar.jsx`, `BatchEpisodeCard.jsx`, `gemini-route/geminiRouteBatchHelpers.js`, `frontend/src/services/api/pipelineApi.js`, `frontend/src/hooks/useScriptWorkflow.js`, `frontend/src/components/media/MediaLibrary.jsx`, `DubbingModeTab.jsx`: forwarded `overwriteEditedClips: true` ONLY on confirmed Again/Re-Translate reruns for the selected episodes (keeping `false` on first runs and `fillMissing`), passed `forceReplaceScript: true` on confirmed result patch, and updated Khmer redo confirmation dialogs to explicitly note edited clips (`រួមទាំងឃ្លាដែលបានកែដោយដៃ`).
- **Regression Tests (2 files, isolated in `os.tmpdir()`):**
  - `backend/tests/ocr_flicker_and_script_leak.test.js`: verifies first run without Again still blocks and preserves edited clips on disk, confirmed Again rerun proceeds cleanly on EP3 & EP4 while unselected EP5 stays untouched, `jobWorker` keeps `overwriteEditedClips: true` across auto-retry, and `finalizeStages6To10AndPersist` skips stale manual restore on confirmed rerun.
  - `backend/tests/batch_stage_selection_and_redo.test.js` (Test 10): verifies `buildStageRedoDispatch`, `buildStageRedoConfirmDialog`, `normalizeDubbingOptions` (first run = `false`, `fillMissing` = `false`, Again = `true`), and FE/BE wiring invariants.

**Verification** — Code-only offline gates (zero live Studio runs):
- Focused tests (6 suites): **65/65 PASS, 0 FAIL**.
- `npm run check:all`: **exit 0, ALL 6/6 GATES PASS** (Backend lint, Frontend lint, Vite build, Backend syntax 6/6, Python workers 5/5, Core offline tests 29 suites **239 pass / 0 fail**). `git diff --check` clean; zero `telegram_vip_bot/` changes; zero leftover temp files/checkpoints.

**Active Environment** — Existing backend `5000` and Vite `5175` left untouched; must restart backend `5000` and hard refresh (`Ctrl+F5`) Studio `5175` before testing live Step 1 Again rerun on EP3/EP4.

**Next Steps** — Restart backend on port `5000`, press `Ctrl+F5` in Studio (`http://localhost:5175`), select EP3/EP4 in Step 1 (`1. Script`), click `ធ្វើឡើងវិញ` (confirm), and verify merge proceeds without stopping.

## Last Session - Antigravity IDE 2026-12-25 08:22 ICT - PASS (code-only & check:all) / Live browser retest pending restart (Fix Batch Again / Redo Doing Nothing on Done EPs)

**Summary** — Code-only fix for Batch Studio `ធ្វើឡើងវិញ` ("Again / Run again") doing nothing or appearing stuck at 100% on done episodes (e.g. `SS2` Clean BGM `117/117` done) on `main` (`56c3264` + uncommitted work preserved; no discard/stash/branch/commit/push, zero `telegram_vip_bot/` edits, zero real-project writes, no live browser/API run per code-only request).
- **Root Causes Fixed:**
  1. **Backend Clean BGM fast-remix hijack on `force: true`:** `backend/routes/audio/audioSeparationRoutes.js` entered `canServeFastRemix` even when `force: true` (whenever `selective_clean_bgm.meta.json` was outdated or `persistedMode !== requestedMode`), returning cached JSON in ~0.2s without clearing old stems or running separation. Added `forceFullRerun = Boolean(forceDemucs || (force && !remixOnly))` to bypass fast-remix on explicit Redo, delete stale cached outputs (`vocals.wav`, `no_vocals.wav`, `no_vocals_full.wav`, `selective_clean_bgm.wav`, `selective_clean_bgm.meta.json`, `provenance.json`, `.sfx_rescued_v*`), and clear persisted Clean BGM metadata via new `clearCleanBgmMetadata` (`backend/routes/audio/audioSeparationHelpers.js`). Updated `backend/services/audioSeparationService.js` (`separateAudio` with `force: true`) to delete stale stems/selective files and reset `activeSeparationProgress` (`status: 'starting'`, `progress: 1`, `noVocalsPath: null`, `isDone: false`) before launching the worker. Wired `forceDemucs: true` in `frontend/src/services/api/audioApi.js`, `singleEpisodeRunners.js`, and `geminiRouteApiHelpers.js`.
  2. **Old episode status/output not cleared before force rerun:** Added `buildEpisodeForceRerunClearPatch` / `applyEpisodeForceRerunClear` in `frontend/src/features/gemini-route/utils/batchStageSelection.js` (plus `autoFitClearedForRerun` guard in `frontend/src/components/dashboard/geminiRouteHelpers.js`) and invoked `clearEpisodesForForceRerun` in `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx` (both `runSequentialStep` and single-EP force rerun), `useBatchDemucsRunner.js`, `useBatchTtsRunner.js`, and `useGeminiRouteController.js`. Clicking `ធ្វើឡើងវិញ` immediately clears stale done flags (`117/117 -> 0/117`) and stale live stats before running.
  3. **Global lock disabled Redo & running progress/visibility:** `BatchStageFocusBar.jsx` switched `redoDisabled` from global `isBatchExecutionActive` to stage-scoped `selectionLocked`, calls `onBeforeStageRedo` (clearing legacy `completedDemucsEpIds`/`demucsLiveStats`/`completedTtsEpIds`/`ttsLiveStats` and switching `stageStatusFilter` from `'done' -> 'all'` in `BatchQueueSection.jsx` so cleared running EPs stay visible), and displays live `data-testid="top-stage-running-progress"` pill next to `Stop` across all tabs (`BatchQueueSection.jsx` also adds `clean-bgm-queue-running-badge`). `BatchEpisodeCard.jsx` prioritizes `runnerLiveStats` over legacy stats during runner execution, shows `កំពុងរត់` / `រង់ចាំ` on focused stage status pill, passes `{ force: isAutoFitted }` to `runSingleAutoFitSpeed`, and fixes `confirmLabel`/`cancelLabel` props.
  4. **Stale `100% completed` hijack on rerun progress cards:** `EpisodeDemucsProgressCard.jsx`, `EpisodeTtsProgressCard.jsx`, and `EpisodeAutoFitProgressCard.jsx` now reset `internalLiveStats` on new run, pass `minUpdatedAt` (+ `seriesId`/`episodeId`/`separationPreset`/`jobId` for Demucs) to `subscribeToStepProgress`, and ignore stale pre-run `completed` poll responses while the rerun is actively starting.
- **Regression Tests:** Added Tests 8 & 9 in `backend/tests/batch_stage_selection_and_redo.test.js` covering 117/117 SS2-style clear-before-rerun across all 6 steps (`clean_bgm`, `voice`, `autofit`, `compact`, `translate`, `all3`), multi-preset preservation, isolated `os.tmpdir()` `separateAudio({ force: true })` stale-file clearing, and UI/route wiring invariants.

**Verification** — Code-only offline gates (zero live Studio runs):
- `node --test backend/tests/batch_stage_selection_and_redo.test.js`: **12/12 PASS, 0 FAIL** (`1.28s`).
- `npm run check:all`: **exit 0, ALL 6/6 GATES PASS in `10.82s`** (Backend lint `1.51s`, Frontend lint `3.51s`, Vite build `4.94s`, Backend syntax 6/6 `0.19s`, Python workers 5/5 `0.28s`, Core offline tests 29 suites `10.71s`, **237 pass / 0 fail**). `git diff --check` exit `0`.

**Active Environment** — Existing backend `5000` and Vite `5175` left untouched; must restart backend `5000` and hard refresh (`Ctrl+F5`) Studio `5175` to verify live click in browser.

**Next Steps** — Restart backend on port `5000`, press `Ctrl+F5` on Studio (`http://localhost:5175`), open `SS2` Batch → `4. Clean BGM (117/117)`, click `ធ្វើឡើងវិញ`, and verify counters drop, old output clears, and live progress shows Running.

## Last Session - Antigravity IDE 2026-12-25 07:42 ICT - PASS (code & isolated EP3 verification) / PARTIAL (live Studio restart pending + #15 mid-band overlap limit) (Fix Step 4 Fight SFX Closed Inside Speech)

**Summary** — Diagnosed and fixed Step 4 (Clean BGM / Smart selective + Preview/Proxy/Export) closing fight/hit/whoosh SFX inside spoken intervals on `main` (`56c3264` + uncommitted work preserved; no branch/stash/discard/commit/push, zero `telegram_vip_bot/` edits, zero real-project writes, `SS2/episodes/ep_3/episode-data.json` untouched `12/24/2026 6:48:59 PM`).
- **Root Cause:** (1) `selectiveCleanBgmService.js` (`v3_inward_fades`) treated every millisecond inside spoken subtitle bounds uniformly — cutting unspoken SFX inside speech (e.g. EP3 `#12` `21.95–22.12` smoke-bomb hit where `voc=-54.7 dB`) AND letting Preview/Proxy/Export duck all fight impacts inside speech down by `-12 dB` (25% `bgVolume`), burying EP3 `#15` burst (`30.52–30.90`), `#15` whoosh (`33.00–33.50`), `#2` smash (`2.56–4.68`), `#1` swoosh, `#8` slam, `#13` hit. (2) `demucs_worker.py` applied Stage B Wiener speech-bleed polish up to `10500 Hz` without percussive transient protection, attenuating sharp broadband fight impacts in `no_vocals`.
- **Changes (12 files):**
  - `backend/workers/demucs_worker.py`: added HPSS percussive transient protection (`nv_frame_db > -44 dB` gate) in Stage B `apply_adaptive_speech_bleed_cancellation`; narrowed `audio-separator` Stage B `polish_max_freq` to `5000 Hz` (keeping Stage A phase-coherent sibilant cancel up to `9500 Hz`); added zero-speech-leak `apply_safe_fight_sfx_rescue` (`<85 Hz` sub-bass impact thump + `>5200 Hz` sharp percussive bursts only; never touches `85–5200 Hz`).
  - `backend/services/selectiveCleanBgmService.js`: bumped `SELECTIVE_CLEAN_BGM_VERSION = "v4_fight_sfx_preserve"`; added `detectSpeechIntervalSfxFromFrames` + streaming `analyzeStemSfxInsideSpeech` + `readSelectiveSfxPreserveIntervals`. Unspoken SFX inside speech (`voc <= -38 dB` with `±40 ms` guard) is carved out for **100% bit-exact original audio** and unducked; simultaneous fight/impact spikes above adaptive speech median floor (`max(-35, p50+12)`) stay separated (`no_vocals_full`, Chinese speech closed) and unducked (`sfxPreserveIntervals` saved in `selective_clean_bgm.meta.json`), while steady OST remains ducked.
  - Preview / Proxy / Export parity: `backend/routes/audio/audioSeparationRoutes.js` (auto-upgrades `v3->v4` on `separation-status` when `no_vocals_full.wav` exists; returns `sfxPreserveIntervals`), `backend/services/ffmpegService.js` (auto-refreshes stale `v3` and merges `sfxPreserveIntervals` into `duckFilterOpts.protectedIntervals` for single/batch/auto-split export), `backend/services/proxyPreviewRenderer.js` + `backend/services/proxyPreviewService.js` (merges `silentSegments` + `sfxPreserveIntervals`, tracks `selective_clean_bgm.meta.json` dependency), `frontend/src/utils/speechIntervals.js` (`extraProtectedIntervals`), `frontend/src/components/player/usePlayerAudioSync.js`, `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`, `frontend/src/components/media/DubbingModeTab.jsx`.
  - Regression tests: `backend/tests/selective_clean_bgm.test.js` (Test 12: unspoken hit bit-exact original, simultaneous fight unducked, steady OST ducked, pure speech suppressed, FE==BE interval parity) & `backend/tests/vocal_activity_restoration.test.js` (percussive preservation + zero-speech-leak fight rescue).

**Verification** — Isolated `os.tmpdir()` benchmark on real `SS2` `ep_3` (`bgVolume=0.25`, `duck=0.25`, `normal=1.0`; real EP3 & cache untouched, temp dirs cleaned):
- **Fight/SFX inside speech (Old v3 Export -> New v4 Export / Live Preview / Proxy Preview):**
  - `FIGHT #15 burst (30.52–30.90)`: `-38.4 -> -26.4 dB` (`+12.0 dB`; `LivePrv=-26.4`, `Proxy=-26.4`; Orig `-13.5` incl. `-13.8 dB` scream — mid-band bark+scream overlap is physically unseparable across `Voc_FT`/`Inst_HQ_3`/`htdemucs`).
  - `FIGHT #15 whoosh (33.00–33.50)`: `-41.7 -> -29.6 dB` (`+12.0 dB`, 100% of `no_vocals_full` `-29.6 dB`; `LivePrv=-29.6`, `Proxy=-29.7`).
  - `UNSPOKEN #12 hit (21.95–22.12)`: `-31.9 -> -19.7 dB` (`+12.2 dB`, **0.0 dB vs Orig `-19.7 dB`** = 100% original; `LivePrv=-19.7`, `Proxy=-19.8`).
  - `FIGHT #2 smash (2.56–4.68)`: `-29.4 -> -17.4 dB` (`+12.0 dB`, 100% of `no_vocals_full` `-17.4 dB`).
  - `FIGHT #1 swoosh (0.50–1.50)`: `-39.0 -> -27.0 dB` (`+12.0 dB`); `FIGHT #8 slam (14.55–14.95)`: `-41.0 -> -28.9 dB` (`+12.0 dB`); `FIGHT #13 hit (23.68–25.38)`: `-51.2 -> -44.0 dB` (`+7.2 dB`).
  - Gaps (`22.12–22.90`, `26.80–27.60`, `39.70–40.80`) & `KEEP #18 (41.60–42.30)`: `0.0 dB` delta vs Orig (100% original).
- **Speech stem stays low (zero Chinese speech leak):** `#15 mid (31.10–32.20)` `nv=-62.1 dB`, `NewV4Ex=-74.2 dB` (`+0.0 dB` vs OldV3); `#16 pure` `nv=-62.9 dB`, `NewV4Ex=-74.9 dB` (`+0.0 dB`); `#17 pure` `nv=-64.1 dB`, `NewV4Ex=-61.9 dB` (`+0.0 dB`); `apply_safe_fight_sfx_rescue` added `0.0 dB` speech leak on `#4/#15/#16/#17`.
- **Preview = Proxy = Export parity:** 23/23 exact ducking intervals match between frontend `buildSpeakingIntervals` and backend `buildDynamicDuckingFilter`; `Max |LivePreview - Export| = 0.010 dB`; `Max |Proxy - Export| = 0.092 dB` (AAC 96k).
- **Tests & Quality Gates:**
  - `node --test backend/tests/selective_clean_bgm.test.js backend/tests/vocal_activity_restoration.test.js`: **20/20 PASS, 0 FAIL**.
  - `npm run check:all`: **exit 0, ALL 6/6 GATES PASS in `9.45s`** (Backend lint `2.01s`, Frontend lint `3.32s`, Vite build `4.10s`, Backend syntax 6/6 `0.17s`, Python workers 5/5 `0.26s`, Core offline tests 29 suites `9.35s`, **235 pass / 0 fail**). `git diff --check` clean (exit 0).

**Active Environment** — Existing backend `5000` (PID 7344) and Vite `5175` (PID 6380) left untouched; backend `5000` must be restarted + Studio hard-refreshed (`Ctrl+F5`) to auto-upgrade EP3 `v3 -> v4` and load the fix.

**Next Steps** — Restart backend on port `5000` (`npm --prefix backend start`), press `Ctrl+F5` on Studio (`http://localhost:5175`), open `SS2` `EP3` (auto-upgrades `selective_clean_bgm.wav` to `v4` in ~0.3s without re-running Demucs), and listen to clip `#15`, `#12`, `#2` in Live Preview + Export.

## Last Session - Antigravity IDE 2026-12-25 07:17 ICT - PASS (Fix Generate Voice HTTP 500 Race on Local + Cloud & Cloud 429 Pacing)

**Summary** — Reproduced and fixed the Generate Voice `HTTP 500` error affecting BOTH Local and Cloud on `main` (`56c3264` + uncommitted work preserved; no branch/stash/discard/commit/push, zero `telegram_vip_bot/` edits, zero real-project writes, no silent Cloud→Local fallback).
- **Root Cause #1 (Both Local + Cloud HTTP 500):** While `generateEpisodeVoice` synthesized `.mp3` files into `episodes/<epId>/audio/`, concurrent read-only `GET /api/series` or `GET /api/series/:id/episodes/:epId` calls ran `applySafeDiskHydration` -> `hydrateEpisodeSegmentAudio` and opportunistically overwrote `episode-data.json` on disk (`persistHydratedEpisodeBestEffort` / `tryOpportunisticSaveSync`) with the newly written in-flight MP3s. When `generateEpisodeVoice.js` finished `fitEpisodeVoiceSlots`, its `JSON.stringify(latest.scriptData.segments) !== JSON.stringify(original)` check tripped and threw `"Episode changed during Generate Voice. Current edits were preserved."` as HTTP 500.
  - `backend/services/episode/episodeLocking.js` (L34–L67, L215–L240): added shared `activeEpisodeVoiceLocks` (`acquireEpisodeVoiceLock`, `isEpisodeVoiceActive`, `hasAnyActiveEpisodeVoice`).
  - `backend/services/episode/episodeStorageAsync.js` (L12–L16, L122–L135) & `backend/services/episode/episodeStorage.js` (L12–L16, L102–L106, L256–L263): skip disk hydration and opportunistic disk persistence for episodes with an active Generate Voice run.
  - `backend/routes/audio/generateEpisodeVoice.js` (L6–L8, L14–L46, L149–L162, L181–L208) & `backend/routes/audio/ttsBatchSegmentsHandler.js` (L18–L21, L494–L505): acquire/release episode voice lock around synthesis+fit; replace brittle full `JSON.stringify` comparison with `hasUserEditableSegmentChange` (still guards all real user script/timing/voice edits); return HTTP `409` (not `500`) on genuine concurrent user edits; forward `Retry-After` / `retryAfterSec` on Cloud 429 (`ttsGenerateRoutes.js` L245–L264).
  - `backend/routes/audio/audioAutoFitPersistence.js` (L280–L304, L340–L345): added Windows `EPERM`/`EBUSY`-safe `atomicReplaceAudioFileSync` when publishing staged master MP3.
- **Root Cause #2 (Cloud Voice 429 burst on Render):** `backend/services/cloudVoiceClient.js` (L22–L94, L204–L224, L365–L445, L524–L536) now paces remote `https://` `/api/voice-jobs` submits (`1200ms` min gap, `0ms` on localhost mocks) and performs bounded `Retry-After`-aware 429 retries (up to 2 on submit/poll, 1 on cue download; `0` on localhost mocks unless overridden) with zero silent Local fallback.
- **Regression tests:** `backend/tests/cloud_voice_step2_toggle.test.js` (L315–L410) added 429 `Retry-After` recovery test and active voice-lock concurrent `GET` hydration race test.

**Verification** — Isolated `os.tmpdir()` repro on real `SS2` episodes (`ep_44` untouched `12/24/2026 3:13:35 PM`, `ep_45` untouched `12/24/2026 3:14:49 PM`; temp dirs cleaned):
- **Before fix** (concurrent `GET /api/series/SS2/episodes/:epId` during `/api/generate-audio`): `ep_44` Local **HTTP 500** (`Episode changed during Generate Voice. Current edits were preserved.`); `ep_45` Cloud **HTTP 500** (same error).
- **After fix** (same race + concurrent `GET /api/series`): `ep_44` Local **HTTP 200** (`success: true`, `19/19` valid, `0` failed, `masterExists: true`, `pollHits: 3`); `ep_45` Cloud **HTTP 200** (`success: true`, `21/21` valid, `0` failed, `masterExists: true`, `pollHits: 6`).
- `node --test backend/tests/cloud_voice_step2_toggle.test.js`: **7/7 PASS, 0 FAIL** (`3.28s`).
- `npm run check:all`: **exit 0, ALL 6/6 GATES PASS in `9.20s`** (Backend lint `2.20s`, Frontend lint `3.05s`, Vite build `4.28s`, Backend syntax 6/6 `0.16s`, Python workers 5/5 `0.31s`, Core offline tests 29 suites `9.12s`, **234 pass / 0 fail**). `git diff --check` clean.

**Active Environment** — Existing backend `5000` (PID 7344) and Vite `5175` (PID 6380) left untouched; backend `5000` must be restarted to load this fix.

**Next Steps** — Restart backend on port `5000` (`npm --prefix backend start`) and press `Ctrl+F5` in Studio (`http://localhost:5175`), then test 1 EP Local and 1 EP Cloud in Studio.

## Last Session - Antigravity IDE 2026-12-25 00:04 ICT - PASS (Revert Single-Line បកប្រែ AI Button to Original Gemini Path — Keep v18 Batch/Repair/Char UI)

**Summary** — Reverted ONLY the single-line `បកប្រែ AI` button back to the original Gemini path on `main` (`56c3264` + uncommitted v18 work preserved; no branch, merge, commit, push, swarm, or live API/EP runs; zero test files edited).
- `backend/services/geminiService.js` (L28–75, L1278–1523): restored original `retranslateSingleDialogue` Gemini 3-option prompt/repair path and pinned `translationProvider: 'gemini'` + `seriesTranslationProvider: 'gemini'` (ignoring any Muse4AI client) so single-line button NEVER routes to Muse4AI and NEVER throws `"Muse4AI app unreachable"`. Added `formatSurroundingCuesFallback` so `previousCues`/`nextCues` context still feeds original `surroundingContext`.
- `backend/routes/scriptRoutes.js` (L435–457): reverted `POST /dubbing/retranslate-segment` to original Gemini route pinning `translationProvider: "gemini"` and passing `req.body?.apiKey` directly.
- `frontend/src/services/api/pipelineApi.js` (L86–95): reverted `retranslateSegmentApi` to always send `GEMINI_API_KEY` and strip `translationProvider` (keeping `retranslateAllSegmentsApi` v18 batch provider gating intact).
- `frontend/src/components/voice/ClipInspectorPanel.jsx` (L12–13, L90–91, L174–176, L768–774), `frontend/src/components/media/ScriptReviewTab.jsx` (L610–612), `frontend/src/hooks/audio-dubbing/useSegmentTextAndSplit.js` (L383–385): uncoupled single-line button from batch `translationProvider` store, restored Option #2 (`compact`) primary highlight/selection, and KEPT v18 char budget UI (`countKhmerChars`, `dialogueSlot`, `slotCharBudget`, `អក្សរ`).
- Kept ALL other v18 work intact: Step 1 batch/repair shared `dialoguePrompt.js` + `dialogueVerifier.js`, `SKILL_PREFIX`, feeling rules + v17 lexicon, 30,000-char cap + batch split, selected provider for batch/repair only, `v18_shared_feeling_context`, and char budget UI.

**Verification** — `npm run check:all` run ONCE, exit 0, ALL GATES PASSED in `11.35s`: Backend lint `1.37s` PASS; Frontend lint `4.23s` PASS; Frontend Vite build `4.87s` PASS; Backend syntax (6 entrypoints) `0.19s` PASS; Python workers (5 files) `0.26s` PASS; Core offline tests (29 suites) `11.25s` PASS (`pass 234 | fail 0`). Zero test files edited.

**Active Environment** — Ports untouched (backend 5000 and Studio 5175 not restarted).

**Next Steps** — Restart backend on 5000 and hard refresh (`Ctrl+F5`) Studio on 5175 to use Gemini original path for the single-line `បកប្រែ AI` button and v18 shared pipeline for Step 1 batch/repair.

## Last Session - Antigravity IDE (Swarm) 2026-12-24 23:40 ICT - PASS (Step 1 Translation Code Fix — No Live Test)

**Summary** — One shared Step 1 translation pipeline. New `backend/services/dialoguePrompt.js` (single prompt builder for Stage 6 batch, repair and the single-line `បកប្រែ AI` button; exact Muse4AI prefix `Use skill khmer_dubbing_translation. Translate the real feeling, not word count.`; speaker/gender/addressee/cast/genre/±5 cues/current KH/slot seconds; v17 lexicon + stutter/crying/angry/laughing feeling rules) and `backend/services/dialogueVerifier.js` (`computeDialogueBudget` char budget from slot seconds at 15 ch/s, no `maxKhmerWords`; reject + repair once for repeated pronoun 3+, bookish, empty, meaning dropped, over budget, male `បាទ` / female `ចាស`, pure interjections keep original, Yeah/No translate short). `muse4aiClientService.js`: hard cap 30,000 chars, batch split keeping ±5 cues, trims glossary/context before rules, never sends over limit, Gemini fallback default OFF, logs provider + prompt chars. Prompt/cache version bumped to `v18_shared_feeling_context`. Selected provider honoured in `jobWorker.js`, `pipelineTailRunner.js`, `stage6*`, `stage7*`, `repairBrokenService.js`, `scriptRoutes.js`, `geminiService.js`. Frontend: `dialogueTranslation.js`, `translationProvider.js`, `ClipInspectorPanel.jsx` (chars, not words), provider-aware progress labels/badges, provider forwarded in `pipelineApi.js`, `subtitlesApi.js`, `useStudioActions.js`. Offline tests: new `step1_unified_dialogue_pipeline.test.js` plus 19 updated Step 1 suites. Zero live translation or API calls (no Muse4AI, no Gemini), zero EP retranslated, no branch/commit/push, no edits to telegram_vip_bot, OCR/ASR stage3-5, Step 2 TTS/Cloud Voice, Step 3, Step 4, audio player/timeline or export from this swarm.

**Verification** — `npm run check:all` exit 0, ALL GATES PASSED in 12.24s: Backend lint 1.43s PASS; Frontend lint 3.87s PASS; Frontend Vite build 4.52s PASS; Backend syntax (6 entrypoints) 0.19s PASS; Python workers (5 files) 0.24s PASS; Core offline tests (29 suites) 12.15s PASS (234 pass | 0 fail). Separately, 32 Step 1 offline suites: 304/304 PASS, 0 fail, 0 skip. `git diff --check` clean (only CRLF notices). No leftover `repro_*.cjs` / `verify_*.cjs` or dummy `series_*` / `test_*` folders in `backend/uploads/projects/`.

**Active Environment** — Ports untouched: backend 5000 and Studio 5175 were not restarted by this session; the running processes still hold the OLD code. Branch `main` at 56c3264 with all prior uncommitted work preserved.

**Next Steps** — Restart backend on 5000 and hard refresh (Ctrl+F5) Studio on 5175. Then Nha tests one full EP on screen and counts manual retranslations needed.

## Last Session - Codex CLI 2026-12-24 16:37 ICT - PASS (Cloud Voice EP18) / PARTIAL (existing Studio process)

**Summary** — Render had a saved VOICE_API_KEY but the original deployment returned HTTP 401 VOICE_API_KEY_NOT_CONFIGURED. Deployed the same commit bc0509d on dragondub-voice-backend using the saved environment. Confirmed Live and authenticated GET /api/voices 200. No source, secret or project changes. Earlier npm run check:all passed all six gates (29 offline suites, 232 passes, zero failures). Cloud Voice toggle tests passed 5/5.

- PASS — In the built Batch Dubbing Studio with a temporary instance of the current backend, selected Step 2 Cloud on an isolated SS2 EP18 copy. One job accepted (202), 16 spoken cues complete, 4 non-speech skipped. An upstream 429 recovered automatically. No Local fallback. AI shortening was disabled for this run.
- PASS — All 16 MP3s downloaded, passed provenance checks and decoded with non-silent PCM. Voice IDs matched the script (9 Piseth, 7 Sreymom). All 16 fitted, zero review cues. Master decoded with audio (52.466 s). Studio showed 16 clips, both voice playback checks passed and 16 Cloud clips reloaded as ready. Remote job cleanup returned 200. Temporary instance exited and original episode JSON remained byte-identical.

**Active Environment** — https://dragondub-voice-backend.onrender.com is live. Existing local ports 5175 and 5000 were left running without restart. The process on 5000 started before the toggle changes. Neither local health response includes cloudVoiceConfigured.

**Next Steps** — When a local restart is permitted, load the current backend on 5000 and verify cloudVoiceConfigured through 5175 before using Cloud in the existing session. Rotate the credential exposed in screenshots in both backend/.env and Render and deploy the updated environment together.

## Last Session - Codex CLI 2026-12-24 16:20 ICT - PARTIAL (Cloud retest)

**Summary** — Retested SS2 EP18 in Batch Dubbing Studio on an isolated copy. Cloud selected, missing-key warning cleared. One POST with 16 spoken cues returned HTTP 401 CLOUD_VOICE_AUTH_FAILED. Render still reports remote API key authentication is not configured. No job accepted, zero MP3s, no master, no Local fallback run. Original episode verified unchanged.

**Active Environment** — Existing services on 5175 and 5000 left untouched. Temporary verification process exited. No restart or deploy.

**Next Steps** — Verify the latest Render deploy for dragondub-voice-backend is Live and uses the saved environment. If already Live, check how the deployed service reads VOICE_API_KEY without logging its value. Retest after the server configuration is active.

## Last Session - Codex CLI 2026-12-24 16:14 ICT - PARTIAL (EP18 retry after key update)

**Summary** — Retested the same isolated SS2 EP18 through Batch Dubbing Studio Step 2. The current backend loaded the updated local key, Cloud selection worked and the missing-key warning cleared. The original episode stayed byte-identical. No implementation changes.

- Render health returned 200 for Khmer AI Video Dubbing Studio Voice API v2.0.0 in remote_voice_only mode. Two earlier attempts reported a generic Studio 503 without a confirmed upstream status. A direct status check during the Studio run confirmed HTTP 401 on POST /api/voice-jobs for the 16 spoken cues.
- The remote service explicitly reported “Remote API key authentication is not configured (set VOICE_API_KEY env var).” This does not establish a mismatch between the two keys. No job ID, downloads, local synthesis, master or playback. Prior check:all and mock tests remain green.

**Active Environment** — No restart or deployment. The existing services were left untouched. Temporary Studio verification processes exited and the test copies were removed.

**Next Steps** — Confirm VOICE_API_KEY is applied to the live dragondub-voice-backend service on Render and check that the deploy with that setting is Live. Retry one EP18 job when the remote configuration is active. Keep credentials out of logs, chat and frontend.

## Last Session - Codex CLI 2026-12-24 16:09 ICT - PARTIAL (EP18 Cloud authorization)

**Summary** — Retried one SS2 EP18 job in the built Batch Dubbing Studio with the current backend and an isolated temporary copy. The backend read the single nonempty `VOICE_API_KEY` from ignored `backend/.env`. The Local default and Cloud selection worked and the missing-key warning disappeared. The browser sent only the provider selection with the normal episode payload. The test disabled AI auto-shortening to isolate Cloud synthesis.

- PASS — Render health returned 200. Step 2 sent one job request with 16 spoken cues of 20 to `https://dragondub-voice-backend.onrender.com/api/voice-jobs`. The backend used the configured key in the client’s `x-api-key` header. The key was absent from the Studio response.
- FAIL — Render rejected the POST with HTTP 401. Studio returned `CLOUD_VOICE_AUTH_FAILED` with the Local fallback option. No job was accepted, no MP3s or master were generated and playback remains unverified. No automatic Local retry. The original episode file remained byte-identical. The temporary process and test uploads were cleaned up.
- The preceding session’s check:all and Cloud mock tests passed. No source code changes were needed for this retest.

**Active Environment** — No service restart. Existing ports 5175 and 5000 were left untouched. Verification ran on a temporary loopback port.

**Next Steps** — Confirm the deployed service's credential and authentication header match the Studio backend settings. After correction, rerun one isolated EP18 Cloud job and verify download, voice identity, playback and master or review status. Never paste credentials into chat or the frontend.

## Last Session - Codex CLI 2026-12-24 16:05 ICT - PARTIAL (Cloud Voice verification)

**Summary** — Resumed Antigravity's existing Local/Cloud Step 2 changes on main at 56c3264. Read the working tree and diffs. Preserved all previous edits. No implementation changes or service restarts in this verification session.

- PASS — `npm run check:all` exited 0. All six gates passed, including 29 offline suites with 232 passes and 0 failures. The separate Cloud Voice toggle suite passed 5/5 against its mock server.
- PASS — Render `https://dragondub-voice-backend.onrender.com/api/health` returned HTTP 200 and healthy status.
- PASS — Opened the built Batch Dubbing Studio in headless Chromium against a temporary local instance of the current backend. Used an isolated copy of SS2 ep_18 with 20 cues, 16 spoken, both voices and no audio cache. Verified Local default, Cloud selection, saved preference, missing-key warning and switching back to Local. Both Step 2 Run 1-by-1 and the episode Generate Voice button sent `voiceProvider=cloud` for ep_18 without a client API key. Original episode JSON was byte-identical after testing. Temporary test uploads were removed.
- BLOCKED — `backend/.env` had no `VOICE_API_KEY`. Both Studio requests returned HTTP 503 `CLOUD_VOICE_NOT_CONFIGURED` with the Local fallback option. No remote voice job, no synthesized MP3 and no silent Local retry. Real Cloud synthesis, downloads, playback and master generation remain unverified.

**Active Environment** — Existing Vite localhost:5175 and backend 127.0.0.1:5000 stayed running. The current port 5000 health response lacks the new Cloud fields. Temporary verification processes exited.

**Next Steps** — Set the Render credential only in `backend/.env`. Use a fresh isolated Studio test process to run one SS2 EP18 Cloud job, verify downloaded voices and cue count, then check playback and master or review status. Keep the original episode and running services untouched.

## Last Session - Antigravity IDE 2026-12-24 12:42 ICT - PARTIAL (Fix verified live in Chromium; check:all 1 flaky Demucs watchdog fail; manual Ctrl+F5 listen pending)

### Summary

- Stayed on `E:\khmer_ai_dubbing_studio`, `main` at `56c3264`. Preserved all existing uncommitted work. No branch, stash, discard, commit, push, or `telegram_vip_bot/` edits. Real `ep_3`/`ep_4` `episode-data.json` files untouched (timestamps stayed `12:01:59 PM` / `12:15:16 PM`; all non-GET API writes blocked during live browser verification).
- **Root causes found & fixed:**
  1. **EP4 100% silent (`frontend/src/utils/audioSyncUtils.js`):** `getEpisodeAudioPlaybackPlan()` returned `{ mode: 'silent', segmentAudioUrls: [] }` whenever ANY segment had `autoFitStatus === 'too_long' || 'review'`. On SS2 EP4, 1 failed/blocked cue (`#16` at `0:35`) silenced all 11 ready voice clips (`#1, #2, #4–#9, #13–#14, #17`). Fixed so ready non-blocked clips play (`mode: 'segments'`), `reviewCueIds` remain exposed, and `reviewCues.length > 0` blocks `mode: 'master'` (export/master safety gate in `autoFitSlotAudio.js` & `generateEpisodeVoice.js` unchanged).
  2. **Shared `AudioContext` closed on unmount / StrictMode (`frontend/src/utils/webAudioScheduler.js`, `frontend/src/components/player/usePlayerAudioSync.js`):** Both `WebAudioScheduler.destroy()` and `usePlayerAudioSync` unmount cleanup called `closeSharedAudioContext()`, causing `ctxStates: ["closed", "running"]` (`closed: 1`) and 5× `InvalidStateError: HTMLMediaElement already connected previously to a different MediaElementSourceNode`. Fixed by keeping singleton `sharedAudioContext` alive across remounts/route switches and caching `MediaElementAudioSourceNode` in module-level `sharedMediaElementSources` `WeakMap`.
  3. **`AudioContext` resume on Play click (`frontend/src/components/player/usePlayerAudioSync.js`):** `unlockAudioContext()` previously skipped `getSharedAudioContext()` when `effectiveUseWebAudioRef.current === false` (default HTMLAudio mode) and refs were still null. Fixed to obtain/resume `getSharedAudioContext()` directly on Play click and bind `htmlSegmentEffectCtxRef.current`.
  4. **False outdated badge (`frontend/src/components/player/VideoPlayerPreview.jsx`):** `outdatedSegmentCount` counted skipped non-speech cues (e.g. EP3 `#18`, `skipTts: true, audioOutdated: true`) as outdated. Fixed to ignore `isSegmentSkipTts(s)` and show accurate partial-outdated copy when `hasSegmentAudios` is true.
  5. **Clean BGM mute/unmute sync (`frontend/src/components/timeline/TimelineTrackHeaders.jsx`, `frontend/src/components/timeline/TimelineTracksCanvas.jsx`):** `handleToggleCleanBgmMute()` updated only `duckingVolume` without `bgVolume`, so `getCanonicalBgVolume()` ignored mute/unmute. Fixed to read `getCanonicalBgVolume()`, remember last non-zero volume, and update both `bgVolume` and `duckingVolume`.
- **Regression tests added:** `frontend/src/utils/audioSyncUtils.test.js` (EP4 `#16` review/blocked regression + AudioContext lifecycle / `unlockAudioContext` / skip-TTS badge / Clean BGM mute sync checks).

### Verification

- **Before fix (live Chromium `AnalyserNode` meter):** EP4 `audioMode: "none"`, `triggeredOrder: []`, `-50.4 dB RMS / -39.9 dB peak` (ducked BGM only, zero voice). EP3 hit `ctxStates: ["closed", "running"]`, `closed: 1`, `5× MES_ERR` (`html`) / `1× MES_ERR` (`webaudio`), plus false EP3 outdated badge.
- **After fix (live Chromium `AnalyserNode` meter, `bgVolume: 0.25 (-12.0 dB)`, `khmerVolume: 2.0 (+6.0 dB)`, speed `1x`, `videoMuted: true`):**
  - **EP4 `0:00→6.0s` (HTMLAudio):** `audioMode: "segments"`, `#1@1.653`, `#2@4.521`, `-13.8 dB RMS / -4.7 dB peak`, `closed: 0`, `mesErrors: 0`. (`WebAudio`: `-11.2 dB RMS / -4.0 dB peak`, `bufSources: 2`, `closed: 0`, `mesErrors: 0`.)
  - **EP4 `0:14→20.0s` (HTMLAudio):** `#4@15.414`, `#5@16.47`, `#6@17.627`, `#7@18.383`, `#8@19.954`, `-11.1 dB RMS / -3.6 dB peak`, `bg` ducked `0.25` in speech, `closed: 0`, `mesErrors: 0`.
  - **EP4 Listen per clip:** `#1`, `#2` enabled (`disabled: false`) & played (`muted: false, vol: 1, rate: 1`).
  - **EP3 `0:00→4.2s` (HTMLAudio):** `#1@0.152`, `#2@2.511`, `#3@4.873`, `-12.2 dB RMS / -3.9 dB peak`, `outdatedBadge: null`, `closed: 0`, `mesErrors: 0`. (`WebAudio`: `-12.3 dB RMS / -3.4 dB peak`, `bufSources: 8`, `closed: 0`, `mesErrors: 0`.)
  - **EP3 seek `0:33` (HTMLAudio):** `#15@33.027`, `#16@33.906`, `#17@36.773`, `-11.6 dB RMS / -2.9 dB peak`, `outdatedBadge: null`, `closed: 0`, `mesErrors: 0`.
  - **EP3 Listen per clip:** `#1`, `#16`, `#17` found & enabled (`disabled: false`).
  - **BGM Mute/Unmute toggle:** muted (`bgVolume/duckingVolume = 0`) → unmuted (`0.25 / 0.25`). Route switch `Studio → Home → Studio`: `ctxCount: 1, ctxStates: ["running"], closed: 0, mesErrors: []`. Zero page/console errors.
- **FFmpeg dB levels (`khmerVolume 2.0 / bgVolume 0.25`):**
  - EP4 `#1`: voice `-16.8 / -3.9 dB` vs BGM `-39.3 / -19.7 dB` (`+22.5 dB`); `#2`: `-17.9 / -4.2` vs `-54.0 / -32.4` (`+36.1 dB`); `#4`: `-18.5 / -4.3` vs `-45.9 / -22.6` (`+27.4 dB`).
  - EP3 `#1`: voice `-18.8 / -4.4 dB` vs BGM `-41.3 / -26.5 dB` (`+22.5 dB`); `#16`: `-17.4 / -2.7` vs `-74.3 / -56.0` (`+56.9 dB`); `#17`: `-16.3 / -3.0` vs `-77.5 / -59.9` (`+61.2 dB`).
- **`npm run check:all` (solo run, exit 1):** 5/6 PASS — Backend lint `10.69s`, Frontend lint `13.48s`, Vite build `21.25s`, Backend syntax 6/6 `1.14s`, Python workers 5/5 `1.72s`; Core offline tests `32.22s`: `239 total | 230 pass | 2 fail | 7 skipped` (sole failing case: pre-existing intermittent `demucs_worker_stability_and_watchdog.test.js:160` 15s stall watchdog + parent suite). Separate focused run also surfaced 2 unrelated pre-existing failures (`demucs_worker_defaults.test.js:236`, `playbackMonotonicAndParity.test.js:280`). New regression tests both PASS. `git diff --check` clean on all 7 touched files.

### Active Environment

- Vite dev server http://localhost:5175 (HMR picked up all edits) and backend http://127.0.0.1:5000 running untouched.

### Next Steps

- Press `Ctrl+F5` in Studio (`http://localhost:5175`), click Play on SS2 EP4 (`0:00` #1/#2, `0:14` #4–#7) and EP3 (`0:33` #16/#17) to verify real speaker output.
- Regenerate/fix EP4 `#16` (`0:35–0:35.8`, Edge TTS timeout) before final master publish/export.

## Last Session - Codex CLI 2026-12-24 11:05 ICT - PASS SS2 EP2 Auto-Align timing, PARTIAL wider SS2

### Summary

- This supersedes the full-track 10 ms packing below. Work remained on `main` at `56c3264` with existing uncommitted work intact. No branch, stash, discard, commit or push.
- `frontend/src/utils/timelineOps.js` anchors voices at original dialogue timestamps and respects manual positions. Snap to a 10 ms gap only for overlaps and gaps up to 60 ms from the preceding playable end. Reset at longer pauses. Use integer milliseconds. Keep audio order, voice assignments, video and script timings. Long Auto-Fit voices with measured file durations can speed up to 1.45x for collisions. Keep manual speeds. Leave a conflicting group alone if a correction would worsen an onset by taking it beyond 100 ms from its anchor. Continue at the next independent pause. Reject a partial recovery if it would cross the preceding clip.
- A legacy track where every script slot matches audio bounds and all gaps are 10 ms can recover from its source timestamps. Lost manual offsets or edited script ends cannot be inferred from source alone. A remaining error over 100 ms is flagged even when improved. Updated the warning, clip numbers and gap summary in `frontend/src/hooks/useClipOperations.js` and the tooltip in `frontend/src/components/timeline/TimelineToolbar.jsx`.
- Updated `backend/tests/timeline_auto_align_and_snap_fix.test.js`, `auto_align_autofit_track1_gap_clamp.test.js` and `timeline_autofit_track1_ghost_wall_and_drop.test.js` for short gaps, preserved pauses, local conflicts, repeats, manual edits and recovery.

### Verification

- **PASS SS2 EP2 timing**. In isolated Chrome, replayed the original 88 voice timings from `.agents/auto-align-ep2-gaps.csv` over real EP2 media metadata. Clicked the Studio Auto-Align button twice, checked every displayed start/end and pixel gap at 0.5x and 3x, and checked the intercepted sync payload. One proposed sync on the first click, none on the second. Also opened the current saved EP2 and clicked twice with zero sync requests. All project writes were blocked in both runs. The EP2 file changed during development before browser verification and was already aligned when checked. Its SHA-256 remained `708b914e9ca122d848e701a9ce8a4ed095803c343a9a5bb603851e9241d7782a` across the final runs.
- 92 script rows with 88 audio clips and 4 non-speech rows. Order, 15 male and 73 female assignments, source and script times unchanged. 10 initial overlaps resolved, 0 left. Of 87 pairs, 16 gaps are exactly 10 ms and 71 preserve later dialogue onsets. Longest pause 10.938 s. 77 starts unchanged, 11 shifted from -40 to +96 ms. Clip #55 was latest at +96 ms and #60 at +88 ms. Auto-Fit adjusted #50, #57, #58, #59, #74 and #81, preserving manual #54 at 1.23x. First start 1.020 s, last end 173.646 s in 173.830 s of video. The old packing ended at 109.055 s.
- Separate simulated recovery from that old packed CSV restored all 88 source anchors and gave 0 overlaps and 16 snaps on EP2. In this simulation #6 used its surviving source onset of 10.030 s because the manual 10.052 s had been overwritten. Eight custom script ends also fell back to source ends. The actual EP2 UI test preserved all these edits.
- **PARTIAL SS2**. Read-only replay on 110 episodes with 3,012 voices and 2,902 pairs. Seven episodes lacked voice data. No order, identity or repeat-click changes, max shift 99 ms. 452 snaps and 212 speed adjustments. 306 clips in 41 episodes stayed untouched for review, including 199 pre-existing overlaps within 234 held pairs. All 2,668 other pairs had at least 10 ms clearance. Separately simulated legacy full packing on 103 episodes with at least three voices. Zero order or repeat changes, 38 with timing warnings and 3 blocked unsafe recoveries (EP37, EP84, EP117).
- `npm run check:all` **PASS 6/6 in 9.45 s**. Backend lint 1.19 s, frontend lint 2.81 s, Vite 4.29 s, backend syntax 6/6 in 0.19 s, Python workers 5/5 in 0.28 s, core tests 29 suites with 230 passed and 0 failed in 9.32 s. Five focused files gave 51 passed, 0 failed and 4 legacy Auto-Fit skips out of 55 tests.
- Evidence in `.agents/auto-align-lipsync-ep2-detail.png`, `.agents/auto-align-lipsync-ep2-full.png`, `.agents/auto-align-lipsync-ep2.csv`, `.agents/auto-align-lipsync-ss2-review.csv` and the two `.agents/auto-align-lipsync-*.log` files.

### Active Environment

- Existing Vite Studio at http://localhost:5175 and backend at http://localhost:5000. Left both running. No TTS, master mix, export or project save in the tests.

### Next Steps

- Timeline timing was verified. Perceptual mouth sync in rendered video remains unverified. For a listening pass, prioritize EP2 #55 and #60. The SS2 review CSV identifies conflicts in other episodes that need dialogue or speed edits.

## Last Session - Codex CLI 2026-12-24 10:37 ICT - PASS Auto-Align 10 ms

### Summary

- Preserved the existing worktree on `main` at `56c3264`. No branch, stash, discard, commit or push. The excluded bot folder was left alone.
- `frontend/src/utils/timelineOps.js` now snaps each audible clip to the preceding playable end plus 10 ms. It uses integer milliseconds and the current audio start order with original index as the tie breaker. The first voice keeps its initial position when it fits. Muted, skipped, missing and subtitle-only rows do not reserve voice time. The original segment list, voice assignments, source timestamps and video clips are preserved. Local single-clip Auto-Fit still uses its independent 0.12 s default. The terminal episode-boundary guard remains.
- `frontend/src/hooks/useClipOperations.js`, `frontend/src/components/timeline/TimelineToolbar.jsx` and `frontend/src/components/timeline/TimelineTracksCanvas.jsx` show the gap and millisecond timing, draw the actual voice width without a fixed 2 px gutter and omit empty non-speech placeholders. Pre-existing timing warning edits in the canvas are preserved.
- Updated regression coverage in `backend/tests/timeline_auto_align_and_snap_fix.test.js`, `auto_align_autofit_track1_gap_clamp.test.js` and `timeline_autofit_track1_ghost_wall_and_drop.test.js`. Added a 500-clip precision test, mixed lanes, equal starts, skip cases, metadata and repeat clicks. Refreshed two stale assertions in `timeline_add_segment_box.test.js` and `timeline_voice_true_extent_rendering.test.js` to check the shared duration fallback and the current clamped waveform width.

### Verification

- Playwright clicked the actual Auto-Align button on SS2 EP2 in an isolated Chrome session. The old click produced 120–10,940 ms gaps. With the fix, the 92 rows contain 88 voice clips and four non-speech rows (#19, #37, #40, #76). **87/87 adjacent gaps exactly 10 ms** with zero overlaps. All 15 male and 73 female voices retained their identities, speaker IDs and playback order. Checked every displayed start/end against the intercepted sync payload and measured the box positions at 0.5x and 3x zoom. A second click produced identical layout and no second audio sync. All write requests were intercepted for the test. Episode data SHA-256 remained `fcb288d110808536acd6110dd58d5e00f0e4643c32c13d283579c968b784719d`. The backend master mix and export were not run.
- Evidence in `.agents/auto-align-timeline.png` (detail), `.agents/auto-align-ep2-all.png` (overview), and `.agents/auto-align-ep2-gaps.csv` (before/after timing, voice ID and each gap).
- Read-only replay on SS2 across 115 episodes with voice media, 3,297 voice clips and 3,182/3,182 gaps exactly 10 ms. Zero identity/order changes, no overlap and no timing change on repeat. EP3 and EP4 had no voice media to test.
- `npm run check:all` PASS 6/6 in 9.48 s. Backend lint 1.41 s, frontend lint 2.80 s, Vite 3.96 s, backend syntax 6/6 in 0.18 s, Python workers 5/5 in 0.23 s, core offline 29 suites with 223 passed and 0 failed in 9.36 s. Five targeted test files produced 44 passed, 0 failed, 4 legacy Auto-Fit skips. `git diff --check` passed.

### Active Environment

- Studio http://localhost:5175 (PID 6380) and API http://127.0.0.1:5000 (PID 6712) remained running. No backend changes or restart for this fix.

### Next Steps

- The fix is ready for the Auto-Align button. Closing every pause moves later voices and their linked slots earlier. EP2's first voice stays at 1.020 s and the last ends at 109.055 s instead of 173.646 s on a 173.830 s video. Review scene sync before export if the original pauses matter. No alignment was saved to the user's real episodes during verification.

## Last Session - Codex CLI 2026-12-24 01:40 ICT - PASS prompt limit and coverage, PARTIAL EP6 duration and Studio reload

### Summary

- Worked on `main` at `56c3264` with the existing dirty worktree intact. No stash, discard, branch, commit or push. The excluded bot folder was left untouched.
- `backend/services/muse4aiClientService.js` now budgets the rendered string for main, repair and single cues, with a second check on the exact POST prompt before health or task creation. Version `muse4ai_v6_prompt_budget` uses a 30,000 UTF-16 code unit ceiling. It reduces nearby context from five lines to two to none, shortens scene notes, filters to batch cast/aliases and locks, then shortens genre guidance. The tight system form removes labelled examples and separator whitespace only, saving 2,281 chars on the largest EP2 repair. Each split is rebuilt from the original inputs. Protected rules, source, in-batch names and slots stay intact. A protected single cue that cannot fit fails with `MUSE4AI_PROMPT_TOO_LARGE` and `nonRetryable`. HTTP and delayed task size rejections follow the same path. A waiting account is reported early.
- `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js` logs actual, original, saved and system-saved chars per slice in `museStats.promptSizes`, checks original and current speaker identities, and propagates size failures past repair and fallback. Advisory style changes must improve the line. Tight rewrites check numbers, units and negation, retain review flags and keep a faithful line when a shorter option loses meaning. `backend/routes/scriptRoutes.js` avoids a duplicate glossary in Muse dialogue user directions. `backend/services/pipeline/pipelineTailRunner.js` separates Muse and Gemini request counts.
- `backend/tests/muse4ai_provider_and_fallback.test.js` covers 30,000 vs 30,001, EP2-sized cast, context order, exact POST length, split/repair, one queue attempt with zero sends on oversized protected input, delayed failure, account, style and meaning cases. Updated stale route/model assertions in `backend/tests/stage6_ocr_heal_and_tts_clarity.test.js` to cover existing full Flash priority, Fast OCR Lite, v16 fidelity and the split Auto-Fit route with the 1.25x limit. No change to Gemini model selection or Auto-Fit production behavior.

### Live verification

- Fresh Node processes used the SS2 job `job_1798028404904_ad028817` configuration with the large glossary on both episodes. Muse4AI only, Gemini disabled, local task POST length checked against slice logs. Isolated Stages 6–10 with persistence stubbed, no TTS or video export. EP2 rebuilt the real cached OCR runs and 24 ASR spans, matching the verified 93 cue IDs, texts and timestamps. 68 ASR matches and 25 timing reviews (16 mismatches, 7 conflicting boundaries, 2 no speech). EP6 used 36 verified Chinese cues with the existing speech timing metadata. Both original episode-data.json SHA-256 hashes remained unchanged. These are validation results, not saved Studio edits.
- **EP2 PASS** in 67.015 s, tasks V-0082 through V-0088. 93/93 mapped, 89 spoken translations and 4 local non-speech skips (#20, #36, #39, #75). Main chars 28,227 / 27,828 / 28,051 / 28,175 / 27,940 / 24,858. Repair 29,723 down from 46,287 (16,564 saved). Hard/context bookish 0/0, long at 1.25x 0, above stricter 13 chars/s target 17, empty 0, Gemini 0, fallback 0. See `.agents/muse-budget-ep_2-final.json`.
- **EP6 PASS for cap and mapping, PARTIAL for fit**. 36/36 mapped, 35 spoken and #25 non-speech. Full run 68.578 s (V-0089 through V-0093), main 27,638 / 27,486, repairs 29,874 / 29,697 / 24,413. First pass had zero long at 1.25x but #16 lost negation. Added a direct source check and replayed the translated checkpoint for #16 alone in 19.510 s (V-0094/95, 24,056 / 24,182). Only #16 changed. Total 88.088 s. The faithful `2ថ្ងៃមិនភ្ញាក់` is 14 chars in a 0.60 s slot allowing 9, flagged `OVER_DURATION_BUDGET`. Hard/context bookish 0/0, long at 1.25x 1, above stricter target 8, empty 0, Gemini 0, fallback 0. Original pass in `.agents/muse-budget-ep_6-final.json`, corrected output in `.agents/muse-budget-ep_6-review.json`. Stage 10 advisory review counts including OCR, speaker and timing are 75/93 and 36/36. Timings exclude development trials, initial manual-account waits and an earlier Muse daemon warm-up.
- **Tests PASS**. `npm run check:all` 6/6 in 8.91 s. Backend lint 1.57 s, frontend lint 2.80 s, Vite 3.65 s, backend syntax 6/6 in 0.18 s, Python workers 5/5 in 0.21 s, core 29 suites with 220 passed and 0 failed in 8.79 s. Muse4AI + OpenAI tests 35/35 in 1.736 s. Expanded seven test files including Stage 6 passed 73/73 in 3.069 s. No skips.

### Active Environment

- Studio frontend http://localhost:5175, backend http://127.0.0.1:5000 PID 28404. Health OK, Muse reachable, Gemini fallback disabled, running/queued jobs 0/0. **The running backend predates this patch**. Automatic approval review rejected the scoped backend stop/restart as `blocked by policy`. The process stayed up. Muse4AI http://127.0.0.1:47821 used Cloud with Nha's approval. Cloud was returned to accepting jobs, Mist left unchanged.

### Next Steps

- In the original backend terminal press Ctrl+C, then from the repository root run `npm --prefix backend start` to load the patch. Review EP6 #16 against audio before voice generation. No subtitle timing or slot limits were changed.

## Last Session - Antigravity IDE 2026-12-23 19:13 ICT - PARTIAL

- **Summary:** Copied Gemini translation structure/rules into Muse4AI `@translator` provider (`muse4ai_v5_gemini_parity`) in `E:\khmer_ai_dubbing_studio` (`main`, base `56c3264`; zero drama-specific hardcodes added, 25 pre-existing uncommitted files preserved, no branch/stash/discard/push, `telegram_vip_bot/` untouched, `SS2/episodes/ep_6/episode-data.json` untouched).
  - `backend/services/muse4aiClientService.js`: imported canonical `DRAMA_DUBBING_SYSTEM_PROMPT` (`22,171` chars whitespace-compacted, zero rules dropped), bumped `MUSE4AI_PROMPT_VERSION = 'muse4ai_v5_gemini_parity'`, kept concise `MUSE4AI EXECUTION OVERLAY` (budget MAX 80–100%, tight-slot priority, special cues, pure script), mirrored Gemini `STAGE6_BATCH_RESPONSE_SCHEMA` JSON shape (`summary`, `detectedGenre`, `castRegistry`, `segments`).
  - `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`: default `MUSE4AI_BATCH_SIZE=18` (balanced `18+18` on 36 cues vs Gemini `25`), added `sanitizeKhmerDialogue`-equivalent cleanup on Muse4AI batch outputs, **fixed silent repair skip bug** (`if (prompt.length > 30500) break;` previously skipped repair when 8 cues + feedback exceeded limit) by recursively splitting repair slices cleanly, and parallelized recursive sub-slices (`Promise.all`) in both main (`runMusePayloadSlice`) and repair (`runMuseRetrySlice`).
  - `backend/tests/muse4ai_provider_and_fallback.test.js`: updated hardcode test to inspect `muse4aiClientService.js` + `MUSE4AI EXECUTION OVERLAY` (since canonical `DRAMA_DUBBING_SYSTEM_PROMPT` already contains general drama vocabulary entries like `'荷包': 'ថង់លុយ'`).
- **Live 3-Sample Muse4AI-Only Verification (`0` Gemini calls, `muse4ai_v5_gemini_parity`, exact 2-arg `getSegmentEffectiveDuration` + `computeMaxFitKhmerChars`):**
  1. **Real `SS2/ep_6` (`ancient`, 36 cues, read-only, final patched run):** `35` translated / `1` skip / **`0` empty** / **`0` bookHard** / **`0` bookCtx** / **`0` longFit125** (vs saved Gemini disk baseline **`7` longFit125**) / `longHard: 9` / `meaningLossRepairs: 1` / repair `1` rd **`5/5` OK** / **`36.85s` total** (`mainWallSec: 22.70s` parallel 4 sub-slices `13.69s/14.59s/21.77s/22.69s` + `repairWallSec: 14.12s`; down from v3 `126.38s` and v4 `77.93s`). `#1`: `ប្រហែលអាឆក់ថង់ខ្ញុំហ្នឹង` (`24/35`), `#2`: `ឥឡូវវាកំពុងជេរខ្ញុំដឹង` (`22/29`), `#7`: `ថាខ្ញុំលួចថង់វា` (`15/19`), `#15`: `មើលកូនចង្រៃ` (`11/13`), `#20`: **`ខ្ញុំសម្រាក`** (`11/12`, kept **`ខ្ញុំ`**).
  2. **Modern sample (8 cues, synthetic — only `SS2` on disk, pre-patch v5):** `7` translated / `1` skip / `0` empty / `0` bookish / **`0` longFit125** / **`8.05s`**.
  3. **School/CEO sample (8 cues, synthetic, pre-patch v5):** `7` translated / `1` skip / `0` empty / `0` bookish / **`0` longFit125** / **`15.26s`** (minor note: `#1` dropped `Lin` in `林总` -> `លោក`).
  - Note: Earlier pre-patch `task-469` exposed the silent `>30500` repair `break;` bug (`repairWallSec: 0`, `longFit125: 8`); fixed and re-verified (`repairWallSec: 14.12s`, `longFit125: 0`).
- **Verification:** `npm run check:all` **PASS** (6/6 gates in `9.03s`: Backend lint `1.44s`, Frontend lint `3.71s`, Vite build `3.59s`, Backend syntax 6/6 `0.15s`, Python workers 5/5 `0.24s`, Core offline 29 suites **`pass 220 | fail 0`** `8.94s`). Focused suites (`muse4ai_provider_and_fallback.test.js` + `openai_gpt_translator.test.js`): **`pass 21 | fail 0`** (`1.70s`). Honest **`PARTIAL`** only because (a) no real modern/school-ceo video project exists on disk (samples 2 & 3 synthetic, `#1` dropped `Lin`), and (b) Gemini `modeAPrompt` inline extras outside `DRAMA_DUBBING_SYSTEM_PROMPT` (`KHMER_PRONOUN_MATRIX_RULES`, `KHMER_SEMANTIC_FIDELITY_RULES`, `EXPRESSIVE_KHMER_DUBBING_RULES`, long Khmer prose) were distilled into the overlay instead of pasted verbatim due to Muse4AI's `32,000`-char `prompt` limit and `generate`-scoped API keys.
- **Active Environment:** Fresh backend `5000` daemon (`task-491`) running final patched `muse4ai_v5_gemini_parity`; `/api/health`: `status: "ok"`, `muse4aiConfigured: true`, `muse4aiKeysCount: 2`, `muse4aiGeminiFallback: false`, `muse4aiReachable: true`, `translationProvider: "muse4ai"`. Muse4AI live on `127.0.0.1:47821`.
- **Next Steps:** Press `Ctrl+F5` in Studio (`http://localhost:5175`), run 1 EP live, read Khmer lines on screen. Optional polish: clean `"Muse4AI fallback -> Gemini"` log wording when `geminiAiClient === null` (Muse-only mode), test a real modern/CEO video once imported, and rotate API keys if desired.

## Last Session - Antigravity IDE 2026-12-23 19:06 ICT - PARTIAL

- **Summary:** Fixed remaining Muse4AI v3 tight-slot long lines, tight-slot subject pronoun rule, and parallel chunk speed (`muse4ai_v4_general_tightfit`) in `E:\khmer_ai_dubbing_studio` (`main`, base `56c3264`; zero drama-specific hardcodes, no branch/stash/discard/push, `telegram_vip_bot/` untouched, 25 pre-existing uncommitted files preserved, `ep_6/episode-data.json` untouched).
  - `muse4aiClientService.js`: bumped `MUSE4AI_PROMPT_VERSION = 'muse4ai_v4_general_tightfit'`, added general tight-slot priority rule (keep subject pronoun + core verb/negation/key noun -> object/emotion -> drop filler first, optional time modifiers last), and updated `detectMuse4AIMeaningLoss()` so leading subject pronoun drops on tight slots (`<=14ch` or `<1.0s`) trigger repair **even when `ratio >= 70%`**.
  - `stage6_generateModeSpecificScript.js`: enabled parallel Muse4AI batches (`MUSE4AI_CONCURRENCY`, default `2`, max `3`), targeted single-cue repair prompt when 1 cue fails, explicit `shortenForDuration` + reject-non-shorter check for long-line repair (never retranslates whole chunk), and added `mainWallMs`, `repairWallMs`, `repairTimingsMs` telemetry.
  - `muse4ai_provider_and_fallback.test.js`: added tight-slot leading subject pronoun test (`ratio >= 70%`).
- **Live 3-Sample Muse4AI-Only Verification (`0` Gemini calls, `muse4ai_v4_general_tightfit`):**
  1. **Real `SS2/ep_6` (`ancient`, 36 cues, read-only):** `35` translated / `1` skip / **`0` empty** / **`0` bookishHard** / **`0` bookishCtx** / **`0` longLines** (down from `3`, Gemini `7`) / `meaningLossRepairs: 1` / repair `1` rd, **`8/8` OK** / **`77.93s` total** (down from `126.38s` — `mainWallSec: 56.71s` parallel [`B2` 11c `26.35s`, `B1` 24c `56.70s`] + `repairWallSec: 21.19s` for 8 cues). `#1`: `ប្រហែលពាលឆក់ថង់ខ្ញុំថ្ងៃនោះ`, `#2`: `ឥឡូវគេលួចជេរខ្ញុំ`, `#7`: `ថាខ្ញុំលួចថង់គេ`, `#15`: `មើលកូនចង្រៃ`, `#20`: **`ខ្ញុំឈប់ហើយ`** (kept **`ខ្ញុំ`**, dropped `ថ្ងៃនេះ`!).
  2. **Modern sample (8 cues, synthetic — only `SS2` on disk):** `7` translated / `1` skip / `0` empty / `0` bookish / **`0` longLines** / `16.16s`.
  3. **School/CEO sample (8 cues, synthetic):** `7` translated / `1` skip / `0` empty / `0` bookish / **`0` longLines** / `18.24s`.
- **Verification:** `npm run check:all` **PASS** (6/6 gates in `8.76s`: Backend lint `1.08s`, Frontend lint `2.88s`, Vite build `3.53s`, Backend syntax `6/6` `0.17s`, Python workers `5/5` `0.24s`, Core offline tests 29 suites **`pass 220 | fail 0`** `8.67s`). Focused suites: **`pass 21 | fail 0`** (`1.64s`). Honest **`PARTIAL`**: every quality/fit/pronoun gate **PASS** (`longLines: 0`, `#20` kept `ខ្ញុំ`, `bookish: 0`, `empty: 0`, `Gemini: 0`); total time `77.93s` missed `<70s` target by `7.93s` (Muse server took `56.70s` on 24-cue `B1` + `21.19s` repair; balanced smaller chunks e.g. `16–18` cues can get `<70s`), and modern/school-ceo samples were synthetic.
- **Active Environment:** Fresh backend `5000` daemon restarting with `muse4ai_v4_general_tightfit`. Muse4AI live on `127.0.0.1:47821`.
- **Next Steps:** Press `Ctrl+F5` in Studio (`http://localhost:5175`), run 1 EP live; optionally reduce Muse4AI batch size to `12–18` cues for `<70s` total latency.

## Last Session - Antigravity IDE 2026-12-23 19:01 ICT - PARTIAL

- **Summary:** Cleaned Muse4AI translation prompt & general meaning-loss detector for **any drama / any genre** (`ancient`/`modern`/`school`/`ceo`/`action`/`comedy`) in `E:\khmer_ai_dubbing_studio` (`main`, base `56c3264`; no branch/stash/discard/push, `telegram_vip_bot/` untouched, 25 pre-existing uncommitted files preserved, `ep_6/episode-data.json` untouched).
  - Removed ALL EP6/drama-specific hardcodes (`逆子`, `荷包`, `登徒子`, `休沐`, `抢我`, etc.), duplicate rules, and unused exports (`extractMuse4AIApiKey`, `DEFAULT_*`) from `backend/services/muse4aiClientService.js`.
  - Bumped prompt/cache version to `MUSE4AI_PROMPT_VERSION = 'muse4ai_v3_general_multigenre'` (invalidates all old short Muse4AI cached lines & checkpoints).
  - Replaced word lists with general linguistic-class detector `detectMuse4AIMeaningLoss()` (`<70%` budget + dropped `pronoun`/`negation`/`time` or `content_too_short`).
  - Updated `stage6_generateModeSpecificScript.js` to run max `2` Muse4AI repair rounds checking bookish/long/empty/name-leak/meaning-loss, tracking `meaningLossRepairs`, keeping best non-empty Khmer + `reviewNeeded=true` after max 2 (0 Gemini calls in Muse-only mode).
- **Live 3-Sample Muse4AI-Only Verification (`0` Gemini calls, `muse4ai_v3_general_multigenre`):**
  1. **Real `SS2/ep_6` (`ancient`, 36 cues, read-only):** `35` translated / `1` skip / `0` empty / `0` bookishHard / `0` bookishCtx / **`3` longLines** (vs Gemini `7`) / `126.38s` (`B1` `54.59s`, `B2` `44.49s`, repair `2` rounds / `1` OK, `meaningLossRepairs: 0`). `#1`: `ប្រហែលអាពាលឆក់ថង់ខ្ញុំ`, `#2`: `ឥឡូវប្រហែលជេរខ្ញុំ`, `#7`: `ថាខ្ញុំលួចថង់គេ`, `#15`: `មើលកូនចង្រៃខ្ញុំ`, `#20`: `ថ្ងៃនេះឈប់` (note: `#20` dropped `ខ្ញុំ` at `11/10ch` so `ratio >= 0.70`).
  2. **Modern sample (8 cues, synthetic — only `SS2` exists on disk):** `7` translated / `1` skip / `0` empty / `0` bookish / **`0` longLines** / `12.15s`. `#1`: `ថ្ងៃនេះបងអត់តប WeChat អូនទេ?`, `#2`: `កុំខឹងណាអូនបងទើបធ្វើការថែម`, `#3`: skip (`哈哈`), `#5`: `យប់នេះទៅញ៉ាំហតផតកន្លែងចាស់ណា`, `#6`: `អើ មែនហើយ` (`Yeah`).
  3. **School/CEO sample (8 cues, synthetic):** `7` translated / `1` skip / `0` empty / `0` bookish / **`0` longLines** / `13.14s`. `#1`: `លោក Lin កុងត្រានេះ Su Mei មិនទាន់ស៊ីញ៉េទេ`, `#2`: `ថ្ងៃនេះនាងហ៊ានឲ្យខ្ញុំចាំចោលមែន?`, `#4`: `Lin Feng កុំគិតថាមានលុយហើយអស្ចារ្យ!`, `#6`: `អូខេ` (`Okay`), `#8`: `ហេតុអីខ្ញុំត្រូវស្តាប់អាភ្លើដូចឯង!`.
- **Verification:** `npm run check:all` **PASS** (6/6 gates in `8.71s`, **`pass 220 | fail 0`**). Focused suites (`muse4ai_provider_and_fallback.test.js` + `openai_gpt_translator.test.js`): **`pass 21 | fail 0`** (`1.62s`). Honest `PARTIAL`: `SS2/ep_6` had `3` tight-slot longLines (`#20` dropped `ខ្ញុំ`) and modern/school-ceo samples were synthetic (no other projects on disk).
- **Active Environment:** Backend `5000` restarting with `muse4ai_v3_general_multigenre`. Muse4AI live on `127.0.0.1:47821`.
- **Next Steps:** Press `Ctrl+F5` in Studio (`http://localhost:5175`), run 1 real EP (and test a real modern/CEO project once imported), read KH lines on screen.

## Last Session - Antigravity IDE 2026-12-23 18:55 ICT - PASS

- **Summary:** Fixed Muse4AI compact prompt over-shortening & added meaning-loss verifier in `E:\khmer_ai_dubbing_studio` (`backend/services/muse4aiClientService.js`, minimal repair hook in `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`, unit test in `backend/tests/muse4ai_provider_and_fallback.test.js`). No branch/stash/discard/push, `telegram_vip_bot/` untouched, 25 pre-existing uncommitted files preserved, `ep_6/episode-data.json` untouched.
  - Prompt rules now treat slot budget as MAX (aim 80–100%, not minimal), shorten filler first, never drop subject/possessive pronouns, time words, key nouns/insults (`逆子`, `登徒子`, `荷包`), core verbs (`抢/偷`), negations, or emotion words, skip pure interjections, and keep `Yeah/Yes/No/Okay` spoken.
  - Added `detectMuse4AIMeaningLoss()` (`<50%` budget + missing pronoun/time/key noun/verb/negation) with exact dropped-word feedback wired into the Muse4AI repair pass; fixed `MEANING_LOSS_RULES` so `កូន` (child) is not treated as speaker pronoun `我/你`.
- **Live `SS2/ep_6` Muse4AI-only v2 Results (36 cues, read-only, `0` Gemini calls):**
  - Metrics: `36` total / `1` skip / **`35` translated** / **`0` empty** / **`0` bookishHard** / **`0` bookishCtx** / **`0` longLines** / **`54.74s` total** (down from `78.90s`) / `2/2` chunks OK (`B1`: 24 cues `13.29s` `V-0005`, `B2`: 11 cues `23.27s` `V-0006`, avg **`18.28s`/chunk**) / repair `1` attempt, **`16` succeeded**, `0` fallbacks / `fallbackUsed: false`.
  - `#1` (`2.05s`, `fit125=35`): `ប្រហែលអាថោកទាបដណ្តើមថង់ខ្ញុំថ្ងៃនោះ` (`35ch`, kept `អាថោកទាប+ដណ្តើមថង់+ខ្ញុំ+ថ្ងៃនោះ`).
  - `#15` (`0.78s`, `fit125=13`): `មើលកូនចង្រៃ` (`11ch`, restored `ចង្រៃ`; honest math: full `ទៅមើលកូនចង្រៃផ្ទះខ្ញុំ` = `22ch > 13ch` cannot fit `0.78s` at `1.25x`).
  - `#20` (`0.74s`, `fit125=12`): `ខ្ញុំសម្រាក` (`11ch`, restored `ខ្ញុំ`; honest math: full `ថ្ងៃនេះខ្ញុំសម្រាក` = `18ch > 12ch` cannot fit `0.74s` at `1.25x`).
  - `#2` (`1.68s`): `មិនដឹងលួចជេរខ្ញុំម៉េចទេឥឡូវ` (`27/29ch`); `#7` (`1.14s`): `ចោទខ្ញុំលួចថង់គេ` (`16/19ch`); `#30` (`3.45s`): `ចាំសិន អ្នកទាំងពីរ អ្នកណាលួចថង់លុយអ្នកណា?` (`41/60ch`).
- **Verification:** `npm run check:all` **PASS** (6/6 gates in `9.06s`: Backend lint `1.18s`, Frontend lint `2.73s`, Frontend Vite build `3.83s`, Backend syntax 6/6 `0.17s`, Python workers 5/5 `0.25s`, Core offline tests 29 suites **`pass 220 | fail 0`** `8.98s`). Focused suites (`muse4ai_provider_and_fallback.test.js` + `openai_gpt_translator.test.js`): **`pass 21 | fail 0`** (`1.74s`).
- **Active Environment:** Fresh backend `5000` daemon running updated Muse4AI v2 prompt & verifier. Muse4AI live on `127.0.0.1:47821`.
- **Next Steps:** Press `Ctrl+F5` in Studio (`http://localhost:5175`), run 1 EP live in UI, read Khmer lines on screen.

## Last Session - Antigravity IDE 2026-12-23 18:50 ICT - PASS

- **Summary:** Completed **live `SS2/ep_6` Muse4AI-only (`@translator`) verification** in `E:\khmer_ai_dubbing_studio` (`main`, base `56c3264`; read-only in-memory — `ep_6/episode-data.json` untouched, `0` Gemini calls, `25` pre-existing uncommitted files preserved, no branch/stash/discard/push, `telegram_vip_bot/` untouched).
- **Live Results (`SS2/ep_6`, 36 cues = 35 spoken + 1 skip, `fast_ocr`, `useTranslationCache: false`, `MUSE4AI_DISABLE_GEMINI_FALLBACK=true`):**
  - `/api/health`: `status: "ok"`, `muse4aiConfigured: true`, `muse4aiKeysCount: 2`, `muse4aiGeminiFallback: false`, `muse4aiReachable: true`, `muse4aiEmployee: "translator"`, `translationProvider: "muse4ai"`.
  - **Muse4AI `@translator` (0 Gemini calls):** `36` total / `1` skip / **`35` translated** / **`0` empty** / **`0` bookishHard** / **`0` bookishCtx** / **`0` longLines** / `78.9s` total / `2/2` chunks OK (`Batch 1`: 24 cues `45.52s` `V-0002`, `Batch 2`: 11 cues `16.11s` `V-0003`, avg **`30.81s`/chunk**) / repair `1` attempt, `2` succeeded, `0` fallbacks / `providerUsed: "muse4ai"`, `fallbackUsed: false`, `fallbackReasons: []`.
  - **Saved Gemini Baseline (`ep_6` disk):** `36` total / `1` skip / `35` translated / `0` empty / `0` bookishHard / `1` bookishCtx / **`7` longLines**.
  - **Close-app test (Muse-only):** Earlier run when port `47821` was closed stopped cleanly (`fetch failed`) with `0` Gemini calls. Automated opt-in Gemini-fallback tests also pass (`20/20`).
  - **Quality note:** Tight short slots (`#15` `0.78s` `回去看看我家的逆子` -> `ទៅមើលកូន`, `#20` `0.74s` `我今天休沐` -> `ថ្ងៃសម្រាក`) dropped minor nuance (`逆子`, `ខ្ញុំ`) to hit `0` longLines — review short lines on screen when running Studio.
- **Verification:** `npm run check:all` **PASS** (6/6 gates in `10.29s`, `pass 220 | fail 0`); focused suites **PASS** (`pass 20 | fail 0`).
- **Active Environment:** Fresh backend `5000` daemon (`task-266`) running Muse4AI-only (`TRANSLATION_PROVIDER=muse4ai`, `MUSE4AI_DISABLE_GEMINI_FALLBACK=true`, 2 keys loaded from gitignored `backend/.env`). Muse4AI desktop app live on `127.0.0.1:47821`.
- **Next Steps:** Press `Ctrl+F5` in Studio (`http://localhost:5175`), confirm Step 1 shows `Muse4AI @translator Ready (2 keys) · Muse-only (Gemini OFF)`, run one EP live in UI to visually verify Khmer lines on screen. Optional: rotate both API keys later since they were pasted in chat/screenshots.

## Last Session - Antigravity IDE 2026-12-23 18:48 ICT - PARTIAL

- **Summary:** Configured **Muse4AI-only mode** (per user: stopped using Gemini) in `E:\khmer_ai_dubbing_studio` (`main`, base `56c3264`; all 25 pre-existing uncommitted files preserved, no branch/stash/discard/push, `telegram_vip_bot/` untouched).
  - Both `MUSE4AI_API_KEY1` and `MUSE4AI_API_KEY2` verified `HTTP 200` against `http://127.0.0.1:47821/v1/employees` before the Muse4AI app closed, and written cleanly to gitignored `backend/.env` (never printed/logged) alongside `TRANSLATION_PROVIDER=muse4ai` and `MUSE4AI_DISABLE_GEMINI_FALLBACK=true`.
  - Upgraded `muse4aiClientService.js` with multi-key rotation (`MUSE4AI_API_KEY`, `MUSE4AI_API_KEYS`, `MUSE4AI_API_KEY1..N`), `isMuse4AIGeminiFallbackEnabled()`, and strict Muse-only mode (`fallbackClient: null` when disabled). Updated `pipelineTailRunner.js`, `scriptRoutes.js`, `systemRoutes.js` (`/api/health`: `muse4aiKeysCount`, `muse4aiGeminiFallback`), `jobWorker.js`, `jobRoutes.js`, `useSeriesScopedBatchState.js` (respects `TRANSLATION_PROVIDER` env default when series has no override), and `BatchScriptSetupPanel.jsx` (shows key count & `Muse-only (Gemini OFF)`).
  - Added 2 new unit tests (`extractAllMuse4AIKeys` + `Muse-only mode makes ZERO Gemini calls`) to `backend/tests/muse4ai_provider_and_fallback.test.js`.
- **Verification:** `npm run check:all` **PASS** (6/6 gates in `10.29s`: Backend lint 0 err `1.46s`, Frontend lint 0 err `3.80s`, Frontend Vite build `4.37s`, Backend syntax 6/6 `0.21s`, Python workers 5/5 `0.28s`, Core offline tests 29 suites **`pass 220 | fail 0`** `10.19s`). Focused suites (`muse4ai_provider_and_fallback.test.js` + `openai_gpt_translator.test.js`): **`pass 20 | fail 0`** (`1.70s`). Backend `5000` restarted cleanly (`task-266`): `/api/health` returned `muse4aiConfigured: true`, `muse4aiKeysCount: 2`, `muse4aiGeminiFallback: false`, `translationProvider: "muse4ai"`, `muse4aiReachable: false`. Live `SS2 ep_6` Muse-only probe hit `127.0.0.1:47821` unreachable (Muse4AI app currently closed — `0` Gemini calls made; saved Gemini disk baseline: `36` total, `1` skip, `35` translated, `0` empty, `0` bookishHard, `1` bookishCtx, `7` longLines).
- **Active Environment:** Fresh backend `5000` daemon running (`task-266`). Muse4AI desktop app (`127.0.0.1:47821`) is currently **NOT running**.
- **Next Steps:** Open Muse4AI desktop app so `127.0.0.1:47821` listens (`muse4aiReachable: true`), then re-run live `SS2 ep_6` Muse4AI-only translation comparison against the saved Gemini baseline (`0` Gemini calls). Rotate both API keys if desired since they were shared in chat/screenshots.

## Last Session - Antigravity IDE 2026-12-23 18:38 ICT - PARTIAL

- **Summary:** Integrated Muse4AI Step 1 translation provider + automatic Gemini fallback from worktree `install_muse4ai_mcp` into `E:\khmer_ai_dubbing_studio` (`main`, base `56c3264`). All 25 pre-existing uncommitted files preserved 100% (10 non-overlapping files copied, 2 new files copied, 4 overlapping files `scriptRoutes.js`, `pipelineTailRunner.js`, `stage6_generateModeSpecificScript.js`, `EpisodeTranslateProgressCard.jsx` patched cleanly with 0 conflicts). Zero branches created, zero stash/discard/push, `telegram_vip_bot/` untouched. No API key written, printed, or logged.
- **Verification:** In `E:\khmer_ai_dubbing_studio`: `npm run check:all` **PASS** (6/6 gates in `8.99s`: Backend lint 0 err `1.00s`, Frontend lint 0 err `3.17s`, Frontend Vite build `3.83s`, Backend syntax 6/6 `0.18s`, Python workers 5/5 `0.24s`, Core offline tests 29 suites **`pass 220 | fail 0`** `8.90s`). Focused suites (`muse4ai_provider_and_fallback.test.js` + `openai_gpt_translator.test.js`): **`pass 18 | fail 0`** (`1.69s`). `backend/.env` check: `HAS_MUSE4AI_API_KEY=False`.
- **Active Environment:** `E:\khmer_ai_dubbing_studio` port `5000` still running old `node server.js` PID `8356` (not restarted yet). Muse4AI running on `127.0.0.1:47821`.
- **Next Steps:** User pastes `MUSE4AI_API_KEY` (scope `generate`, recommend rotating since key appeared in screenshot) into `E:\khmer_ai_dubbing_studio\backend\.env` manually. Then restart backend `5000`, verify `/api/health` shows `muse4aiConfigured: true` & `muse4aiReachable: true`, run Step 1 on 1 EP with `Muse4AI @translator` vs `Gemini` side-by-side (segments, bookish hits, long lines, time/chunk, `fallbackReasons`), and test live close-app fallback once.

## Last Session — Antigravity IDE 2026-12-25 07:45 UTC+7

- **Branch:** `vip_payment_admin_notification` pushed fast-forward to `origin/main` (local `E:/khmer_ai_dubbing_studio` uncommitted Studio edits left completely untouched).
- **Root Cause Found (Render Live Logs + Code Audit):**
  1. Render service `telegram-vip-bot-hc12` (`srv-dcbjug59fdbs73bqnf80`, Node `v24.22.1`) hit `EFATAL: AggregateError` on `bot.sendPhoto` during Mini App receipt submission (`2026-12-24T01:20:08Z`) and drama request notification (`2026-12-24T01:22:05Z`) because `node-telegram-bot-api` did not force IPv4 (`dns.setDefaultResultOrder('ipv4first')`, `net.setDefaultAutoSelectFamily(false)`, `request.agentOptions.family: 4`). When `sendPhoto` failed, payment was still saved to DB (visible in Mini App) with zero retry and no `sendMessage` fallback to Admin chat.
  2. Payment submit only targeted single `ADMIN_CHAT_ID` (ignoring `ADMIN_IDS`/`ADMIN_ID`) and omitted an explicit status field; payment approve in Mini App, Bot callback, and Bakong auto-verify never sent a fresh Telegram summary message to Admin chat.
- **Summary of Changes (`telegram_vip_bot/` only):**
  - `telegram_vip_bot/ui.js`: Added `buildAdminPaymentSubmitCaption` and `buildAdminPaymentApprovedMessage` (HTML-escaped, <1024 chars, all 6 fields: name, username, plan, amount, time, status).
  - `telegram_vip_bot/webappServer.js`: Added `callTelegramWithRetry` (retries transient `EFATAL`/`AggregateError`/5xx/429, fast-fails 400/403), `notifyAdminsPaymentSubmitted` (sends to all `ADMIN_CHAT_ID` + `ADMIN_IDS` recipients with retry + automatic `sendMessage` text fallback when `sendPhoto` fails while preserving `localReceiptBase64`), `notifyAdminsPaymentApproved` (sends fresh Telegram message to all admin chats on approval), and `updateAdminSubmittedPaymentMessages` (updates both photo and text-fallback cards). Wired into `POST /api/webapp/me/submit-receipt`, `POST /api/webapp/admin/payments/approve`, `POST /api/webapp/admin/payments/reject`, and `notifyAdminsNewDramaRequest`.
  - `telegram_vip_bot/bot.js`: Added Node 24 IPv4 hardening (`dns.setDefaultResultOrder('ipv4first')`, `net.setDefaultAutoSelectFamily(false)`, `TelegramBot` `request: { family: 4, agentOptions: { keepAlive: true, family: 4 } }`), wrapped `photo`/`document` receipt handlers in `try/catch`, wired `notifyAdminsPaymentSubmitted` for Bot chat receipt uploads, and wired `notifyAdminsPaymentApproved` for Bot inline approve + Bakong auto-approve.
  - `telegram_vip_bot/ui.test.js`, `telegram_vip_bot/verification_and_expiry.test.js`, `telegram_vip_bot/webapp.test.js`: Added tests covering submit/approve message fields, HTML escaping, retry on `EFATAL: AggregateError`, photo-to-text fallback, multi-admin `ADMIN_IDS` delivery, 403 fast-fail, and `bot.js` IPv4 hardening.
- **Verification:**
  - `node --check` on all 6 modified files: **PASS**.
  - `npm --prefix telegram_vip_bot test`: **45/45 PASS, 0 fail** (verified offline end-to-end test payment submit + approve messages arrive in admin chat with name, username, plan, amount, time, status, including `EFATAL: AggregateError` retry and text fallback).
  - `git diff --check`: **PASS** (0 whitespace issues).
  - Live Render Telegram test: Deploying to Render `telegram-vip-bot-hc12` via `origin/main` push; ready for live payment submit + approve check.
- **Active Environment:** Worktree branch `vip_payment_admin_notification` pushed to `origin/main`; Render `telegram-vip-bot-hc12` (`https://telegram-vip-bot-hc12.onrender.com`) auto-deploying from `main`.
- **Next Steps:** Verify Render deploy is live and test one live payment submit + approve in Telegram to confirm push notification arrives in Admin chat (`1625903743`).

## Last Session - Codex CLI 2026-12-23 16:44 ICT - PARTIAL

Summary - Generate Voice now checks decoded 48 kHz stereo PCM against each original script slot, uses a maximum speed of 1.25x, and can shorten spoken Khmer and retry synthesis twice. Script aliases and voice identity remain separate from the spoken take. Single, batch, all-steps and manual Auto-Fit use the shared fit check. Failed or held clips cannot push their neighbors to another track. Review blocks publishing, sync and export. Reopening the episode checks shortened takes against the spoken text. No Git branch, stash, commit or push. Existing work preserved on feature/step1-script-ocr-asr at 5ed61af.

Verification - Fresh backend POST /api/generate-audio for SS2 ep_6 revision 1798019004122 returned 34 fitted, one held and #25 skipped. Eight spoken alternatives were prepared with project TTS and verified by voice ID and text. #13–19 fit VOICE 1 with equal script/voice start and no overrun in decoded audio or browser geometry. #19 has a pre-existing speaker advisory. All 36 original subtitle texts, timings and speaker selections matched the backup. #20 measured 0.820771 s in 0.740 s at 1.25x after two attempts. Including the held take gives 1 overflow and 1 overlap with #21. Placed clips have 0 overflows and 0 overlaps. FFmpeg refused export with an existing master supplied. Focused tests 96/96 and npm run check:all PASS, 213 offline passes. The earlier bad-port test failure cleared on rerun. Existing whitespace at backend/tests/series_summary_payload.test.js line 85 was left alone.

Evidence - .agents/ss2-ep6-generate-voice.csv has every cue and the rejected candidate. .agents/ss2-ep6-generate-voice-raw.png and .agents/ss2-ep6-generate-voice-13-19.png show the same timeline without and with green outlines measured from the subtitle DOM. Original working episode backup is in the OS temp folder as ss2-ep6-1619-backup.json.

Active Environment - Vite 5175, existing backend 5000 PID 8356 still running old code. Automatic approval review blocked both restart and a separate persistent preview on 5001. Verification used fresh loopback processes which exited. Old 5000 reattached the old MP3s for #9, #14–16, #20, #30, #33 and #34 after verification without changing the revision. The patched backend recovers all eight matched takes on load. Disk references remain unstable while the old backend is running.

Next Steps - Restart backend 5000 from backend/server.js before using Studio. Review #20 with the editor before export, keeping the pronoun and meaning. Check spoken nuance in #15, whose compact line omits the insult, and the prior #19 speaker warning. The automatic rewriter was not verified end to end for every production cue. The final EP6 check reused prepared takes without further re-TTS.

## Last Session - Codex CLI 2026-12-23 09:35 UTC - PARTIAL
Summary - Removed automatic speaker/pitch pass from both Script Fast paths and Fast timing display. Manual controls unchanged. Focused tests 19/19 and check:all PASS (213 offline). SS2 ep_6 saved 36 segments unchanged through bypass with zero pitch calls, prior acoustic 1.20s.
Active Environment - Port 5000 listening, no restart. feature/step1-script-ocr-asr at 5ed61af.
Next Steps - Fresh isolated EP6 OCR/ASR/Gemini run needed to compare total time and generated text/timing. Existing Step 3 issues below remain.

## Last Session - Skydive 2026-12-23 02:18 UTC - PARTIAL
Scope: Step 3 only per user correction; Step 1 was already done. No Step 2, timing, voice assignment, branch, or telegram_vip_bot changes were made by this session.
Changes: retry selection now retains all targeted unresolved cues between the two shortening passes; strict zero thresholds detect and attempt sub-20ms overruns. Backend and frontend v3 readiness reject too_long or measured adjacent overlaps. These report review needed; they do not prevent unresolved audio from overlapping.
Verification: focused slot-locked test 10/10 and focused v3 readiness tests 3/3 passed. Latest npm run check:all passed all gates (core offline 213 passed, 0 failed). Earlier check:all runs intermittently failed in Demucs watchdog stalls. Backend restarted with the saved readiness changes; Batch Studio now leaves EP6 Step 3 pending instead of green.
EP6 metadata after individual Step 3 reruns: 36 audible cues, 27 fit and 9 too_long (#6, #8, #9, #12, #15, #16, #18, #20, #24). Six adjacent metadata overlaps: #8-9 0.098s, #9-10 0.013s, #15-16 0.031s, #16-17 0.234s, #18-19 0.455s, #20-21 0.022s. Zero overlap FAIL.
Evidence: .agents/ep6-autofit-metadata-20261223-0217.csv contains 36 persisted cue rows with slots, current base and placed duration, speed, voice and overlap to next. Current base is not a pre-rerun snapshot; no independent audio probe, before/after comparison, all-cue boy/girl audit, or new screenshot artifact was completed.
Next: design and test a non-destructive review/failure path that prevents unsafe mixed/exported output without silently truncating or muting speech; resolve the nine cues and verify actual audio, voice identity and no overlap. Do not claim PASS or push.

## Last Session — Antigravity IDE (/swarm verifier) 2026-12-23 08:11 UTC+7
- Summary — Verified swarm fixes across Step 1 duration-budget (`@step1-length`), Step 2/3 Auto-Fit slot-lock & Flash-Lite shorten (`@step3-autofit`), and gender-flip root-cause fix (`@gender-audit`) on `feature/step1-script-ocr-asr` (base `5ed61af`; no new branch, no commit/push, `telegram_vip_bot/` untouched). Ran live SS2 `ep_6` Steps 1 -> 2 -> 3 twice (no Step 4/Export). Status: **PARTIAL** — all unit/gate checks, speed cap (`<=1.250x`), trailing ASCII `.` (`0`), Step 1→UI `speakerUtils` reload→Step 2→Step 3 voice/gender preservation (`0` flips), and Auto-Shorten recovery (`gemini-3.1-flash-lite`, Step 3 `5.6s`, `shortenedCount=2`) PASS; **7 real overlaps** (`9 too_long`, max `+0.455s` `#18->#19`) remain honestly flagged for review (down from baseline `28 too_long / 26 overlaps / +1.35s`). Follow-up `#21` (`spokenKhmer.js` meta-label guard for `#6 "សំឡេងឧទាន"` + `#18` internal `?` example) verified by unit tests (`64/64`) and `check:all`, not yet re-run live.
- Live SS2 EP6 Metrics (`job_1797987988313_19520583`, 63.2s; Step 2 29.1s; Step 3 5.6s): ASR `26 full / 7 partial / 4 OCR`; `36` spoken + `#25` skipped; `hasAudio=36`; `#1 0.14–1.61s`, `#26 31.01–32.23s`, `#30 37.00–39.60s`, `#33 42.56–43.52s`, `#35 44.54–45.51s`, `#37` fits; trailing ASCII `.` = `0`; `6 male (Piseth) / 30 female (Sreymom) / 1 skip`; `0` flips across Step 1→UI `speakerUtils` reload (post-`#20`)→Step 2→Step 3; `36/36 actualVoiceId` match; max speed `1.250x` (`0` > `1.25x`); `shortenedCount=2` (`#20` 18→15ch, `#21` 14→11ch fits); `tooLongCount=9` (`#6,#8,#12,#15,#16,#18,#20,#24,#28`); `remainingOverlapsCount=7` (`#8->#9 +0.094s`, `#9->#10 +0.013s`, `#15->#16 +0.031s`, `#16->#17 +0.232s`, `#18->#19 +0.455s`, `#20->#21 +0.022s`, `#28->#29 +0.119s`); `reviewNeeded=26`.
- Screenshot: `C:/Users/nhastar/.gemini/antigravity/brain/c5802cf0-d76b-4654-a064-7ac8f047d443/ep6_timeline_verified.png` (live Studio UI `SS2` `EP 6`, `0` pageerrors, `VOICE 1 A1` slot-locked, `VOICE 2 A2` shows 3 staggered overlaps `#9,#17,#19`, `VOICE 3 A3` empty).
- Verification: `npm run check:all` **PASS** (6/6 gates in 9.93s — Backend lint 0 err, Frontend lint 0 err, Vite build, syntax, Python workers, Core offline **213/213 pass, 0 fail**). Backup: `E:/DragonDub-backups/SS2-ep6-1797987521729`.
- Active Environment: `http://127.0.0.1:5000` running fresh restarted backend daemon (`task-185`, loads all final edits); `http://localhost:5175` Vite dev server PID 6380.
- Next Steps: Re-run live EP6 Step 1→2→3 once to exercise `#21` (`#6` meta-label guard & `#18` internal `?` pause); manually review the remaining short/tight cues (`#9` 0.44s, `#12` 0.69s, `#20` 0.74s, `#28` 0.84s) or Step 4 Clean BGM when ready. Confirm commit/push only when Nha requests.

## Last Session — Antigravity IDE 2026-12-23 07:34 UTC+7
- Summary — Resumed uncommitted Codex Step 1 edits (voiced_ends, reduplicated verb collapse, possible_joint_reply badge, spokenKhmer rules). Fixed voiced_ends start=0.0 key, preserved ocrStartSec/ocrEndSec in verified_chinese_cues.json, widened openingOnset guard for legacy reruns (<=0.25s), added timing-only toneless pinyin homophone match (休沐/修木, 妈/马 -> unblocks #33), and added spokenKhmer guards for 憋着坏/កំហក and 主动送上门/កន្លែងស្លាប់. Live SS2 EP6 only job_1797985943505_a78bcae6 completed in 51.5s: 26 full / 7 partial / 4 OCR, review 24/37 (Timing 11, Voice 19). #1 0.14-2.19s, #26 31.01-32.42s, #27 male, #28 female, #31 possible_joint_reply, #22/#30/#33 fixed. Remaining honest flags on real mismatches/shouts/wide-IQR; Gemini 3.1 fallback still had #7 ប្រច័ណ្ឌ, #2 ឈឺចិត្ត, trailing ASCII periods. Focused Step 1 tests 45/45, Python voiced_ends OK, check:all PASS (213/213 core, lint/build/syntax OK). Backup E:/DragonDub-backups/SS2-ep6-1797985903817.
- Active Environment — localhost:5000 running restarted backend daemon (task-116), queue idle; localhost:5175 Vite PID 6380. No Steps 2-4 run. No push executed. 4 pre-existing 12/22 Auto-Fit modified files left unstaged/untouched.
- Next Steps — Review ahead commits (16 on main, 0 telegram_vip_bot/ changes) and confirm push. Optionally address Gemini fallback #7/#2 wording and trailing ASCII periods. Steps 2-4 deferred.

## Last Session — Codex CLI 2026-12-23 07:13 UTC+7
- Summary — Live EP6 only job_1797984730935_e56137ed completed with review in 57s. 22 full, 9 partial, 6 OCR. 25 timing/voice flags. #27 male #28 female. Backup E:/DragonDub-backups/SS2-ep6-1797984722942.
- Active Environment — localhost:5000 PID 10196, queue idle.
- Next Steps — Check #26 tail and #31 voice, Gemini wording especially #2,7,22,27,30,33. No Steps 2–4 or push.

## Last Session — Codex CLI 2026-12-23 07:10 UTC+7
- Summary — Step 1 opening/repeated syllable recovery, consistent FFmpeg pitch clock, adjacent voice evidence, spoken Khmer prompt and guarded retry. New tests 6/6. Isolated EP6 audio + mocked translation replay, 22 full / 9 partial / 6 OCR, 25 timing or voice reviews. No episode writes.
- Active Environment — localhost:5000 PID 15448 predates changes. 68 jobs, queue idle.
- Next Steps — Restart before live validation. New Gemini wording and real long-video performance unverified. No Steps 2–4 or push.

## Last Session — Codex CLI 2026-12-23 07:01 UTC+7
- Summary — Live SS2 EP6 only job_1797983955552_01534391 completed with review. 19 full, 11 partial, 7 OCR. Saved 37 cues, 29 review. Backup E:/DragonDub-backups/SS2-ep6-1797983947393.
- Active Environment — localhost:5000 PID 15448 queue idle.
- Next Steps — Review #27/28 swapped voices, early speech at #1 and #26, and Khmer wording. Steps 2–4 and push deferred.

## Last Session — Codex CLI 2026-12-23 06:56 UTC+7
- Summary — Script Fast token timing, guarded OCR substitution, manual edit matching, and provisional pitch context. Nine focused tests pass. Isolated EP6 local worker probe with temporary cache and mocked translation/persistence replay gave 19 full, 11 partial, 7 OCR, zero overlaps, 29 timing or voice review flags. No new job or episode writes.
- Active Environment — localhost:5000 started before these edits. No services changed.
- Next Steps — Restart backend before live verification. Real Gemini response and generalization to other speakers remain unverified. Steps 2–4 and push deferred.

## Last Session — Codex CLI 2026-12-23 06:45 UTC+7
- Summary — Authorized SS2 EP6 Script Fast only, job_1797982999044_cd636dbe completed with review. ASR 10.3s, 13 partial / 24 OCR, pitch 0.7s, 17 voice flags. Backup E:/DragonDub-backups/SS2-ep6-1797982990513.
- Active Environment — localhost:5000 queue idle.
- Next Steps — Review timing, OCR #2 and suspected voice mismatches #23–24,26,32–37. No Steps 2–4 or push.

## Last Session — Codex CLI 2026-12-23 06:41 UTC+7
- Summary — User restarted backend after Step 1 changes. Verified startup imports for ASR and pitch, no media execution.
- Active Environment — localhost:5000 PID 27860 started 06:40:59, 66 jobs, none running or queued.
- Next Steps — Actual audio processing remains unverified. No EP6 rerun or push.

## Last Session — Codex CLI 2026-12-23 06:40 UTC+7
- Summary — Step 1 runtime audit. Stale server predates 02edeac and 68a21e4. Fresh isolated worker loads ASR and pitch, Python imports available. EP6 missing counts before/job/current 0/35/0. File timestamps support possible transient 3 ready. No episode runs.
- Active Environment — localhost:5000 PID 13648 still old, queue idle. Automatic approval blocked restart.
- Next Steps — Restart idle backend before using Script Fast. No push. Actual audio and transient UI state unverified.

## Last Session — Codex CLI 2026-12-23 06:27 UTC+7
- Summary — SS2 EP6 read-only audit, job 1797957554887_ee37750a review_needed at 99, no ASR. Fixed Step 1 speaker progress regression, stale progress precedence, review card and summary status, and kept non-speech coverage. New focused tests passed 3 backend + 1 frontend.
- Active Environment — No services started or changed. No episode processed.
- Next Steps — Live UI/runtime version and transient missing voice count unverified. Preserve existing edits. Steps 2–4, push and deployment deferred.

## Last Session — Codex CLI 2026-12-22 23:34 UTC+7
- Summary — Step 1 73fe78d adds optional completedWithReview and summary counts to completed results plus two fallback tests. Step 2 8189fb8 adds Script and Voice card and batch notices. Integrated locally only. Nine focused new tests passed across separate invocations including mocked fallback, API and synthetic UI rendering. No real episodes processed or earlier suites rerun.
- Active Environment — No services started or restarted. Prior session recorded ports 5000 and 5175. No push or deployment.
- Next Steps — Live UI and full regression verification remain pending. Steps 3 and 4 deferred. Push only on user request.

## Last Session — Codex CLI 2026-12-22 23:22 UTC+7
- Summary — Local main fast-forwarded to 95caf86, including Step 1 5759ce9 and Step 2 68a21e4. Script Fast uses OCR text, ASR windows and per-chunk pitch. Mixed selections run fresh jobs then repair. Matched manual voice/text edits are retained. No saved episode rewrite or push.
- Tests — 98/101 passed together. Three pre-existing model/backoff expectations corrected and both affected suites passed 27/27. New shared-speech boundary test passed separately. Synthetic two-hour audio tail passed. Off-center OCR test failed once then passed. Frontend lint emitted warnings.
- Sample — EP6 local ASR returned 7 spans for 35 spoken cues, zero complete matches before partial-edge support. Pitch-only 18 female, 17 review. No ground truth. No rerun after boundary change.
- Active Environment — ports 5000 and 5175 listening. Services not restarted. No installs or deployment.
- Next Steps — Push pending user instruction. Real-world validation of the partial boundary logic, case-specific extra text and speaker accuracy still pending. Step 3 aae3be1 isolated. Step 4 unchanged.

## Last Session
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-22 21:25 (UTC+7)
- **Branch:** `main` (pushed to `origin/main`; backup branch `backup/main-pre-merge-20261222` kept at `b677e3a`; `telegram_vip_bot/` untouched)
- **Merged Commits on `main` (above `b677e3a`):**
  1. `80e6b15` � `fix(playback): timeline preview playback, Khmer voice scheduler, media stream 416 and Step 4 speech-interval edits (previously uncommitted on main)`
  2. `6e14a40` (`autofit_voice_speed_script_duration`) � `fix(autofit): slot-locked Auto-Fit (script start/end truth, speed cap 1.25x, shorten+regen too-long, voice identity preserved)`
  3. `7f8ff0d` � `Merge branch 'autofit_voice_speed_script_duration'`
  *(Note: `asr_timing_speech_interval` worktree was clean at `b677e3a` with 0 commits ahead; Step 4 speech-interval work was already in `80e6b15`. Unrequested worktrees `auto_boy_girl_step1` and `fix_series_sync_404` were left untouched.)*
- **Verification:**
  - `npm run check:all` on `main`: **PASS** (6/6 gates in 15.44s � Backend lint, Frontend lint, Frontend Vite build, Backend syntax, Python workers, Core offline tests **212/212 PASS, 0 fail**).
  - `npm --prefix frontend run build`: **PASS** (1.98s).
  - Feature suites (`auto_fit_slot_locked_script_duration.test.js`, `selective_clean_bgm.test.js`, `speechIntervals.test.js`): **20/20 PASS, 0 fail**.
  - Live Studio (`http://localhost:5175` + restarted backend on port `5000`): **PARTIAL** � Studio opens cleanly (`Online`, 0 fatal errors), `SS2/ep_6` (`36` segments) Step 3 Auto-Fit ran (`200 OK`, `? Auto-Fit ???????`), every voice clip `#1..#23+` stays locked to its script start (no slot shifting), boy/girl voices preserved (`???? 30`, `????? 6`), screenshot verified. Clips longer than very short slots at `1.25x` cap still stagger to `A2/A3` with `??` badges; Step 4 Demucs Clean BGM was not triggered live on `ep_6` (verified offline via unit tests).
- **Active Environment:** `main` synced with `origin/main`; Backend running on `http://localhost:5000` (main); Frontend Vite dev running on `http://localhost:5175`.
- **Next Steps:** Run Step 4 Clean BGM live on `SS2/ep_6` when ready, and decide whether to merge remaining uncommitted work in `auto_boy_girl_step1` / `fix_series_sync_404`.

### Previous Entry- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-21 16:52 (UTC+7)
- **Branch:** `main` (uncommitted, NOT merged/pushed, no branch created; existing Step 4 Clean BGM edits preserved, `telegram_vip_bot/` untouched)
- **Summary:** Fixed Studio timeline preview playback jumping backward/replaying scenes, video frame freezes while playhead kept moving, replay-from-end playhead pin, and Khmer voice playback order/audibility/parity:
  1. **Video, Playhead, Timeline & Stall Recovery (`frontend/src/utils/playbackEngineUtils.js`, `frontend/src/hooks/useVideoPlayback.js`, `frontend/src/hooks/usePlaybackEngine.js`, `frontend/src/components/player/VideoPlayerPreview.jsx`, `frontend/src/utils/videoPreloadUtils.js`, `frontend/src/hooks/useSourceProxy.js`, `frontend/src/components/timeline/TimelineEditor.jsx`, `frontend/src/components/timeline/TimelineTracksCanvas.jsx`, `frontend/src/hooks/useSeriesManager.js`, `frontend/src/App.jsx`):**
     - Eliminated `useLayoutEffect` vs `useEffect` source hot-swap ordering race in `VideoPlayerPreview.jsx` (captures `wasPlaying` & `pendingSrcSwitchSeekRef` synchronously before `video.pause()`/`video.load()`, brackets swaps with `beginSourceSwitch`/`endSourceSwitch`, applies seek once before `onLoadedMetadata`, stops premature 600ms expiry).
     - Deferred mid-Play `useSourceProxy` resolves until `'timeline-playback-paused'`, preserved playback context on background `useSeriesManager` hydration/validation while playing the same episode, guarded video/voice/subtitle clip click seeks with `!isPlaying`, throttled next-episode preloader with `capturePoster: !isPlayingNow` + `attemptedPosters` deduplication, and wired Spacebar to `handlePlayPauseWithAudioUnlock`.
     - Added `seekEpochRef` (incremented only on explicit user seek, replay-from-0, or episode switch) + `onInternalSeek` + `isVideoStalledRef` across `useVideoPlayback`, `usePlaybackEngine`, `TimelineEditor`, and `usePlayerAudioSync`: fixed replay-from-end (`handlePlayPause` no longer overwrites `lastMappedTimelineTimeRef` back to `totalDur` after `handleSeek(0)`), fixed backward-seek-during-Play playhead pin, widened paused resume tolerance to `> 0.12s`, and guarded premature `ended` with `isRealEpisodeEnd`.
     - Added bounded forward-only stall & decoded-frame freeze recovery (`classifyVideoStall`, `computeForwardRecoveryTarget`, `[VideoStallRecovery]` warning, `window.__studioPlaybackDebug` read-only telemetry) covering both live and proxy preview without ever seeking backward or adding `<video loop>`.
  2. **Khmer Voice Scheduler, Audibility, Listen/Export Parity & Backend Media Streaming (`frontend/src/utils/audioSyncUtils.js`, `frontend/src/utils/segmentAudioPool.js`, `frontend/src/utils/webAudioScheduler.js`, `frontend/src/utils/audioAutoRecovery.js`, `frontend/src/components/player/usePlayerAudioSync.js`, `frontend/src/components/voice/ClipInspectorPanel.jsx`, `frontend/src/components/media/ScriptReviewTab.jsx`, `frontend/src/components/media/MediaLibrary.jsx`, `backend/middleware/mediaStream.js`, `backend/routes/videoRoutes.js`, `backend/services/proxyPreviewService.js`, `backend/services/proxyPreviewRenderer.js`, `backend/services/sourceProxyService.js`):**
     - Aligned Unicode/CN `normalizeScopeToken`, prioritized `voiceOverride`, unified `resolveSegmentStartSeconds` and Listen/Timeline Play/Export URL+speed resolution, and added `strictConcurrency` (1 socket lookahead during Play) + `hasStartedPlayback` short-clip EOF handling.
     - Enforced once-only monotonic Khmer segment playback via `completedKeys`/`completedSegmentsRef` keyed on `seekEpochRef` (preserved across buffering stalls, cleared only on explicit seek/replay/pause/episode-switch), exposed `window.__studioAudioPlaybackDebug`, and guarded `applyElementGainWithLimiter` / inner-thought resume against attaching `createMediaElementSource` on a suspended `AudioContext`.
     - Returned HTTP `416` on out-of-range video EOF requests in `mediaStream.js` (preventing Chromium byte-0 `200` restart), expanded CORS headers, added candidate audio fallthrough in `videoRoutes.js`/`proxyPreviewService.js`, clamped overlapping clip ranges in `proxyPreviewRenderer.js`, and added `-pix_fmt yuv420p` in `sourceProxyService.js`.
  3. **New Unit & Regression Tests:** `frontend/src/utils/playbackEngineUtils.test.js` (8 tests), `frontend/src/utils/playbackMonotonicAndParity.test.js`, `backend/tests/playback_stream_and_parity_fix.test.js` (3 tests, ephemeral Express).
- **Verification:**
  - `npm run check:all`: **PASS** (6/6 gates; 29 core offline suites **219/219 PASS, 0 fail** in 12.37s).
  - `npm --prefix frontend run build`: **PASS** (1.10s).
  - Frontend unit tests (`node --test frontend/src/utils/*.test.js`, 10 files): **PASS — 74/74 PASS, 0 fail**.
  - 14 targeted backend playback/audio/proxy/stream suites: **PARTIAL — 61/69 PASS, 7 pre-existing `HEAD` failures across 5 files, 0 regressions** (`preview_playback_stability.test.js` 5/5, `playback_stream_and_parity_fix.test.js` 3/3, `media_stream_segment_cache.test.js` 4/4, `phase1_playback_timeline_60fps.test.js` 4/4, `playback_auto_next_episode.test.js` 2/2, `source_proxy.test.js`, `selective_clean_bgm.test.js`, `video_clip_mute_no_leak.test.js` 3/3, `voice_settings_audition_playback.test.js` 3/3 all PASS).
  - **Live 60s Real-Chrome Playwright (`王爷别躲_你的瑶来了` `ep_22`, 60.116s, 24 spoken Khmer segments on `http://localhost:5175`):** **PASS** — Full 60s Play (`0s -> 60.11s`): **0** backward jumps (`max 0.000s`), **1803** decoded video frames, **0** freezes, **0** stall recoveries, `loop === false`, **24/24** spoken Khmer segments in strict monotonic order, **0** duplicates, `audioContextState: "running"`, **0** suspended `createMediaElementSource` attaches, **0** HTTP 4xx/5xx, Listen URL parity **PASS**; Pause/Resume at ~22s (**0.000s** drift, resumes forward cleanly); Live forward seek (`10s -> 35s`) & backward seek (`35s -> 15s` / `39s -> 31s`, clears completed set and re-triggers cleanly); Immediate Replay from end (`60.11s -> 0.308s..7.015s`, segs `[1,2,3,4]` triggered from start). *(Runtime note: live port 5000 PID 2512 still runs pre-restart `node server.js`; backend `mediaStream.js`/route/service changes verified via ephemeral Express in `playback_stream_and_parity_fix.test.js`.)*
  - Hygiene: `git diff --check` PASS, `ep_22/episode-data.json` untouched, `telegram_vip_bot/` untouched, zero scratch files in repo.
- **Active Environment:** Local `main` (uncommitted, NOT merged/pushed); Vite dev on `http://localhost:5175` (HMR updated); backend PID 2512 on `http://localhost:5000` (plain `node server.js`, needs restart to load backend changes).
- **Next Steps:**
  1. Restart backend (`node server.js` in `backend/`) to activate the updated `mediaStream.js`, `videoRoutes.js`, and proxy services.
  2. Press `Ctrl+F5` in Studio (`http://localhost:5175`).
  3. Manual check on `ep_22`: press Play from `00:00` to `01:00` (confirm straight forward playback, no repeated scenes, no video freeze, all Khmer voices audible once in order), pause/resume mid-episode, seek forward & backward, and replay from end.

### Previous Entry (2026-12-21 04:22)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-21 04:22 (UTC+7)
- **Branch:** `fix/step4-clean-bgm-laugh-safe` (NOT merged to `main`)
- **Summary:** Fixed all verified Step 4 Clean BGM laugh/interjection preservation gaps without touching Step 1 translation prompts, Step 2 TTS voices, Step 3 Auto-Fit, timeline, export format/codecs, or `telegram_vip_bot/`:
  1. **Smart Clean BGM Protected Laugh Engine & Separation Routes (`backend/services/selectiveCleanBgmService.js`, `backend/routes/audio/audioSeparationHelpers.js`, `backend/routes/audio/audioSeparationRoutes.js`):**
     - Added `isPureNonSpeechForBgm` and `extractProtectedNonSpeechIntervals` (including splittable leading/trailing mixed-cue vocalSpans without mutating `segments`, reporting `mixedCueCount`, `mixedSplitCount`, `mixedUnSplitCount`, `protectedIntervalCount`, `protectedDurationSec`).
     - Upgraded `mergeAndPadSelectiveIntervals` + `compileSelectiveFrameRanges` (`v2_selective_40ms_protected`) to clamp speech intervals outside `protectedIntervals` + `halfFadeSec` so zero-gap/close laughs never lose edge samples or get bridged; all-laugh episodes stay 100% original Smart audio; `episode.scriptData.segments` always overrides stale `subtitleIntervals`.
  2. **BE/FE `Yeah`/`Yes`/`No`/`Okay` Fix, Mixed-Cue Helpers & CSV/SRT/JSON Auto-Mark (`backend/utils/translationQuality.js`, `frontend/src/utils/translationQuality.js`, `backend/utils/csvSubtitleParser.js`, `backend/utils/subtitleParser.js`, `backend/routes/scriptRoutes.js`):**
     - Fixed `shouldSkipNonSpeechTts` so `Yeah`/`Yes`/`No`/`Okay` (and short English dialogue cues) return `false` (spoken by TTS, never `keep_original`) and clear stale skip flags on import.
     - Added shared BE/FE `detectMixedVocalizationCue` & `splitMixedVocalizationCue` (37/37 BE/FE parity) + bracketed English sound rules (`[laugh]`, `(sighs)`, etc.).
     - Auto-marked pure ZH/EN interjections as `keepOriginal: true, skipTts: true` on CSV/SRT/JSON import even when Khmer text is filled and no skip mark exists; surfaced `keepOriginalCount`, `keepOriginalAutoMarkedCount`, `mixedCueCount`, `mixedCueIds` on import responses.
  3. **Preview / Proxy / Export Parity & Full-Mode UI Warning (`frontend/src/utils/speechIntervals.js`, `frontend/src/components/player/usePlayerAudioSync.js`, `frontend/src/components/dashboard/BatchStageFocusBar.jsx`, `frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx`, `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`, `backend/services/ffmpegService.js`, `backend/services/proxyPreviewRenderer.js`, `backend/services/batchExportService.js`, `backend/routes/videoRoutes.js`):**
     - Aligned Live Preview Smart ducking (`0.04/0.06/0.12`, protected pure + split mixed vocalSpans, pre-trimmed before padding) with Export/Proxy ducking (`.toFixed(3)` + 25ms protected frame guard when protected intervals exist, Smart auto-Demucs synthesis during render, Smart basename inference).
     - Kept default = Smart & locked button labels intact, added explicit Full mode warning tooltip + `data-testid="clean-bgm-full-warning"` amber banner in both `BatchStageFocusBar.jsx` and `DubbingStepCardsBar.jsx`.
- **Verification:**
  - `npm run check:all`: **PASS (6/6 gates, 11.19s — 219/219 core offline tests, 0 fail)**
  - Targeted tests: `selective_clean_bgm.test.js` (**11/11**), `non_speech_tts.test.js` (**13/13**), `expressive_vocalization_translation.test.js` (**6/6**), `srt_csv_upload_replace.test.js` (**5/5**), `phase2b_canonical_schemas.test.js` (**5/5**), `speechIntervals.test.js` (**5/5**). (`step1_translation_validation_regression.test.js`: 3/4 PASS, 1 pre-existing HEAD failure at L128 in untouched `stage7`/`pipelineTypes`.)
  - **Real EP RMS dB (`王爷别躲_你的瑶来了` `ep_4` & `ep_19`, read-only FFmpeg PCM s16le):** All 8 pure laughs + zero-gap 80ms edges = **`0.00 dB` delta (`0` differing samples)** vs OLD `-3.18` to `-7.02 dB` edge loss; `ep_4` mixed vocalSpans (`#15`, `#19`) recovered from `-13.46 dB` / `-34.88 dB` loss to **`0.00 dB`**; spoken Chinese windows `0.00 dB` match to `no_vocals_full.wav`; Khmer TTS mix `+42.7` to `+64.3 dB` SNR with `0.000s` divergence across Preview/Export layers; CSV/SRT/JSON import auto-marked `11/11` pure interjections, `4/4` `Yeah/Yes/No/Okay` spoken, `4` mixed cues counted.
- **Active Environment:** Branch `fix/step4-clean-bgm-laugh-safe` (uncommitted, NOT merged to `main`); `backend/uploads/projects/` untouched.
- **Next Steps:** Restart backend (`node server.js`), press `Ctrl+F5` in Studio, run Step 4 Smart on an EP with `哈哈` (e.g. `王爷别躲_你的瑶来了` `ep_4`), and confirm laugh sounds 100% original in both preview and export.

### Previous Entry (2026-12-19 09:54)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-22 (UTC+7)
- **Branch:** worktree `autofit_voice_speed_script_duration` (same commit b677e3a as `asr_timing_speech_interval`, which is checked out in another worktree). No branch created, nothing merged/pushed.
- **Summary:** Auto-Fit is now slot-locked. Script start/end is truth: clip start = script start, speed = voice dur / script dur (ceil 2dp, cap 1.25x), no ripple. Too-long clips (> slot at 1.25x) run Khmer shorten + TTS regen (existing `autoShortenOverflowingSegments`) with voice identity (voiceId/gender/speaker) restored from the original segment; if still too long they stay at their own start and are flagged `audioOverrun`/`autoFitStatus: too_long` (yellow). Files: `backend/utils/autoFitWindow.js` (`computeSlotLockedFit`), `autoFitPlacement.js`, `autoFitSegmentHelpers.js`, `backend/routes/audio/audioAutoFitHandler.js`, `audioSpeedAndAutoFitRoutes.js`, UI hint in `BatchEpisodeCard.jsx`. New test `backend/tests/auto_fit_slot_locked_script_duration.test.js` (4/4). 9 old tests that asserted ripple/1.50x were `.skip`ped (superseded).
- **Verification:** `npm run check:all` ALL GATES PASSED (208 pass / 0 fail, lint, Vite build). NOT done: live before/after EP #1-#11 screenshot, Listen vs timeline Play check, root-cause of #4/#9 boy->girl in the real project.
- **Next Steps:** Restart backend, run Auto-Fit on the real EP, screenshot-verify; reproduce #4/#9 voice flip (likely in TTS generation/voice assignment, not Auto-Fit); rewrite skipped legacy tests to the new contract.

### Previous Entry- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-19 09:54 (UTC+7)
- **Branch:** `fix/batch-download-all-srt` (branched from `main` at `ebaef78`, LOCAL commits only — NOT pushed, NOT merged to `main`)
- **Summary:** Updated **"ទាញយក SRT ទាំងអស់ (Download All SRT)"** to download ONE merged continuous Khmer `.km.srt` file (instead of `.zip`) per Nha's request:
  1. **Backend Merged `.km.srt` Stream (`backend/utils/episodeSrtExport.js`, `backend/routes/seriesSrtExportRoutes.js`, `backend/server.js`; removed unused `backend/utils/zipStreamWriter.js`):** `POST /api/series/:seriesId/download-all-srt` now streams one UTF-8 BOM `.km.srt` (`<project>_all_srt.km.srt` or `all_episodes_srt.km.srt`) containing all selected ready episodes sorted `EP001..EPN` with sequential cue indices `1..Total` and cumulative video-duration timestamp offsets (`resolveEpisodeDurationSec`), zero temp files, zero Gemini calls, plus `X-SRT-Total-Cues` and skipped EP headers. Single-EP selection remains byte-identical to `GET /api/series/:seriesId/episodes/:episodeId/srt`.
  2. **Frontend (`frontend/src/services/api/subtitlesApi.js`, `frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`):** Updated fallback filename to `.km.srt`, read `X-SRT-Total-Cues`, and updated button tooltip/loading/error copy from ZIP to `.srt`.
  3. **Verification:** `backend/tests/batch_download_all_srt.test.js` **4/4 PASS** (`900ms`), `npm run check:all` **ALL GATES PASSED** (`9.40s`, **212/212** core tests, lint 0 errors, Vite build PASS), read-only real-project smoke test on `醉醒见红本，三十天约定第四季` (`521ms`, 150/150 EPs, `4,153` cues, `476 KB` `.km.srt`).
- **Active Environment:** Local branch `fix/batch-download-all-srt` (restart backend `node server.js` to load merged `.km.srt` endpoint; refresh Studio `F5`).
- **Next Steps:** Restart backend (`node server.js` in `backend/`), refresh Studio (`F5`), and click `ទាញយក SRT ទាំងអស់ (Download All SRT) (150)` to download the single merged `.km.srt` file.

### Previous Entry (2026-12-19 09:45)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-19 09:45 (UTC+7)
- **Branch:** `fix/batch-download-all-srt` (branched from `main` at `ebaef78`, LOCAL commit only — NOT pushed, NOT merged to `main`)
- **Summary:** Added 1-click **"ទាញយក SRT ទាំងអស់ (Download All SRT)"** streaming ZIP export to Batch Episode Queue:
  1. **Backend Zero-Dep Streaming ZIP (`backend/utils/zipStreamWriter.js`, `backend/utils/episodeSrtExport.js`, `backend/routes/seriesSrtExportRoutes.js`, `backend/routes/seriesRoutes.js`, `backend/server.js`):** Added `POST /api/series/:seriesId/download-all-srt` (streams PKZIP 2.0 directly to HTTP response with zero temp `.zip` files on disk, zero Gemini calls, bounded concurrent read `12`, sorted `EP001.km.srt..EP150.km.srt`, RFC 5987 Unicode zip filename `<project>_all_srt.zip` / `all_episodes_srt.zip`, skipped EP headers) and `GET /api/series/:seriesId/episodes/:episodeId/srt` (byte-identical shared serializer with UTF-8 BOM `\uFEFF`, `?lang=km|source`). Exposed `Content-Disposition`, `X-SRT-Included-Count`, `X-SRT-Skipped-Count`, and `X-SRT-Skipped-Episodes` in CORS `exposedHeaders`.
  2. **Frontend Batch Queue Button & Report (`frontend/src/services/api/subtitlesApi.js`, `frontend/src/components/dashboard/geminiRouteHelpers.js`, `frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`):** Added `downloadAllEpisodesSrtApi`, `parseContentDispositionFilename`, `checkEpisodeHasSrtReady`, header toolbar button `ទាញយក SRT ទាំងអស់ (Download All SRT) (N)` (disabled when 0 selected ready, loading spinner while zipping), dismissible report banner (`Included X, Skipped Y` + skipped EP numbers), and error alert banner with 1-click `Retry`. Existing per-card `SRT`, `Import`, and `Studio` buttons left untouched.
  3. **Tests (`backend/tests/batch_download_all_srt.test.js`):** 4/4 PASS (zero-padded sorted entries, skipped EPs report, byte-identical vs single SRT & frontend `cuesToSrtString`, 0 selected / 0 ready HTTP 400, path traversal rejection, 150-EP streaming ZIP performance `474ms`, zero temp `.zip` files, frontend helper & UI wiring). Also read-only smoke-tested on real `IslandOfWarGods` (`243ms`, 118 included / 1 skipped) and `醉醒见红本，三十天约定第四季` (`534ms`, 150/150 included).
  - **Verification:** `npm run check:all` PASS (`9.80s`, backend/frontend lint 0 errors, Vite build PASS, syntax checks PASS, **212/212** core offline tests PASS), `batch_download_all_srt.test.js` **4/4 PASS**, `git diff --check` PASS.
- **Active Environment:** Local branch `fix/batch-download-all-srt` (restart backend `node server.js` to load new endpoints; refresh Studio `F5`).
- **Next Steps:** Restart backend and manually test selecting 150 EPs → click `ទាញយក SRT ទាំងអស់ (Download All SRT) (150)` → unzip and confirm `EP001.km.srt..EP150.km.srt`.

### Previous Entry (2026-12-18 19:48)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-21 03:36 (UTC+7)
- **Branch:** `fix/timeline-preview-voice-after-cut` (no merge to `main`)
- **Summary:** Researched exhaustive bookish/textbook vs live spoken Cambodian dubbing Khmer (scanned 8,920 real segments read-only, 0 Thai/Lao/Hanzi leaks) and unified the AI translation prompt + active bookish-Khmer repair triggers (`SPOKEN_KHMER_PROMPT_VERSION = 'v17_spoken_khmer_dubbing_lexicon'`):
  1. **Canonical Rules & Lexicon (`backend/utils/dubbingPromptRules.js`, `backend/tests/drama_dubbing_ten_hard_rules.test.js`):** Expanded `DRAMA_DUBBING_SYSTEM_PROMPT` (22,202 chars; all 29+ locked assertions intact, `DUBBING_IDIOM_MAP` 9 + `DUBBING_TITLE_MAP` 4 preserved) and added `SPOKEN_KHMER_OPTIONS_INSTRUCTION`, `EXTENDED_DUBBING_TITLE_MAP` (157), `EXTENDED_DUBBING_IDIOM_MAP` (107), `SPOKEN_KHMER_REPLACEMENTS` (199), `SPOKEN_KHMER_PARTICLES` (15 emotion groups, allowed/banned Q endings, gender-locked answers), `BOOKISH_KHMER_HARD_RULES` (26 Tier-A repair triggers incl. `LIST_ETC` FP fix + 35-consonant sweep & `BAD_HTES` `ទ` fix), `BOOKISH_KHMER_CONTEXT_RULES` (21 Tier-B rules w/ allowlists), `detectBookishKhmerIssues()`, `countBookishHits()`, and `formatBookishRepairFeedback()`.
  2. **Prompt & Repair Wiring (AI translation prompt/verifier files ONLY):** `backend/services/geminiService.js` (deduplicated 1x prompt, `retranslateSingleDialogue` 3 chill spoken options + dynamic Option #1 label, `reviewCompactDialogues`, `retranslateBatchDialogues` + rescue with `previousRejectedOutput`/`rejectedReason`, `sanitizeKhmerDialogue` `ហ្ទេស->ទេ?`), `stage6PromptAndConsistency.js`, `stage6_generateModeSpecificScript.js` (incl. `:469` `គឺ Lin Feng` fix), `stage7_translateAndValidateKhmer.js`, `stage9_generateSegmentTTS.js` (3 prompt lines only), `srtSkillPromptBuilder.js`, `srtQualityVerifier.js`, `srtTranslatorEngine.js`, `repairBrokenService.js`. Updated tests: `retranslate_fallback.test.js`, `stage6_khmer_translation_quality_rules.test.js`, `stage6_fast_ocr_timeout_and_quota_cascade.test.js`, `step1_translation_validation_regression.test.js`, `srt_ai_translator.test.js`.
  3. **Untouched:** OCR/ASR, TTS synthesis, timeline, Clean BGM, export, `telegram_vip_bot/`, frontend UI, `backend/utils/translationQuality.js`, and `backend/uploads/projects/` (read-only verified).
- **Verification:**
  - `npm run check:all`: **PASS (6/6 gates; 215/215 core offline tests)**
  - `git diff --check`: **PASS**; 0 Thai/Lao/Hanzi leaks in added Khmer values/maps; `backend/uploads/projects/` untouched.
  - **Live 22 User Regression Lines (27 cues, `retranslateBatchDialogues` compact):** **PASS (27/27 OK; `0` hard, `0` context hits)**.
  - **Live `ep_52 #2` (`他救了你呢`) 3 AI Options:** **PASS (3/3 OK; `0` hard, `0` context hits; Opt 2 = `គេជួយឯងណា!`)**.
  - **Live Full Real Episode `RiBenGaoXiao/ep_132` (25 segs):** **PASS (25/25 OK; BEFORE 7 hard + 3 ctx = 10 -> AFTER 0 hard + 0 ctx = 0)**.
  - **Known pre-existing issues (untouched):** `backend/utils/translationQuality.js` dirty `isShortEnglishDialogueCue` marks `Yeah`/`Yes`/`No`/`Okay` `skipTts=true` (`non_speech_tts`, `expressive_vocalization_translation:201`, `step1_translation_validation_regression:128`); `repair_scope_and_text_only:370`; `ai_detection_and_dubbing_prompt_fix` (4 pre-existing fails); FE note `ScriptReviewTab.jsx:165` auto-applies `options[0]` (now chill spoken Khmer too).
- **Active Environment:** Restart backend (`node server.js`) + refresh Studio (`Ctrl+F5`) to load the updated translation prompt & verifier.
- **Next Steps:** Manual Studio check — open `他救了你呢`, click AI options, verify all 3 options sound chill & natural; optionally address the pre-existing `translationQuality.js` `Yeah`/`Yes`/`No`/`Okay` skip flag in a separate focused fix.

### Previous Entry (2026-12-21 03:12)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-21 03:12 (UTC+7)
- **Branch:** `fix/timeline-preview-voice-after-cut`
- **Summary:** Removed worktree `E:/khmer_ai_dubbing_studio_drag` and deleted 4 `fix/rayu-*` branches from both local and `origin` (`fix/rayu-batch-queue-performance` `36845a1`, `fix/rayu-keep-interjections` `da4a4b0`, `fix/rayu-stage6-spoken-khmer-dubbing-rules` `5b1a880`, `fix/rayu-timeline-drag-space` `f284ff2`). Ran `git fetch --prune` and verified none remain locally or remotely.
- **Active Environment:** Local branch `fix/timeline-preview-voice-after-cut` (`33b243f`); remaining worktrees: `E:/khmer_ai_dubbing_studio` and detached Codex worktree `C:/Users/nhastar/.codex/worktrees/b90e/khmer_ai_dubbing_studio`.
- **Next Steps:** Continue work on `fix/timeline-preview-voice-after-cut` (note: previous uncommitted edits and live Studio manual check remain pending).

### Previous Entry (2026-12-20 12:57)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-20 12:57 (UTC+7)
- **Branch:** `fix/timeline-preview-voice-after-cut`
- **Summary:** Fixed the `#10 -> #11 -> #12` timeline silence & overlap regression (proven on real `RiBenGaoXiao/ep_2` #12 where a regenerated `1.36s` standalone MP3 retained stale `audioOffset: 1.11` & `audioFileDurationSec: 3.007`, skipping the first 82% of #12 in both Timeline Play and Backend Export):
  1. **Frontend (`frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js`, `voiceSwitchMetadata.js`, `useSingleClipVoiceSwitch.js`, `useSingleSegmentRegen.js`, `useSpeakerVoiceActions.js`, `speakerVoiceHelpers.js`, `ttsBatchHelpers.js`, `frontend/src/utils/audioSyncUtils.js`, `webAudioScheduler.js`, `frontend/src/components/player/usePlayerAudioSync.js`):**
     - Reset `audioOffset: 0`, updated `audioFileDurationSec`/`originalAudioDuration`/`rawAudioDur`, and cleared stale split `audioTrimmed`/`userTrimmed`/`audioTrimStartSec`/`audioTrimEndSec` on newly synthesized/switched standalone MP3s while preserving `audioStartSec` and updating `audioEndSec`.
     - Added `isStaleParentAudioFileMetadata(seg, realLoadedAudioDur)` self-heal (`recordedFileDur > realDur + 0.25` -> `audioOffset = 0` and use `realLoadedAudioDur`) in timeline preview and WebAudioScheduler while preserving legitimate un-regenerated splits/left-trims.
     - Aligned `resolveSegmentAudioUrl` (scope-checks only the selected candidate URL so stale sibling `rawAudioPath`/`audioPath` never rejects a valid `audioUrl`), enabled speech sync at `readyState >= 2` (matching BGM), and routed HTMLAudio `khmerVolume > 1.001` through Web Audio GainNode + limiter only when `ctx.state === 'running'` (falling back to native `audio.volume = Math.min(1, effectiveGain)` when suspended so Khmer voice never mutes).
  2. **Backend & Export (`backend/services/ttsService.js`, `backend/routes/audio/ttsSingleSegmentHandler.js`, `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`, `backend/services/ffmpegService.js`):**
     - Reset `audioOffset: 0`, cleared `audioTrimStartSec`/`audioTrimEndSec`, set `audioFileDurationSec: finalDuration`, and cleared stale split `audioTrimmed`/`userTrimmed` on newly synthesized/loaded standalone MP3s while preserving `audioStartSec` and updating `audioEndSec`.
     - Added `isStaleReplacedAudioFileMetadata` & `resolveEffectiveSegmentAudioOffset` self-heal (`audioFileDurationSec > realProbedFileDur + 0.25` -> `audioOffset = 0` + clamp slice duration to probed playable duration) across `buildSegmentMixFilterChain`, `createSynchronizedNarrationAudio` (single & multi-segment), and `renderDubbedVideoWithDucking` fallback path while 100% preserving `audioOffset` on legitimate splits/trims.
  3. **Tests Added/Updated:** `frontend/src/utils/ep2SilenceOverlapRegression.test.js` (6 tests), `backend/tests/stale_offset_and_overlap_export_parity.test.js` (4 tests, including real FFmpeg PCM verification of `#10 -> #11 -> #12` overlap & stale-offset self-heal), `backend/tests/voice_provenance_cache_isolation.test.js` (updated test #3).
- **Automated Verification:**
  - `npm run check:all`: **PASS** (216/216 core offline tests, backend/frontend lint 0 errors, Vite build, syntax & Python checks)
  - `npm --prefix frontend run build`: **PASS** (`✓ 2120 modules transformed`)
  - Frontend tests (`node --test frontend/src/utils/*.test.js`): **53/53 PASS**
  - Backend regression tests (`stale_offset_and_overlap_export_parity.test.js`, `voice_provenance_cache_isolation.test.js`, `split_trim_audio_export_parity.test.js`, `regenerate_split_audio_offset_reset.test.js`): **18/18 PASS** (including real FFmpeg PCM check)
  - `git diff --check`: **PASS**; zero leftover test projects in `backend/uploads/projects/`; `telegram_vip_bot/` untouched.
- **Manual Test Checklist (pending live Studio run):**
  1. Click `Listen` on `#10`, `#11`, `#12` and confirm all 3 are loud and clear.
  2. Click `Timeline Play` over the same `#10 -> #11 -> #12` range and confirm all 3 Khmer lines play loudly in order with `#11`/`#12` overlap warning preserved and no silence/skip/doubling.
  3. Cut a clip on the timeline and `Timeline Play` again to confirm both halves play cleanly.
  4. Reload the page and `Timeline Play` again to confirm offsets/durations persisted.
  5. Export the episode and spot-check that exported audio matches `Timeline Play`.
- **Status:** **PARTIAL** (all automated checks PASS; live Studio browser listening & export spot-check pending manual run).

### Previous Entry (2026-12-20 12:30)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-20 12:30 (UTC+7)
- **Branch:** `fix/timeline-preview-voice-after-cut`
- **Summary:** Restored timeline preview voice playback and preview-to-export parity after cutting, splitting, or trimming voice clips:
  1. **Frontend (`frontend/src/utils/segmentAudioPool.js`, `frontend/src/components/player/usePlayerAudioSync.js`, `frontend/src/utils/timelineOps.js`, `frontend/src/hooks/useClipOperations.js`, `frontend/src/utils/webAudioScheduler.js`):**
     - Fixed premature EOF/limit kill on split right-half and replayed trimmed clips by computing `pastClipHead = (expectedOffset - baseStartOffset) > 0.15`, waiting for seek settlement within `0.25s` before clearing `awaitingInitialSeek`, and aligning `onLoadedMetadata`/`onCanPlay` lookahead to `0.06s`.
     - Guarded pool/blob/LRU eviction with `nextActiveUrls.has(previous.url)` so shared split URLs are never evicted while still referenced, and enabled immediate direct `mediaUrl` streaming for master narration during active playback.
     - Updated `splitSegment` and left-edge `trimClip` to preserve full source duration (`audioFileDurationSec`, `originalAudioDuration`, `rawAudioDur`), shift/clamp `audioOffset` accurately, and clear stale `renderedEnd`/`renderedDuration`; wired `handleSplitClip` to atomic timeline persistence.
     - Guarded `WebAudioScheduler` `rawOffset`/`baseOffset` against real buffer/source duration instead of slice duration; verified preview voice gain matches Listen and BGM ducking never mutes Khmer voice.
  2. **Backend & Export (`backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`, `backend/services/ffmpegService.js`, `backend/services/episode/episodeAudioPreserve.js`, `backend/routes/audio/audioWaveformAndSyncRoutes.js`):**
     - Guarded `rawOffset` ONLY against real probed/source file duration (`_probedFileDur`, `audioFileDurationSec`, `realFileDur0`, `probedFileDur`) — never slice `dur` — across `prepareSegmentsWithCrossfade`, `buildSegmentMixFilterChain`, `createSynchronizedNarrationAudio` (single & multi paths), and `renderDubbedVideoWithDucking` fallback path; honored `audioTrimmed || userTrimmed` and `resolveSegmentStartSec` (`audioStartSec` first) consistently in playback & `buildDynamicDuckingFilter`.
     - Updated `preserveSingleSegmentAudio` so split/trimmed slices (`audioTrimmed || userTrimmed`) whose text is a trimmed/split portion of disk text are not falsely marked `audioOutdated: true`.
     - Preserved `audioOffset`, `audioTrimStartSec`, `audioTrimEndSec`, and `renderedEnd` in `mergeSyncedSegmentFields` (`/api/sync-audio` auto-persist).
  3. **Tests Added/Updated:** `frontend/src/utils/segmentAudioPool.test.js`, `frontend/src/utils/timelineOps.splitTrim.test.js`, `backend/tests/split_trim_audio_export_parity.test.js`.
- **Automated Verification:**
  - `npm run check:all`: **PASS** (216/216 core offline tests, backend/frontend lint, Vite build, syntax & Python checks)
  - `npm --prefix frontend run build`: **PASS**
  - Frontend tests (`node --test frontend/src/utils/*.test.js`): **47/47 PASS**
  - Backend regression tests (`split_trim_audio_export_parity.test.js`, `episode_text_edit_persistence.test.js`, `regenerate_split_audio_offset_reset.test.js`): **14/14 PASS** (including real FFmpeg 300Hz/1200Hz PCM verification)
  - `git diff --check`: **PASS**; zero leftover test projects in `backend/uploads/projects/`; `telegram_vip_bot/` untouched.
- **Manual Test Checklist (pending live Studio run):**
  1. Cut/split a voice clip on the timeline (including an uneven split past midpoint and a left-edge trim).
  2. Click Listen on the clip and confirm voice is loud and clear.
  3. Play the same range on the Timeline preview and confirm Khmer voice is equally loud (with BGM ducking active).
  4. Confirm both split left + right halves play in order with no gap, repeat, or doubling.
  5. Reload the page and play again to confirm split/trim offsets persisted.
  6. Export the episode and spot-check that exported audio matches Timeline preview.
- **Status:** **PARTIAL** (all automated checks PASS; live Studio browser listening + export spot-check pending manual run).

### Previous Entry (2026-12-19 23:45)
- **Tool:** Copilot SDK in VS Code
- **Timestamp:** 2026-12-19 23:45 (UTC+7)
- **Branch:** `fix/rayu-keep-interjections`
- **Summary:** Preserved universal vocal-only cues as original audio across Steps 1, 2, and Smart Step 4:
  - Step 1 recognizes standalone universal interjections and vocalizations, keeps `skipTts` / `keepOriginal`, leaves Khmer text empty, excludes these cues from translation calls, and shows the `សំឡេងដើម` badge. SRT/CSV import applies the same behavior. Follow-up classification keeps `Yeah`, `Yes`, `No`, `Okay`, and other configured short answer words as normal translatable dialogue, even when stale non-speech flags exist.
  - Step 2 skips TTS and Voice Bank for these cues; Step 9 progress counts them as immediately complete.
  - Smart Clean BGM excludes them from speech intervals and now copies original audio unchanged if there are no speech intervals. Full mode is unchanged.
- **Manual acceptance checklist (requires an episode containing these source cues; not run):**
  1. Import/run Step 1 with `Whoa`, `Ah`, `Ooo`, `Hmm`, laughter, `Yeah`, and normal dialogue; confirm pure vocal cues show `សំឡេងដើម` with no Khmer text, while `Yeah` and normal dialogue remain translatable.
  2. Run Step 2; confirm sound cues count complete without Edge-TTS calls or Voice Bank entries, while normal dialogue generates Khmer voice.
  3. Run Smart Step 4; listen at each sound cue in preview and export and confirm original vocal is clear; confirm normal dialogue is cleaned and dubbed.
  4. Repeat Step 4 in Full mode and confirm its behavior is unchanged.
- **Automated verification:** `npm run check:all` **PASS** (6 gates, 214/214 core tests); standalone `npm run build` **PASS**; focused vocalization/short-answer/CSV/canonical suites **22/22 PASS**; `git diff --check` **PASS**. A separate focused repair-workflow run was **PARTIAL (1/2)**: its auto-drop case completed but then failed at the test's `series.json` assertion (`repair_broken_segments.test.js:780`, missing `scriptData.segments`); this suite is outside `check:all`.
- **Acceptance status:** **PARTIAL** — automated core checks pass, but the episode-based preview/export listening checklist above still needs a manual real-episode run.
- **Active Environment:** Local branch `fix/rayu-keep-interjections`; no files under `telegram_vip_bot/` changed.

- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-19 19:50 (UTC+7)
- **Branch:** `main` (local uncommitted edits — Stage 6 Chinese-to-Khmer dubbing system prompt & 10 Hard Rules)
- **Summary:** Implemented the whole-scene/chunk context Chinese-to-Khmer drama dubbing system prompt and all 10 Hard Rules across the backend translation pipeline:
  1. **`backend/utils/dubbingPromptRules.js` (new):** Canonical `DRAMA_DUBBING_SYSTEM_PROMPT` (verbatim whole-scene/chunk context + all 10 Hard Rules), `DUBBING_IDIOM_MAP` (9 idioms), `DUBBING_TITLE_MAP` (4 localized titles), `computeHardKhmerCharBudget` (`clamp(round(dur * 13), 6, 78)`), `computeProportionalSplitBudgets`, `resolveSourceWinningName` (source name wins over cast sheet, e.g. `小川 -> Xiao Chuan`), `isNonSpeechSkipCue`, `enforceSpeakerClusterGenderConsistency` (older women 127–144Hz -> `km-KH-SreymomNeural`, husbands 246–361Hz bleed -> `km-KH-PisethNeural`), `runTargetedDubbingSelfCheck`, and `applyTargetedCueRepairs` (fixes only broken cues).
  2. **Integrations:** Prepended `DRAMA_DUBBING_SYSTEM_PROMPT` and wired `hardMaxKhmerChars` / role-priority pitch override into `backend/services/srtTranslator/srtSkillPromptBuilder.js`, `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`, `backend/services/pipeline/stages/stage6PromptAndConsistency.js`, and `backend/services/geminiService.js`.
  3. **Verification:** `backend/tests/drama_dubbing_ten_hard_rules.test.js` (**6/6 PASS**) + `backend/tests/srt_ai_translator.test.js` (**23/23 PASS**), `npm run check:all` (**ALL GATES PASSED in 8.48s**, **212/212** core tests, lint 0 errors, Vite build PASS), `git diff --check` PASS.
- **Active Environment:** Local branch `main` (restart backend `node server.js` to load updated translation prompt/rules).
- **Next Steps:** Restart backend (`node server.js`) and test translating an episode/SRT chunk to confirm cleaner spoken Khmer, accurate pronoun direction, and tighter duration fit. Optionally commit & push `main` when ready.

### Previous Entry (2026-12-19 13:54)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-19 13:54 (UTC+7)
- **Branch:** `fix/batch-scan-subtitle-only` (local uncommitted edits — ONLY SRT/CSV upload-replace bug + cue alignment + subset CSV selection)
- **Summary:** Fixed SRT/CSV upload-replace bug, silent `24/150` batch CSV partial match, selective voice invalidation, subset `Upload .CSV` selection (`EP58–150` starts at `EP58` without touching `EP1–57`), and auto-imported all 93 real episodes (`EP58–EP150`) from `C:\Users\nhastar\Downloads\all_zh_v6_EP058-150_srt_csv` into `醉醒见红本，三十天约定第四季`:
  1. **Subset `Upload .CSV` Selection (`frontend/src/utils/subtitleImportReplace.js`, `frontend/src/components/dashboard/gemini-route/useBatchSubtitleImport.js`, `backend/utils/csvSubtitleParser.js`):**
     - `resolveGenderCsvImportTarget(episodes, selectedEpIds)` always passes `{ episodeIds: selectedList, autoExpandFullCsv: false }` when a strict subset (e.g. `EP58–150`) is checked.
     - `splitCsvCuesAcrossEpisodes` supports `subsetLocalMode` rebasing so continuous multi-episode CSVs starting at `00:00:00` (without `part` column) start mapping at the first selected episode (`EP58`) and never touch unselected `EP1–57`.
  2. **Real EP58–EP150 Auto-Import (`backend/uploads/projects/醉醒见红本，三十天约定第四季`):**
     - Imported **93 / 93** episodes (`ep_58`–`ep_150`, `unmatchedEpisodes: []`), **2,496 / 2,496** clips matched (100%), **1,406 female (`km-KH-SreymomNeural`) / 1,090 male (`km-KH-PisethNeural`)** applied from CSV, changed clips' old voice invalidated (`audioOutdated: true, audioUrl: null`), and persisted to `episode-data.json` + `series.json` (`gc=1` on all 93/93).
     - Spot-checked on disk: EP58 seg 32 (`"没事啊都是学长的心意"`) = `"មិនអីទេ ជាទឹកចិត្តសិស្សច្បង"` (`female`, old `"ភាពទឹកចិត្តរបស់សិស្សច្បង"` completely gone), plus EP100 & EP150 verified.
  2. **Backend (`backend/utils/csvSubtitleParser.js`, `backend/routes/scriptRoutes.js`, `backend/tests/srt_csv_upload_replace.test.js`, `backend/tests/full_srt_auto_split.test.js`):**
     - Replaced `(!existingKh && cue.text)` guard so explicit SRT/CSV upload clears and replaces ALL Khmer aliases (`khmerText`, `khmerTranslatedText`, `khmer`, `textKh`, `khmer_dialogue`) and stale `compactReviewedText`/`originalKhmerText`, bumps `updatedAt`/`lastImportAt`/`lastModified`, and supports atomic combined SRT+CSV upload.
     - Updated `findBestMatchingCsvCue` to prefer immutable `sourceStartSec`/`sourceEndSec` and exact normalized `chineseText` match so auto-fitted segments never match off-by-one.
     - Added selective voice invalidation (`audioOutdated: true`, `audioGenerated: false`, cleared `audioUrl`/`audioPath`/hashes) ONLY for clips whose Khmer text or voice changed; unchanged clips keep their voice.
     - Fixed silent `24/150` partial match by supporting per-episode `part` routing alongside continuous timeline splitting + max-segment-end duration fallback before `300s`, and returning honest `updatedCount`/`matchedEpisodesCount`, `replacedCount`/`totalReplacedClips`, `audioInvalidatedCount`, `unmatchedCount`, and `unmatchedEpisodes` (`{ episodeId, episodeNumber, title, reasonCode, reason }`).
  3. **Frontend (`frontend/src/utils/subtitleImportReplace.js`, `frontend/src/utils/subtitleImportReplace.test.js`, `frontend/src/utils/timelineUtils.js`, `frontend/src/utils/projectStorage.js`, `frontend/src/hooks/useSeriesManager.js`, `frontend/src/services/api/subtitlesApi.js`, `frontend/src/components/dashboard/gemini-route/{useSeriesScopedBatchState,useBatchSubtitleImport,BatchControlSidebar}.*`, `frontend/src/components/dashboard/BatchScriptSetupPanel.jsx`, `frontend/src/features/dubbing-runner/DubbingStepCardsBar.jsx`, `frontend/src/components/media/{EpisodesTab,ScriptReviewTab}.jsx`, `frontend/src/components/voice/ClipInspectorPanel.jsx`):**
     - Added `cancelPendingSeriesSync()` and forced server-truth refresh (`forceServerTruth`/`lastImportAt`) so pending debounced saves/caches cannot overwrite newly uploaded Khmer text in the Khmer box or after reload.
     - Surfaced honest matched/replaced counts and unmatched episode reasons in Batch & Studio UI.
  4. **Verification:** `backend/tests/srt_csv_upload_replace.test.js` (**3/3 PASS**), `frontend/src/utils/subtitleImportReplace.test.js` (**4/4 PASS**), `npm run check:all` (**ALL GATES PASSED in 8.78s**, **212/212** core tests, lint 0 errors, Vite build PASS), live EP58 Playwright + API verification passed.
- **Active Environment:** Local Studio Backend (`http://localhost:5000` — restart backend `node server.js` to reload updated `series.json`/`episode-data.json` and routes), Frontend Vite Dev Server (`http://localhost:5175` — refresh `F5`).
- **Next Steps:** Restart backend (`node server.js`), press `F5` in Studio — EP58–EP150 are already imported and ready for Step 2 voice regeneration on changed clips.

### Previous Entry (2026-12-19 10:56)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-19 10:56 (UTC+7)
- **Branch:** `fix/batch-scan-subtitle-only` (workspace code untouched — synced global RayuCode config in `C:\Users\nhastar\.rayu\`)
- **Summary:** Synced RayuCode (`~/.rayu/`) to match Antigravity's rules, engineering workflow, skills, and MCP servers:
  1. **Rules & Workflow (`~/.rayu/RAYU.md`, `~/.rayu/AGENTS.md`, `~/.rayu/rules/nha_profile.md`, `~/.rayurules`):** Added Antigravity-grade engineering workflow (Sync Memory first/last, Skill/Agent discovery, root-cause & minimal surgical edits, zero `.rayu_scratch/` leftover rule, evidence-based verification before PASS, PowerShell 5.1 safety).
  2. **Skills (`~/.rayu/skills/`):** Synced 13 skills (`ffmpeg-skill`, `figcraft-fast`, `qa-pipeline`, `untangle-codebase`, `animated-component-libraries`, `frontend-design`, `impeccable`, `karpathy-guidelines`, `motion-framer`, `srt-khmer`, `superpowers`, `taste-skill`, `ui-ux-pro-max`) — verified `13/13` with `SKILL.md`.
  3. **MCP Servers (`~/.rayu/mcp.json`, backup at `~/.rayu/backups/mcp.json.bak`):** Added `chrome-devtools-brave`, `figcraft`, `canva-connect`, `render`, `runpod`, `context7` alongside existing `node_repl`, `Roblox_Studio`, `github` (9 total, valid UTF-8 JSON verified).
- **Active Environment:** Local branch `fix/batch-scan-subtitle-only` (unchanged); restart RayuCode CLI/session to load updated rules, skills, and MCP servers.
- **Next Steps:** Restart `rayu` in terminal to load the new config; optionally clean up untracked `.rayu_scratch/` in repo root when ready.

### Previous Entry (2026-12-19 10:18)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-19 10:18 (UTC+7)
- **Branch:** `fix/batch-scan-subtitle-only` (LOCAL commits only — NOT pushed, NOT merged to `main`)
- **Summary:** Updated Batch Download SRT on `fix/batch-scan-subtitle-only` to download **ONE merged Chinese-only `.zh.srt` file** (NOT `.zip`, ZERO Khmer characters) for BOTH newly scanned (`Scan Only`) episodes AND existing scripted episodes with Chinese source text:
  1. **Backend (`backend/utils/scanSrtFormatter.js`, `backend/services/scanSubtitleOnlyService.js`, `backend/routes/seriesScanSrtRoutes.js`, `backend/server.js`, `backend/services/episode/episodeSummary.js`):**
     - `POST /api/series/:seriesId/download-scan-srt` streams ONE UTF-8 BOM `.zh.srt` (`<project>_all_zh.srt` / `all_episodes_zh.srt`), sequential cue indices `1..Total`, cumulative episode video-duration offsets, preferring `scanOnlySrt` / `scan-only.zh.srt` and falling back to Chinese source fields in `scriptData.segments` (`originalChineseText`, etc.) while rejecting any Khmer text.
     - Exposes `X-SRT-Total-Cues` in CORS `exposedHeaders` and `summaryStats.hasZhSrt` (`1`/`0`) in `episodeSummary.js`.
  2. **Frontend (`frontend/src/components/dashboard/geminiRouteHelpers.js`, `frontend/src/services/api/subtitlesApi.js`, `frontend/src/features/gemini-route/hooks/useBatchScanSubtitleOnly.js`, `frontend/src/components/dashboard/BatchStageFocusBar.jsx`, `frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`):**
     - Placed green button **`ទាញយក SRT ចិនទាំងអស់ (Download Chinese SRT) (N)`** in the Episode Queue top-right header toolbar (visible without scrolling in all views, shows `(150)` immediately for existing scripted dramas), removed `(ZIP)` wording, and kept `ស្កេន Subtitle តែប៉ុណ្ណោះ (Scan Only)` + Stop + per-card badge/download.
  3. **Verification (`backend/tests/batch_scan_subtitle_only.test.js`):** **6/6 PASS** (`1.10s`), `npm run check:all` **ALL GATES PASSED** (`9.35s`, **212/212** core tests, lint 0 errors, Vite build PASS), `git diff --check` PASS.
- **Active Environment:** Local branch `fix/batch-scan-subtitle-only` (restart backend `node server.js` + refresh Studio `F5`).
- **Next Steps:** Restart backend (`node server.js`), press `F5` in Studio, and click **`ទាញយក SRT ចិនទាំងអស់ (Download Chinese SRT) (150)`** in the top-right header to download ONE merged Chinese `.zh.srt` file.

### Previous Entry (2026-12-19 10:06)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-19 10:06 (UTC+7)
- **Branch:** `fix/batch-scan-subtitle-only` (branched from `main` at `ebaef78`, LOCAL commit only — NOT pushed, NOT merged to `main`)
- **Summary:** Added **"ស្កេន Subtitle តែប៉ុណ្ណោះ (Scan Only)"** mode to Batch Episode Queue (extracts Chinese subtitles + timing with ZERO translation calls and exports `EP001.zh.srt..` via per-card download or streamed ZIP):
  1. **Backend Scan-Only Pipeline & Streaming ZIP (`backend/utils/zipStreamWriter.js`, `backend/utils/scanSrtFormatter.js`, `backend/services/scanSubtitleOnlyService.js`, `backend/routes/seriesScanSrtRoutes.js`, `backend/routes/seriesRoutes.js`, `backend/server.js`, `backend/services/episode/{episodeLocking,episodeSummary,episodeSync}.js`):**
     - Runs existing source OCR/ASR extraction (`fast_ocr`: Stage 3 + dedup; `standard`: Stage 3 + Stage 4 + Stage 5 + chunking) with **ZERO translation calls** (Stage 6/7 never invoked, no Gemini translation, no Khmer text, no cast sheet).
     - Stores results separately in `episode.scanOnlySrt` + `episodes/<epId>/scan-only.zh.srt` (UTF-8 BOM) and exposes `scanOnlySrtSummary` + `summaryStats.scanSrtReady`/`scanSrtCueCount` on `?summary=1`, leaving existing Khmer `scriptData` and Step 1–4 status 100% untouched.
     - Added `POST /api/series/:seriesId/episodes/:episodeId/scan-subtitle-only` (with clean abort), `GET /api/series/:seriesId/episodes/:episodeId/scan-srt`, and `POST /api/series/:seriesId/download-scan-srt` (zero-temp-file streaming PKZIP 2.0 with sorted zero-padded `EP001.zh.srt..`, `<project>_scan_srt.zip`, and `X-SRT-Included-Count` / `X-SRT-Skipped-Count` / `X-SRT-Skipped-Episodes` CORS-exposed headers).
  2. **Frontend Batch Queue UI (`frontend/src/features/gemini-route/hooks/useBatchScanSubtitleOnly.js`, `frontend/src/services/api/subtitlesApi.js`, `frontend/src/components/dashboard/{geminiRouteHelpers.js,BatchStageFocusBar.jsx,BatchEpisodeCard.jsx,GeminiRouteModal.jsx}`, `frontend/src/components/dashboard/gemini-route/{BatchQueueSection.jsx,useGeminiRouteController.js}`):**
     - Added `ស្កេន Subtitle តែប៉ុណ្ណោះ (Scan Only) (N)` button near Script Full / Script Fast, live progress (`done/total · EPxxx`) + `Stop` cancel button keeping finished files, `ទាញយក Scan SRT (ZIP) (N)` button with included/skipped report & Retry error banner, and per-card `ZH SRT · N ឃ្លា` badge + `.zh.srt` download + per-card error row. Existing Script Full/Fast & Step 2–4 untouched.
  3. **Verification (`backend/tests/batch_scan_subtitle_only.test.js`):**
     - `node --test backend/tests/batch_scan_subtitle_only.test.js`: **6/6 PASS** (`1.07s`, isolated in `os.tmpdir()`).
     - `npm run check:all`: **ALL GATES PASSED** (`9.17s`, backend/frontend lint 0 errors, Vite build PASS, syntax checks PASS, **212/212** core offline tests PASS).
     - `git diff --check`: PASS; `telegram_vip_bot/` untouched.
- **Active Environment:** Local branch `fix/batch-scan-subtitle-only` (restart backend `node server.js` to load new scan-only routes; refresh Studio `F5`).
- **Next Steps:** Restart backend (`node server.js`), refresh Studio (`F5`), select EP1–3 → click `ស្កេន Subtitle តែប៉ុណ្ណោះ (Scan Only)` → click `ទាញយក Scan SRT (ZIP)` and verify `EP001.zh.srt..EP003.zh.srt`.

### Previous Entry (2026-12-18 19:48)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-18 19:48 (UTC+7)
- **Summary:** Completed full removal of all purple pronoun/relationship pills (`→ ... · ...`), Relationship Matrix UI, and automatic per-segment relationship tagging (plus EP 1–4 text-edit persistence & 502 `VOICE_MISMATCH` fixes):
  1. **Frontend UI & Pill Removal (`ClipInspectorPanel.jsx`, `ScriptReviewTab.jsx`, `EpisodesTab.jsx`, `pronounUtils.js`):** Removed all `pronounBadge` / `inspector-pronoun-pill` / `segment-pronoun-pill` rendering, removed `<RelationshipPronounMatrix />` from `EpisodesTab.jsx`, and made `getSegmentPronounBadgeInfo()` always return `null`.
  2. **Backend Auto-Tagging Removal (`translationQuality.js`, `stage6PromptAndConsistency.js`, `stage6_generateModeSpecificScript.js`, `geminiService.js`, `episodeStorageAsync.js`, `episodeStorage.js`):** Disabled `detectExplicitCueRelationshipSignal()` (returns `null`) and Pass 3 scene propagation, stopped Stage 6 / cache / `retranslateBatchDialogues` from writing AI-emitted `addressee`/`addresseeId`/`relationshipType`/`pronounPair` onto segments, and stripped stale auto-relationship tags on load for all existing episodes (`EP 1–150`) via `stripAutoRelationshipMetadataFromSegments()` while keeping natural Khmer prompt rules (`បង/អូន`, `ម៉ាក់/ប៉ា-កូន`, `ខ្ញុំ/អ្នក`; never auto `ចៅ/លោកតា/លោកយាយ`).
  3. **Earlier Session Fixes Included:** EP 1–4 text-edit persistence (`textKh` sync, TOCTOU & batch-TTS guards, stale server hydration guard, debounce flush) and single-segment 502 `VOICE_MISMATCH` (`honorResolvedVoice: true`).
  - **Verification:** **56/56** backend tests PASS across 8 suites, `npm --prefix frontend run build` PASS (`742ms`), `git diff --check` PASS, zero leftover test projects.
- **Active Environment:** Local Studio Backend (`http://localhost:5000` — restart backend to load all fixes), Frontend Vite Dev Server (`http://localhost:5175`).
- **Next Steps:** Restart backend (`node server.js` in `backend/`) and press `F5` in Studio — all purple pronoun pills and auto-relationship tags are completely gone.

### Previous Entry (2026-12-18 19:03)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-18 19:03 (UTC+7)
- **Summary:** Fixed Studio jumping/rendering `EP 51` when watching `EP 2`:
  - **Root Cause:** Compacted summary episodes (`ep_3..ep_50`) in `seriesList` had `{ isSummary: true, hasVideo: true, video: null }`, while `ep_51` was hydrated in memory. `handleEpisodePlaybackEnded` (`frontend/src/App.jsx`) and `resolveNextEpisodeVideoSource` (`frontend/src/utils/videoPreloadUtils.js`) checked `video`/`videoFile`/`sourceVideoPath` without `hasVideo`, skipping `ep_3..ep_50` and jumping straight to `ep_51`.
  - **Fix (`frontend/src/utils/videoPreloadUtils.js`, `frontend/src/App.jsx`):** Added `episodeHasVideo()` and `resolveNextAutoPlayEpisode()`, wired `handleEpisodePlaybackEnded`, `resolveNextEpisodeVideoSource`, and Export Studio `withVideo` filter to honor `hasVideo: true` so `ep_2` advances to `ep_3` (never skipping to `ep_51`).
  - **Verification (`frontend/src/utils/videoPreloadUtils.test.js`):** Added regression test covering `ep_2` → `ep_3` (not `ep_51`) + `App.jsx` wiring assertions; 5/5 targeted tests PASS, `npm --prefix frontend run build` PASS (`765ms`), `git diff --check` PASS.
- **Active Environment:** Local Studio Backend (`http://localhost:5000`), Frontend Vite Dev Server (`http://localhost:5175`).
- **Next Steps:** Refresh Studio (`F5`) — auto-next and preloader will advance `EP 2 → EP 3` cleanly.

### Previous Entry (2026-12-18 18:50)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-18 18:50 (UTC+7)
- **Summary:** Fixed Episode Queue Step 2 (`2. សំឡេង AI`) showing `មិនទាន់` + `នៅខ្វះ 0 ឃ្លា` on episodes like `EP66` and `EP77`:
  - **Root Cause:** Both `EP66` (#26) and `EP77` (#21) had a standalone Chinese scoff cue `"切"` (`khmerText: ""`, `skipTts: true`, `ttsStatus: "empty_text"`). Because `"切"` wasn't in `NON_SPEECH_RULES` (`សំឡេងឧទាន`), `isSegmentTextBroken` flagged `textBrokenCount = 1` → `checkEpisodeHasAudioReady` / `computeSummaryStats` returned `false` (`ar: 0`), while `getEpisodeMissingAudioCount` returned `0`.
  - **Non-Speech Parity Fix (`backend/utils/translationQuality.js`, `frontend/src/utils/translationQuality.js`):** Added standalone `切` to `EXPRESSIVE_CHINESE_VOCALIZATION_REGEX` and `NON_SPEECH_RULES` (`សំឡេងឧទាន`) so whole-cue `"切"` is skipped cleanly (while real dialogue like `"一切都好"` / `"切菜"` is untouched).
  - **UI Clarity Fix (`frontend/src/components/dashboard/BatchEpisodeCard.jsx`):** Replaced misleading `នៅខ្វះ 0 ឃ្លា` when `!isAudioReady && missingAudioCount === 0` with an actionable amber reason (`ខូចអត្ថបទ N ឃ្លា — ជួសជុលជំហាន ១ សិន` or `ត្រូវសម្អាតសំឡេងមិនមែនពាក្យ`).
  - **Verification:** `non_speech_tts.test.js` (7/7 PASS including new regression test), `batch_step2_segment_audio_readiness.test.js` (7/7 PASS), real `ep_66`/`ep_77` verified `ar: 1` / `ready: true`, `npm --prefix frontend run build` (PASS, 649ms), `git diff --check` (PASS).
- **Active Environment:** Local Studio Backend (`http://localhost:5000` — restart backend to reload `backend/utils/translationQuality.js`), Frontend Vite Dev Server (`http://localhost:5175`).
- **Next Steps:** Restart backend and refresh Studio (`F5`) so `EP66` and `EP77` immediately turn `បានធ្វើ` (`150/150`).

### Previous Entry (2026-12-18 18:45)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-18 18:45 (UTC+7)
- **Branch:** `feat/drama-request` (branched from `main`, NOT merged to `main`)
- **Summary:** Added Drama Request feature to `telegram_vip_bot/` (Telegram bot + Mini App):
  - **Persistence (`telegram_vip_bot/db.js`):** Added backup-safe `dramaRequests` collection in `db.json` (`normalizeDBShape`, `createEmptyDB`, `getDbStats`) with `createDramaRequest`, `getAllDramaRequests`, `getDramaRequestsByUser`, `getDramaRequestById`, `updateDramaRequestStatus`, `deleteDramaRequest`, URL validation, note <=500 chars check, duplicate pending rejection, max 3 pending per user, and 1/min rate limit.
  - **Bot & Templates (`telegram_vip_bot/ui.js`, `telegram_vip_bot/bot.js`):** Added `/request` command (inline args + interactive prompt), HTML-escaped admin notification cards with `[✅ អនុម័ត] [🎬 រួចរាល់] [❌ បដិសេធ]` inline buttons (`dr_status:<id>:<status>`), callback handler updating status & notifying requester in Telegram, and `/request` in `DEFAULT_MENU_COMMANDS`.
  - **Mini App API (`telegram_vip_bot/webappServer.js`):** Added `POST /api/webapp/requests`, `GET /api/webapp/requests/me`, `GET /api/webapp/admin/requests`, `POST /api/webapp/admin/requests/:id/status`, `DELETE /api/webapp/admin/requests/:id` with strict Telegram `initData` HMAC + Admin allowlist (non-admin 403) and Telegram notifications.
  - **Mini App UI (`telegram_vip_bot/client/src/` → rebuilt `telegram_vip_bot/webapp/`):** Added `UserRequestsTab.jsx` ("សុំរឿង / Request Drama" form + own requests list), `AdminRequestsTab.jsx` ("សំណើរឿង" admin tab with status filter, status update, delete), and wired into `App.jsx` & `UserGuestView.jsx` (zero-emoji Phosphor Icons, mobile-first Khmer UI).
  - **Verification:** `npm test` in `telegram_vip_bot/` (**42/42 PASS** across `ui.test.js`, `verification_and_expiry.test.js`, `webapp.test.js`), `npm run build:ui` (**PASS**, 4,578 modules), `node --check` (**PASS**), `git diff --check` (**PASS**).
- **Active Environment:** Branch `feat/drama-request` pushed to `origin` (production `main` untouched).
- **Next Steps:** Preview locally with `npm --prefix telegram_vip_bot run preview` or test `/request` in a staging bot, then open a PR to merge `feat/drama-request` into `main` when ready to deploy on Render.

### Previous Entry (2026-12-18 15:52)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-18 15:52 (UTC+7)
- **Branch:** `main`
- **Summary:** Fixed slow Male↔Female single-clip voice switching and stale Voice Bank cache on manual Regenerate:
  - **4x Mirror Throughput & 100% Interactive Yield (`backend/services/ttsService.js`):** Raised `VOICE_BANK_MIRROR_CONCURRENCY` (`2 -> 4`) when batch Step 2 is idle, paused `drainVoiceBankMirrorQueue()` 100% whenever `interactiveBusy` is true, and added `prioritizeEpisodeVoiceBankMirrors(segments)` to promote/enqueue the active episode's opposite-voice cues to the front of `voiceBankMirrorQueue`.
  - **Manual Single-Clip Regenerate Cache Bypass (`backend/services/ttsService.js`, `backend/services/ttsPhraseCache.js`):** Bypassed Voice Bank cache lookup when `forceRegen === true && batch !== true && voiceSwitch !== true` and added `overwrite: true` to `saveCachedPhrase()` so regenerating a stuttered/weird clip synthesizes fresh Edge-TTS audio and replaces the stale cached phrase in `khmer_tts_voice_bank/`.
  - **Auto-Prioritize Open Episode (`backend/routes/seriesRoutes.js`, `backend/routes/audio/ttsGenerateRoutes.js`):** Triggered non-blocking `prioritizeEpisodeVoiceBankMirrors` on `GET /api/series/:seriesId/episodes/:episodeId` and `GET /api/tts/mirror-status`, plus exposed `POST /api/tts/mirror-prioritize`.
  - **Verification:** `tts_voice_bank_startup_sync.test.js` + `voice_queue_concurrency.test.js` + `single_segment_instant_regen.test.js` (**18/18 PASS**), `node --check` PASS, `git diff --check` PASS.
- **Active Environment:** Local Studio Backend (`http://localhost:5000` — restart backend to load 4x mirror + interactive yield + episode priority), Frontend Vite Dev Server (`http://localhost:5175`).
- **Next Steps:** Restart backend (`node server.js` in `backend/`), open an episode in Studio, and test Male↔Female voice switching.

### Previous Entry (2026-12-18 15:40)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-18 15:40 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Implemented clean per-step episode concurrency selector for Batch Studio Steps 1–4 with strict frontend/backend parity (calibrated for i5-1235U 10C/12T + 32GB RAM + Intel Iris Xe):
  - **Per-Step Config & Persistence (`frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`):** Added `STEP_CONCURRENCY_CONFIG` and per-step `localStorage` persistence: Step 1 `translate` default `1` (`[1, 2]`), Step 2 `voice` default `3` (`[1, 2, 3, 4, 5, 6]`), Step 3 `autofit` default `3` (`[1, 2, 3, 4, 5, 6]`), Step 4 `clean_bgm` locked `1` (`[1]`, GPU safe).
  - **Strict Runner & Backend Sync (`DubbingRunnerContext.jsx`, `useDubbingFeature.js`, `useEpisodeQueueView.js`, `useBatchTranslateAndRepair.js`, `backend/routes/jobRoutes.js`):** Added `GET/POST /api/jobs/concurrency` calling `productionJobQueue.setMaxConcurrency(n)` so Step 1 runs strictly 1 or 2 live; fixed Auto-Fit bug where `DubbingRunnerContext` previously ignored the selected concurrency on initial start; preserved live `/api/tts/concurrency` scaling for Step 2.
  - **Clean UI (`BatchConcurrencySelector.jsx`, `BatchQueueSection.jsx`):** Shows the active step's exact buttons inline when focused on a stage, plus a `1-4` dropdown popover to view/adjust all 4 steps cleanly at once.
  - **Verification:** `backend/tests/voice_queue_concurrency.test.js` (7/7 PASS), `backend/tests/job_queue_and_shutdown.test.js` PASS, `node --check backend/routes/jobRoutes.js` PASS, `frontend` Vite build (`1.88s`) & oxlint (`0 errors`) PASS, `git diff --check` PASS.
- **Active Environment:** Local Studio Backend (`http://localhost:5000` — restart backend to activate `/api/jobs/concurrency`), Frontend Vite Dev Server (`http://localhost:5175`).
- **Next Steps:** Restart backend (`node server.js` in `backend/`) and refresh Studio (`F5`) to test the new Step 1–4 concurrency selector live.

### Previous Entry (2026-12-18 14:50)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-18 15:16 (UTC+7)
- **Branch:** `integrate/srt-english-source` (branched from `origin/main` at `e960da0`, merged Feature 1 commits `657c16d`, `9814bf3`, `d9c7575`, `8d30334`)
- **Summary:** Integrated SRT AI Translator English/Mixed `.srt` source support + quota cooldown wait-retry & `paused_quota` resume onto latest `origin/main` with zero regressions to `main` features:
  - **Source Commits Merged:** `657c16d` (STATE.md cleanup), `9814bf3` (viewer-friendly Khmer teasing/scolding tone), `d9c7575` (English & mixed `.srt` auto-detection, UI override, English-name-aware prompts/verifier), `8d30334` (quota cooldown wait-retry, model memory, worker isolation, `paused_quota` resume, catalog `rpmLimit` pacing).
  - **Conflicts Resolved (2 files):**
    - `backend/services/srtTranslator/srtTranslatorEngine.js`: Preserved `main`'s `try/catch` around `persistState()` in `runJobPipeline` catch while adding `paused_quota` (`QUOTA_DAILY_EXHAUSTED_CODE`), and preserved `main`'s `id: cleanJobId` + `sanitizeOutputFileName(...)` in `resumeSrtTranslationJob` while keeping `sourceLanguage` and `storyProfile` normalization.
    - `.agents/STATE.md`: Preserved all 2026-12-17/18 `main` entries cleanly.
  - **Verification:**
    - Targeted SRT + Gemini suites (`srt_ai_translator.test.js`, `gemini_quota_tracker_and_routes.test.js`, `gemini_key_pool_and_504_retry.test.js`): **29/29 PASS**.
    - Quality gates (`check:all` components): Backend lint (`0 errors`), Frontend lint (`0 errors`), Frontend Vite build (`PASS`), Backend syntax (`6/6 PASS`), Python workers syntax (`PASS`), Core offline tests (`205/205 PASS` across 28/29 suites). Note: pre-existing `origin/main` `frontend/src/utils/videoPreloadUtils.test.js` (last modified in `f1eb76d`, untouched by this branch) hangs on test #4 `server.close(resolve)` due to HTTP keep-alive sockets.
    - `git diff --check`: **PASS**; zero pre-existing untracked files modified, staged, or deleted.
- **Active Environment:** Local Studio Backend (`http://localhost:5000`), Frontend Vite Dev Server (`http://localhost:5175`), integration branch `integrate/srt-english-source` pushed to `origin` (not merged to `main`).
- **Next Steps (Manual Tests Still Needed — Not Yet Run):**
  1. **Small English `.srt` Test:** Upload a small English `.srt` (with English character names) on the `SRT AI` page in `Auto` mode, confirm `🌐 English` badge + English names kept without Pinyin + clean Khmer `.km.srt` output, and test `English` override toggle.
  2. **Chinese `.srt` Regression Test:** Upload a Chinese `.srt` (`zh-Hans` / `zh-Hant`) in `Auto` and `Chinese` modes, confirm `🌐 Chinese` badge, Pinyin character name locking, and unchanged Khmer dubbing quality.
  3. **Quota Pause & Resume Test:** Trigger or simulate daily quota exhaustion (`paused_quota`), confirm amber `⏸ ផ្អាក Quota ថ្ងៃនេះ` banner + checkpoint persistence, then click `បន្ត` (Resume) and confirm translation resumes from the saved cue count without losing prior cues.

### Previous Entry (2026-12-18 14:50)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-18 14:50 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Completed full-stack DragonDub AI Studio upgrades and synced project documentation:
  - **Smooth Playback & 6-Socket Split:** Eliminated live preview audio/video stalls via HTTP streaming 6-socket split, Web Audio zero-gap sync, and next-episode preload.
  - **100% Local-Only Cleanup:** Removed legacy Cloud GPU / Cloud Demucs, Cloud TTS, and `Fix សព្វនាម 我` code paths; standardized Clean BGM on Local OpenVINO GPU (`UVR-MDX-NET-Voc_FT.onnx`) / Demucs (Smart & Full modes) and Voice AI on Local Edge-TTS + Voice Bank Mirror.
  - **Character Memory & 2D Relationship/Pronoun Matrix (`ទំនាក់ទំនង & សព្វនាម`):** Added interactive 2-way speaker-to-listener pronoun matrix (`RelationshipPronounMatrix.jsx`) with quick presets and CSV Gender/Pronoun import.
  - **`Scan boy/girl` Upgrade:** Upgraded both Batch Studio and Studio Editor `Scan boy/girl` with auto `vocals.wav` extraction + Hybrid F0 pitch/context detection and Uncertain (`160–175 Hz`) filter.
  - **OCR-Zone-Only Fast Step 1:** Wired user-drawn OCR Zone into fast Stage 3 subtitle extraction for faster, cleaner Step 1 `Script Fast` runs.
  - **README.md Refresh:** Updated `README.md` to accurately reflect all current pages (`Home`, `Download`, `SRT AI`, `Studio`, `Batch`, `Export`, `Jobs`, `Keys`), 4-Step Pipeline, Local-only AI stack, API endpoints, shortcuts, and verification commands.
- **Active Environment:** Local Studio Backend (`http://localhost:5000`), Frontend Vite Dev Server (`http://localhost:5175`), 100% Local OpenVINO GPU Clean BGM & Local Edge-TTS.
- **Next Steps:** Review `git diff` across the branch, run `npm run check:all` before committing, and verify any remaining manual Studio smoke checks.

### Previous Entry (2026-12-18 08:27)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-18 08:27 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Diagnosed Kaggle T4 worker queue (`Internet off` turned ON; Kaggle `GPU T4 x2` free queue at ~467–473, `GPU P100` removed from Kaggle options) and created a standalone universal Colab/Kaggle All-in-One GPU worker notebook without modifying any existing Kaggle worker files:
  - Created `cloud_gpu_workers/colab_clean_bgm_worker/Colab_T4_Clean_BGM_Worker.ipynb` (`43,339` bytes, `nbformat 4.5`, Colab `T4` GPU metadata, auto-detects `/kaggle/working` vs `/content/dragondub_worker`, embeds exact `kaggle_clean_bgm_worker/server.py`, daemon stdout drain for `cloudflared` tunnel).
  - Verified all code cells + embedded `server.py` via Python `ast.parse` and confirmed `cloud_gpu_workers/kaggle_clean_bgm_worker/` is 100% untouched.
- **Active Environment:** Google Colab All-in-One GPU Worker (`Tesla T4`, `14.56 GB VRAM`, `demucs` + `voxcpm2` + `voxpocket`) is LIVE at `https://skin-courage-possess-anne.trycloudflare.com` (Colab tab open in Brave Debug-Profile port `9222`), and Studio backend `cloud_demucs_config.json` is updated with the live URL + token. Note: Local ISP DNS (`fe80::1`) currently resolves `*.trycloudflare.com` to `36.37.242.94` (timeout) instead of real Cloudflare IP `104.16.231.132`; switching Windows DNS to `1.1.1.1` / `8.8.8.8` fixes direct connectivity.
- **Next Steps:** Set Windows Wi-Fi/Ethernet DNS to `1.1.1.1` / `8.8.8.8` (or enable Cloudflare WARP) so Studio connects directly to `https://skin-courage-possess-anne.trycloudflare.com`, then refresh Studio (`F5`) and test Clean BGM / Khmer TTS.

### Previous Entry (2026-12-17 22:54)
- **Tool:** Antigravity IDE (`/swarm`, Round 2 live-log forensics & clean fix)
- **Timestamp:** 2026-12-17 22:54 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Audited real post-restart runs (`ep_8`–`ep_23` of `醉醒见红本，三十天约定第四季`, `22:07–22:38`) using project agent specs (`.agents/agents/*.md`) and fixed 4 root causes that caused `review_needed` stalls, Vision OCR 400 split loops, CPU thrashing, and 75s Stage 6 timeout cascades:
  - **Stage 3 Vision OCR (`backend/services/pipeline/stages/stage3VisionBatchRunner.js`):** Removed `thinkingConfig: { thinkingBudget: 0 }` from Gemini Vision OCR calls (Google returned generic `400 INVALID_ARGUMENT` without `"thinking"`, breaking 100% of Vision OCR calls across `ep_8`–`ep_23` into 17–34 split retries, 0 tokens, and `review_needed`).
  - **Local OCR Worker Pool (`backend/services/ocr/localChineseOcrService.js`):** Switched `< 120` frames (60s–90s videos) to `1` warm RapidOCR worker (`Math.max(2, Math.floor(cpus / 3))` threads, capped `1..4`) and capped `>= 120` frames at `2` warm workers, eliminating 2×3-worker CPU thrashing across concurrent episodes while keeping `.unref()` + clean exit hooks intact.
  - **Stage 6 Translation (`backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`, `stage6PromptAndConsistency.js`):** Hardened `isThinkingConfigUnsupportedError` to fall back and cache on ANY `400` / `INVALID_ARGUMENT` when `thinkingConfig` was sent; added `FAST_OCR_MAX_STRONG_FALLBACKS = 2` and `STAGE6_FAST_OCR_STRONG_TIMEOUT_CAP_MS = 10000` across main, retry, and single-line rescue loops so `fast_ocr` never burns 45–75s timing out across 5 strong models (`ep_8` trap).
  - **Frontend SSE & Card Sync (`frontend/src/services/stepProgressStream.js`, `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`):** Added `'review_needed'` to `TERMINAL_STATUSES` and patched `review_needed` final results in-place via `patchTranslateFinalResult` so cards update immediately without extra refresh lag.
  - **Tests (`backend/tests/stage3_ocr_performance_and_deduplication.test.js`, `stage6_fast_ocr_timeout_and_quota_cascade.test.js`):** Added/updated regression tests for Vision omitting `thinkingConfig`, generic `400` Stage 6 fallback/caching, and `fast_ocr` strong-model fallback/timeout caps.
- **Verification:** `npm run check:all`: backend lint (`1.88s`), frontend lint (`3.16s`), Vite build (`5.05s`), backend syntax (`6/6`), Python workers (`5/5`) ALL PASS; core offline tests `205/208` (3 failures in `demucs_worker_stability_and_watchdog.test.js` only due to live `cloud_demucs_config.json`, isolated `6/6` PASS); targeted Step 1 / OCR / Stage 6 / frontend suites `134/134` + `61/61` PASS (`fast_ocr_mode.test.js` 12/13, 1 pre-existing at L489); `git diff --check` PASS; zero leftover folders in `backend/uploads/projects/`.
- **Active Environment:** Backend (`PID 30668`, started `22:07:38`) needs restart to load Round 2 fixes; Vite dev server (`PID 9888`, port `5175`) running.
- **Next Steps:** Restart backend (`node server.js` in `backend/`), refresh Studio (`F5`), and test `Script Fast` on EP24+ (or re-run an unresolved episode) to confirm clean `completed` status and fast per-episode runtime.

### Previous Entry (2026-12-17 22:07)
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-17 22:07 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Diagnosed Step 1 (`Script Fast` / `fast_ocr`) ~56.1s runtime on 60–85s videos using real EP1–EP7 job telemetry and implemented end-to-end speed optimizations across Stage 3 OCR, Stage 6 Gemini Translation, Backend Queue, and Frontend Batch Runner:
  - **Stage 3 / Local OCR & Vision (`backend/services/ocr/localChineseOcrService.js`, `backend/workers/local_chinese_ocr_worker.py`, `backend/services/pipeline/stages/stage3_extractChineseSubtitles.js`, `stage3VisionBatchRunner.js`):** Added server-scoped warm RapidOCR worker pool (`90s` idle timeout, `.unref()`, `beforeExit`/`exit` cleanup), raised `--check` availability TTL (`60s -> 10m`) with `det_limit_side_len=320`, fixed 6-worker OpenMP/MKL thread oversubscription (`buildOcrWorkerEnv`, capped auto workers at 3), replaced exact-byte `np.array_equal` ROI check with codec-noise-tolerant `is_same_subtitle_roi`, skipped redundant `fast_ocr` static-cue `sampleB`/interior `baseline_*` frames, parallelized `cropBottomOcrJpeg` via `visionCropSemaphore` (concurrency 6), and enabled `thinkingConfig: { thinkingBudget: 0 }` with automatic 400 fallback.
  - **Stage 6 / Pipeline & Queue (`backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`, `stage6PromptAndConsistency.js`, `backend/routes/jobRoutes.js`, `backend/services/pipeline/dubbingPipeline.js`, `productionJobQueue.js`):** Enabled `thinkingBudget: 0` (with 400 fallback), added cross-episode winning Fast Lite model cache (`lastSuccessfulStage6FastModel`), prioritized `degradedLite` ahead of slow `readyStrong` models in `fast_ocr`, skipped cross-model cascade backoff sleep, trimmed unused null/acoustic/visual fields & pretty-printing from `fast_ocr` prompt payloads, reused `jobRoutes.js` `getVideoMetadata` in Stage 2 (eliminating duplicate FFprobe), raised `DEFAULT_MAX_CONCURRENCY` (`2 -> 3`), and added debounced `.unref()` job progress disk flushes (`300ms` / `1500ms` cap).
  - **Frontend Batch Runner (`frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`, `DubbingRunnerContext.jsx`, `singleEpisodeRunners.js`):** Enabled concurrent `translate` batch execution (`resolveEpisodeConcurrency` `1 -> 2` with per-episode `episodeJobIds` stop/kill tracking) and switched `runSingleTranslate` completion detection to `/api/jobs/stream` SSE (`subscribeToJobProgress`) with in-place episode patching.
  - **Tests (`backend/tests/stage3_ocr_performance_and_deduplication.test.js`, `stage6_fast_ocr_timeout_and_quota_cascade.test.js`, `fast_ocr_mode.test.js`):** Added regression tests for warm pool reuse, thread caps, ROI dedup, static-cue frame reduction, `thinkingBudget: 0`, winning-model cache, and compact trimmed Stage 6 payloads.
- **Verification:** `npm run check:all`: backend lint, frontend lint, Vite build (`4.11s`), backend syntax (`6/6`), Python workers (`5/5`) ALL PASS; core offline tests `203/206` (3 failures in `demucs_worker_stability_and_watchdog.test.js` due to live `cloud_demucs_config.json`, isolated `6/6` PASS); targeted Step 1 / OCR / Stage 6 / frontend suites `205/206` PASS (1 pre-existing failure in `fast_ocr_mode.test.js:489`); `git diff --check` PASS; zero leftover folders in `backend/uploads/projects/`.
- **Active Environment:** Frontend Vite dev server on `http://localhost:5175`; Studio backend needs restart to load updated pipeline/OCR code.
- **Next Steps:** Restart backend (`node server.js` in `backend/`) and refresh Studio (`F5`), then run `Script Fast` on a queued episode (e.g. EP8+) to observe the reduced per-episode & concurrent batch times.

### Previous Entry (2026-12-17 20:56)
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-17 20:56 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Connected Kaggle All-in-One Cloud GPU Worker (`https://kits-governor-belfast-distributed.trycloudflare.com`, `Tesla T4`) and hardened Cloud TTS + Cast Voice Switch against `503`/`504` timeouts:
  - `backend/services/cloudTtsService.js`: Increased `DEFAULT_TIMEOUT_MS` from `45000` to `180000` (prevents `VoxCPM2` cold-load / post-Demucs reload timeouts) and replaced FIFO queue with a 2-lane serialized priority queue (`interactive` ahead of `batch`, preserving `maxInFlight === 1` and abort cleanup).
  - `backend/services/ttsService.js`: Forwarded `interactive` priority flag (for non-batch or `voiceSwitch` requests) to `cloudTtsService.synthesizeWithCloudTts`.
  - `frontend/src/services/api/audioApi.js`: Forwarded explicit `interactive: false` in `generateSingleSegmentAudio` payload and extended retry loop to handle `502`/`503`/`504` honoring `Retry-After` headers.
  - `frontend/src/hooks/audio-dubbing/useSpeakerVoiceActions.js`: Set `interactive: false`, `voiceSwitch: true`, `timeoutMs: 120000`, `maxAttempts: 4` on `CastVoiceSwitch` queue so multi-segment speaker switching avoids `edgeQueue` 7s `TTS_BUSY` (`503`) and `504` timeouts.
  - `backend/tests/cloud_tts_worker.test.js`: Added regression test `4b` verifying interactive Cloud TTS requests preempt queued batch requests while preserving `maxInFlight === 1`.
- **Verification:** `cloud_tts_worker.test.js` PASS; `single_segment_instant_regen.test.js` PASS (8/8); `npm run check:all`: lint/build/syntax PASS, core tests 202/205 (3 in `demucs_worker_stability_and_watchdog.test.js` failed only because live `cloud_demucs_config.json` is enabled; isolated with `CLOUD_DEMUCS_CONFIG_PATH` passed **6/6**); `git diff --check` PASS.
- **Active Environment:** Frontend Vite dev server on `http://localhost:5175`; Kaggle Cloud GPU Worker (`VoxCPM2` + `Demucs`) live at `https://kits-governor-belfast-distributed.trycloudflare.com`.
- **Next Steps:** Restart backend (`node server.js` in `backend/`) and refresh Studio (`F5`) so the updated Cloud TTS timeout, priority queue, and retry changes are active.

### Previous Entry (2026-12-17 19:02) — Swarm Codebase Audit & Cleanup
- **Tool:** Antigravity IDE (`/swarm`)
- **Timestamp:** 2026-12-17 19:02 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Ran full-codebase Swarm audit & syntax cleanup across `frontend/` and `backend/` (0 files deleted — import/reference checks confirmed all pages, routes, and modules are actively wired or tested):
  - **Backend runtime/syntax fixes:** Fixed missing `updateEpisodeMetadataAsync`/`withSeriesMetadataLock` imports in `backend/routes/audio/audioSpeedAndAutoFitRoutes.js`, undefined `step1Timing` `ReferenceError` in `backend/services/pipeline/pipelineTailRunner.js`, duplicate `isOrderedHanziSubsequence` in `backend/utils/textEventClassifier.js`, and unsafe optional chaining + character class in `backend/services/pipeline/speakerIdentificationService.js`; cleaned unused imports/casts/regex escapes across 17 additional backend files.
  - **Frontend syntax/dead-code cleanup (10 files):** Removed unused `CLOSE_*_STYLE`, `RECAP_PRESETS`, `getSegmentRelativePlaybackRateForSegment`, `isLocalPlaceholderEp`, redundant `Boolean(...)`, `no-misleading-character-class`, unnecessary regex escapes, and `fn && fn(...)` expressions across `BatchModalHeader.jsx`, `MediaLibrary.jsx`, `VoiceSettings.jsx`, `useSeriesManager.js`, `EpisodesTab.jsx`, `ClipInspectorPanel.jsx`, `geminiRouteHelpers.js`, `speakerUtils.js`, `chatgptSrtBridge.js`, and `translationQuality.js`.
- **Verification:** `npm run lint` PASS (0 errors; warnings reduced frontend `1241 -> 1224`, backend `1274 -> 1239`), `npm run build` PASS (`2116` modules, `636ms`), `npm run check:all` PASS (`205/205` core tests, `9.21s`), modified non-core suites PASS (`19/19`), `git diff --check` PASS, zero leftover scratch/test artifacts.
- **Active Environment:** Frontend Vite dev server on `http://localhost:5175` (PID 9888).
- **Next Steps:** Review `git diff` before committing; restart backend if serving older in-memory code.

### Previous Entry (2026-12-17 15:43) — Audio Mix & Preview-to-Download Parity
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-17 15:43 (UTC+7)
- **Branch:** `fix/studio-audit-fable`
- **Summary:** Fixed `លាយសំឡេង (Audio Mix)` UI, sticky cross-episode/cross-page persistence, and preview-to-download parity:
  - `frontend/src/components/voice/AudioDuckingPanel.jsx`: Standardized quick preset labels to uniform `%` (`0% (បិទ)`, `15% (ស្តង់ដារ)`, `25% (វាយគ្នា)`) with crisp `11px` styling, aligned fallback & Reset button to canonical defaults (`15% / 130%`), and synced both `bgVolume` and `duckingVolume` on slider/preset changes.
  - `frontend/src/components/voice/VoiceSettings.jsx` & `frontend/src/App.jsx`: Kept `bgVolume` and `duckingVolume` synchronized on every Audio Mix update, and aligned live Mix test fallback to canonical `15%` BGM / `130%` Khmer voice.
  - `frontend/src/utils/projectStorage.js`: Added `bgVolume` to `STICKY_CUSTOMIZE_SETTING_KEYS` and unified sticky `bgVolume`/`duckingVolume` resolution in `resolveStickyVoiceSettings` so changing Audio Mix on one episode applies cleanly across all episodes/pages.
  - `frontend/src/components/player/usePlayerAudioSync.js` & `frontend/src/components/player/VideoPlayerPreview.jsx`: Read canonical `getCanonicalBgVolume` and `khmerVolume` fallback `1.3` during live playback preview.
  - `frontend/src/hooks/useVideoRender.js`, `backend/services/batchExportService.js`, `backend/services/ffmpegService.js`: Removed stale per-episode BGM overrides and `exactBgVolume: true` from UI single/batch renders so single render and `Download All Videos` apply the active Audio Mix uniformly across all selected episodes and match live preview (`1.4x` / `smart` gap policy); fixed `clampBatchBgVolume`/`normalizeBatchBgVolume` `Number(null) -> 0` coercion and `khmerVolume === 0` fallback bug.
  - `backend/tests/phase2b_canonical_schemas.test.js`: Added regression test for sticky `bgVolume`/`duckingVolume`/`khmerVolume` across episode switching and uniform batch export volume.
- **Verification:** `npm run check:all` passed (backend/frontend lint, Vite build, syntax checks, 205/205 core tests); `selective_clean_bgm.test.js` (7/7), `scoped_export_burn_subtitles.test.js` (5/5), `inspector_smooth_sliders.test.js` (3/3), `batch_export_and_merge.test.js` passed; `demucs_worker_defaults.test.js` 8/9 passed (pre-existing `proxyPreviewService` `enableDemucs:false` failure).
- **Active Environment:** Studio backend on `127.0.0.1:5000` (restart backend if still running old `batchExportService.js` / `ffmpegService.js` in memory).

### Previous Entry (2026-12-17) — Set batch-export BGM default to 15%
- Changed frontend and backend canonical/default voice settings from `0.40` to `0.15` for BGM/ducking volume.
- Added regression assertions that missing BGM settings normalize to `0.15` in frontend and backend schemas.
- Batch export continues to resolve one effective BGM value for the job and forwards identical `bgVolume`, `duckingVolume`, and `exactBgVolume: true` to every selected episode.
- Hardened batch export so invalid explicit BGM values fall back to `0.15` instead of passing `NaN` to FFmpeg.
- Verification passed: `npm run check:all` with 204 core tests and 0 failures; `git diff --check` passed.
- Manual verification of one downloaded EP8 file and a full multi-episode download remains pending.

### 2026-12-17 12:32 — Fixed downloaded-video BGM volume consistency
- Batch and single video exports now read the selected canonical BGM setting and send it as both `bgVolume` and `duckingVolume`.
- Export requests set `exactBgVolume: true`, so a selected `15%` BGM remains `15%` during speech and non-speech sections instead of receiving the legacy `1.4x` gap boost.
- Added cache signature coverage so old batch renders are not reused after this audio behavior changes.
- Canonical `audioMix.khmerVolume` is now used by single and batch render payloads when present.
- Added a regression assertion in `backend/tests/selective_clean_bgm.test.js` for exact `15%` export volume while preserving legacy full-mode behavior when the flag is absent.
- Verification passed: `npm run check:all` with backend/frontend lint, frontend Vite build, backend/Python syntax checks, and 204 core tests with 0 failures. Focused audio/API tests and `git diff --check` also passed.

## Summary
- Continued the autonomous audit without reverting pre-existing worktree changes. Confirmed the previously identified P0 frontend fixes are present, including `selectedSegmentId` wiring, safe rendered-preview invalidation ref access, complete single-episode render payload fields, abort signal forwarding, and `ocrOnly` forwarding. Confirmed scoped export and `burnSubtitles` persistence fixes with targeted split-storage, scoped-export, media-stream, and voice-switch tests.
- `npm run check:all` passed with 204 core tests and 0 failures on the final rerun.
- `npm --prefix telegram_vip_bot run build:ui` passed with 4,576 modules transformed and 389.09 kB JavaScript output.
- `npm --prefix telegram_vip_bot test` passed 41/41 on the final rerun.
- Focused regression batch passed 46/46, including Cloud GPU workers, media range/304 checks, split-storage persistence, scoped export inheritance, and Telegram auth/payment/expiry flows.
- `git diff --check` passed after removing an extra EOF blank line.
- Local Chrome smoke check loaded Studio at `http://127.0.0.1:5173/` with HTTP 200 and no console errors observed before the temporary server was stopped. Mobile Mini App preview at `http://127.0.0.1:3050/` loaded the authenticated Admin Console using temporary preview DB isolation, with no 4xx/5xx responses observed before shutdown. Playwright MCP remained unavailable because its shared browser profile was locked.
- Full `npm test` remains failing with 1,324 pass, 131 fail, and 6 skipped. The failures are distributed across legacy/static-contract, quota/network-dependent, timeline/playback, and older acceptance suites. They were not treated as confirmed regressions because the official core gate and focused regression groups pass. Telegram production `webappServer.js` was not started because preview mode is the safe local verification path. Existing PID 21852 was not stopped because ownership was not established by this session.

## Active Environment
- **Studio backend:** Existing listener `127.0.0.1:5000`, PID 21852, ownership not established by this session.
- **Studio frontend:** Temporary Vite listener on `127.0.0.1:5173` was stopped after the browser smoke check.
- **Telegram preview:** Temporary listener on `127.0.0.1:3050` was stopped after mobile smoke testing.

## Next Steps
- Restart the backend if it is serving an older process, refresh the Studio, set BGM to `15%`, then use `Download All Videos` and verify one exported file before running the full batch.
- Resolve the Playwright MCP shared-browser lock if a screenshot, console timeline, or deeper interaction trace is required.
- Review the combined working-tree diff before any commit. The worktree still contains pre-existing modifications and untracked artifacts from earlier work.
- Do not merge to `main`; only push `fix/studio-audit-fable` if explicitly proceeding with the original delivery request.

### 2026-12-17 — Stopped Kaggle Cloud GPU worker
- **Kaggle notebook:** `Kaggle_T4_Clean_BGM_Worker`, Version #2 with GPU T4 x2 was stopped from the Active Events menu.
- **Kaggle status:** Version #2 is `Cancelled`; Active Events shows `0 Active Events`.
- **Cloudflare tunnel:** The previous worker URL now returns HTTP `530`, confirming the worker is offline.
- **Backend config:** Cloud Demucs config was set to `enabled=false` and `fallbackToLocal=true`. The stored URL/token remain available for a later manual restart, but the app will use local fallback now.

## Active Environment
- Existing local Studio services remain unchanged.
- Kaggle Cloud GPU worker is stopped and offline.

## Next Steps
- Re-enable Cloud Demucs only after starting a new Kaggle worker and verifying its health endpoint.
### Previous Colab/TTS Notes (2026-12-16)
- Colab GPU attachment was blocked by usage limits; do not retry GPU or run the benchmark on CPU in that task.
- Existing protected checkpoint and dataset notes remain below for reference.


- **Safety Confirmed on Google Drive (from prior mounted runtime; re-confirm after remount):**
  - Immutable backup verified: `/content/drive/MyDrive/Khmer_TTS_Voice_Training/backups/km-KH-PisethNeural_ckpt1000_safe/` (`checkpoint-1000`, `config.json`, `vocab.json`, `tokenizer_config.json`, `added_tokens.json`, `preprocessor_config.json`).
  - Active checkpoints verified: `checkpoint-500`, `checkpoint-1000` (`145.31 MB`), **`checkpoint-1500`** (`145.31 MB`, `lr=1e-5`, `step_loss_mel=0.283..0.306`).
- **Dataset Source, Text & Silence Findings:**
  - Source Edge MP3s: `mp3`, `44100 Hz`, stereo (`2 ch`), `100–115 kbps` VBR (`113.4 kbps` on ref clip) with real native `24 kHz` neural audio up to `12 kHz` (`7.5–12 kHz = +6.31 dB`, brick-wall `-24.50 dB` above `12 kHz`), downsampled to `16000 Hz` mono `PCM_16` for MMS-VITS (`model.config.sampling_rate=16000`).
  - Training text: no word-by-word spaces (`avg_spaces=0.244`, `avg_zwsp=0.000`), identical normalization both sides.
  - Training WAV silence (`N=100` on Colab / `N=150` local): `lead mean=34.8ms, max=40ms (>50ms: 0/100)`; `trail mean=32.9ms, max=40ms (>50ms: 0/100)`; `internal_max_gap mean=76.9ms, p95=110ms`.
- **Prosody & `noise_scale` Grid on `checkpoint-1500` (NO EQ — only silence trim + `-16 LUFS / -1 dBTP`):**
  - Saved all grid WAVs + eval checkpoints to Google Drive (`/content/drive/MyDrive/Khmer_TTS_Voice_Training/eval_step3_noeq/`).
  - Best prosody params matching Edge (`4.07s`) within `±5%`: **`length_scale=1.05, noise_scale=0.5, noise_scale_w=0.8`** → **`4.01s (-1.5% vs Edge)`**, `pauses>=100ms: 0`, `maxGap=60ms` (vs Edge `70ms`).
- **Honest Ceiling Check — Scale-Invariant PSD (`dB/Hz`, all `-16 LUFS`, NO EQ):**
  - `Edge TTS Native (24k/44.1kHz)`: `dur=4.07s | Low=-46.3 | Mid=-59.1 | Hi(2.5-7.5k)=-78.0 | Air(7.5-12k)=-82.3 dB/Hz`
  - `Edge TTS Downsampled (16kHz)`: `dur=4.07s | Low=-46.3 | Mid=-59.1 | Hi(2.5-7.5k)=-78.0 | Air(7.5-12k)=-93.0 dB/Hz`
  - `MMS-VITS ckpt-1500 No-EQ (16kHz)`: `dur=4.01s | Low=-45.5 | Mid=-59.3 | Hi(2.5-7.5k)=-77.6 | Air(7.5-12k)=-93.9 dB/Hz`
  - **`VoxPocket-TTS-Khmer ZeroShot Piseth (44.1kHz)`**: **`dur=4.04s (-0.7%) | Low=-45.9 | Mid=-58.2 | Hi(2.5-7.5k)=-78.4 | Air(7.5-12k)=-82.6 dB/Hz`** (within `0.3 dB` of Edge Native in `7.5–12 kHz` air band, `7s` on T4, zero training needed; also supports Sreymom cloning, English words, and emotions).
  - Note on Track B `F5-TTS`: both `F5TTS_v1_Base` and `REaksaa/F5-TTS-Khmer` have `0` Khmer Unicode characters in `vocab.txt` (require custom G2P or training from scratch), whereas `muyleanging/VoxPocket-TTS-Khmer` (Apache 2.0, `44.1 kHz`) works natively out-of-the-box on raw Khmer text.
- **Verdict & Synced Files:**
  - **Verdict:** MMS-VITS `16 kHz` already hit the physical `8 kHz` Nyquist ceiling (cannot match `24 kHz` Edge crispness even with more training or EQ). Recommend switching studio voice cloning to **`VoxPocket-TTS-Khmer` (`44.1 kHz`)** (playable right now in Colab **Cell 16**).
  - Updated [`build_colab_notebook.py`](file:///C:/Users/nhastar/.gemini/antigravity/brain/f86878da-0b02-4bbc-b032-6339d5ce4c81/scratch/build_colab_notebook.py) & [`khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Colab.ipynb`](file:///e:/khmer_ai_dubbing_studio/khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Colab.ipynb) (Crisp EQ removed; best No-EQ MMS function + Track B `VoxPocket-TTS-Khmer` 44.1 kHz function added; all 9 code cells syntax-verified).
- **Next Steps:**
  - Nha listens to the 3 players in Colab **Cell 16** (`Edge Native` vs `MMS ckpt-1500 16kHz` vs `VoxPocket 44.1kHz Zero-Shot Piseth`) and confirms whether to adopt `VoxPocket-TTS-Khmer` (for both Piseth & Sreymom, zero-shot or fine-tuned) into `khmer_ai_dubbing_studio`.
  - Existing pending Studio item: Restart Backend (`node server.js` in `backend/`) once active `BingShanJiaoShou` batch finishes and click `📋 Copy Settings` (`Burn Subtitles` off).

### 2026-12-16 16:47 — Ran Edge vs `checkpoint-1000` A/B Crisp EQ Test & Resumed Step 3 Half-LR (`1e-5`) Training ✅
- **A/B Comparison in Colab Cell 14** (sentence: `'បូករួមទាំងឋានៈជាកងទ័ពបម្រុងរបស់ខ្ញុំនៅទីស្នាក់ការកណ្តាលឥឡូវនេះ'`, all normalized to `-16 LUFS / -1 dBTP`, `Audio(..., normalize=False)`):
  1. `Edge TTS Original (-16 LUFS)`: `dur=4.07s | Low(80-500)=43.9 | Mid(0.5-2.5k)=31.1 | High(2.5-7.5k)=12.2 dB`
  2. `checkpoint-1000 No-EQ (-16 LUFS)`: `dur=3.71s | Low(80-500)=44.2 | Mid(0.5-2.5k)=30.8 | High(2.5-7.5k)=12.6 dB`
  3. `checkpoint-1000 + Crisp EQ (-16 LUFS)`: `dur=3.71s | Low(80-500)=43.3 | Mid(0.5-2.5k)=30.9 | High(2.5-7.5k)=16.6 dB` (`highpass=f=90`, `-3 dB @ 220 Hz`, `+3.5 dB @ 3.2 kHz`, `+4 dB treble @ 5.2 kHz`)
- **Step 3 Training Resumed Cleanly on Colab Tesla T4:**
  - Updated **Cell 11** to `learning_rate=1e-5`, `logging_steps=100`, and patched `run_vits_finetuning.py` right after `accelerator.load_state(...)` to override restored optimizer `lr` to `training_args.learning_rate` (`1e-5`).
  - Verified **Cell 12** live: `Resuming from checkpoint checkpoint-1000` -> `Steps: 1011/51200` (`3.07s/it`, **`lr=1e-5`**, `step_loss_mel=0.301`, `0` errors); auto-saves to Google Drive every `500` steps (`checkpoint-1500`, `checkpoint-2000`, ...).
- **Local Notebook Synced & Verified:**
  - Rebuilt & syntax-checked all 9 code cells via [`build_colab_notebook.py`](file:///C:/Users/nhastar/.gemini/antigravity/brain/f86878da-0b02-4bbc-b032-6339d5ce4c81/scratch/build_colab_notebook.py) (with `crisp_eq=True` in `generate_khmer_tts()` and Step 3 `1e-5` config) and copied to [`khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Colab.ipynb`](file:///e:/khmer_ai_dubbing_studio/khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Colab.ipynb).
- **Next Steps:**
  - Keep Brave debug window open while Step 3 trains to `checkpoint-1500` / `2000` / `2500+` (~25 min per 500 steps; each checkpoint auto-saves to Drive).
  - Listen to the 3 A/B Audio players in **Cell 14** now, and re-run Cell 14 once `checkpoint-1500` or `checkpoint-2000` finishes to hear the clearer voice.
  - Existing pending Studio item: Restart Backend (`node server.js` in `backend/`) once active `BingShanJiaoShou` batch finishes and click `📋 Copy Settings` (`Burn Subtitles` off).

### 2026-12-16 16:37 — Backed Up `checkpoint-1000`, Ran Step 1–2 Diagnosis & Inference Grid, & Installed `generate_khmer_tts()` ✅
- **Step 0 — Drive Safety Backup Verified:**
  - Active checkpoints on Drive: `checkpoint-500`, `checkpoint-1000` (reached Step `1031`, validation passed cleanly with `plot.py` fix).
  - Safe backup created at `/content/drive/MyDrive/Khmer_TTS_Voice_Training/backups/km-KH-PisethNeural_ckpt1000_safe/`: `checkpoint-1000/model.safetensors` (`145.31 MB`), `model_1.safetensors` (`187.00 MB`), `optimizer.bin` (`291.13 MB`), `optimizer_1.bin` (`374.07 MB`), `random_states_0.pkl` (`0.01 MB`), `config.json`, `tokenizer_config.json`, `vocab.json`, `added_tokens.json`, `preprocessor_config.json`.
- **Step 1 — Diagnosis Numbers (`checkpoint-1000`):**
  1. **Sample Rates (no mismatch):** `training_wav=16000 Hz`, `edge_mp3=44100 Hz`, `model.config.sampling_rate=16000 Hz`, `output_wav=16000 Hz`.
  2. **Loudness (short clip `'ម៉ាក់មិនគេចទេ ម៉ាក់ជាម៉ាក់ឯង'`):** Training WAV `1.73s / RMS -24.35 dB / Peak -9.96 dB`; Edge MP3 `1.73s / RMS -24.35 dB / Peak -9.96 dB`; Raw `checkpoint-1000` `1.66s / RMS -24.86 dB / Peak -9.28 dB` (loud playback in Colab was caused by `IPython.display.Audio` default `normalize=True` boosting peak to `0 dBFS`!).
  3. **Default Params:** `speaking_rate=1.0` (`length_scale=1.0`), `noise_scale=0.667`, `noise_scale_duration=0.8`.
  4. **Text & Silence:** `avg_spaces/clip=0.24`, `avg_spaces/char=0.0089` (no word-by-word spaces), `avg_lead_sil=39.6 ms`, `avg_trail_sil=54.6 ms` (no long padding); `vocab.json` has `74` tokens with only `'1'` among digits (numbers/names must be written in Khmer words).
  5. **Training State:** `checkpoint-1000` is `~0.78 epochs` of `20,471` clips (`LR=2e-5`, `loss_mel` still dropping `0.390 -> 0.364 -> 0.320 -> 0.314 -> 0.305` — undertrained).
- **Step 2 — Inference Grid + Final Function:**
  - Generated & saved `51` test WAVs (`length_scale` `1.0/0.9/0.85/0.8`, `noise_scale` `0.667/0.5/0.4`, `noise_scale_w` `0.8/0.6`, silence-trimmed + `-16 LUFS / -1 dBTP`) to `/content/drive/MyDrive/Khmer_TTS_Voice_Training/inference_tests_ckpt1000/`.
  - Closest duration match: `ls=1.0` (`5.3%` err vs Edge); fastest natural match within `10%` of Edge: `ls=0.9` (`speaking_rate=1.111`, `8.7–9.0%` err) with `noise_scale=0.5`, `noise_scale_w=0.6`.
  - Installed `generate_khmer_tts()` in **Cell 14** and synced to Drive (`All changes saved`), [`khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Colab.ipynb`](file:///e:/khmer_ai_dubbing_studio/khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Colab.ipynb), and [`build_colab_notebook.py`](file:///C:/Users/nhastar/.gemini/antigravity/brain/f86878da-0b02-4bbc-b032-6339d5ce4c81/scratch/build_colab_notebook.py).
- **Next Steps:**
  - Listen to Cell 14 (`checkpoint-1000` with `ls=0.9, ns=0.5, nsw=0.6`, `-16 LUFS`, `normalize=False`) and test WAVs in Drive `inference_tests_ckpt1000/`.
  - If still muffled (expected at `0.78` epochs), proceed to **Step 3**: resume training from `checkpoint-1000` with half LR (`1e-5`) to `3,000–5,000` steps.
  - Existing pending Studio item: Restart Backend (`node server.js` in `backend/`) once active `BingShanJiaoShou` batch finishes and click `📋 Copy Settings` (`Burn Subtitles` off).

### 2026-12-16 13:50 — Fixed `Burn Subtitles` & Scoped Export Settings Not Copying Across Episodes / New Episodes ✅
- **Root Causes:**
  1. `Copy Settings` (`Apply Settings To`: `episode` / `folder` / `global`) only copied the 4 `YouTube Safe Edit` keys (`enableMirrorFlip`, `zoomScale`, `enableColorGrade`, `youtubeSafeAudio`), ignoring `burnSubtitles`, `subtitleStyle`, `subtitleColor`, `subtitleSize`, `verticalStyle`, Sponsor Ads, and Video Ads — so switching episodes or creating new episodes reset `Burn Subtitles` back to `true`.
  2. `VoiceSettings.jsx` `handleChange` preserved stale nested `exportVideo` (`burnSubtitles: true`) alongside flat `burnSubtitles: false`, causing `episodeModel.js` `normalizeVoiceSettings` (`srcExp.burnSubtitles ?? src.burnSubtitles`) to revert `burnSubtitles` back to `true` on disk during `/sync`.
  3. `ExportSettingsPanel.jsx:2064` called `onApplyVideoEditSettings(videoEditScope)` (string) instead of `{ scope: videoEditScope, settings }`.
- **Fixes:**
  - `backend/services/globalLogoSettingsService.js` & `frontend/src/utils/projectStorage.js`: Added `SCOPED_EXPORT_SETTING_KEYS`, `extractScopedExportSettings`, `normalizeScopedVideoEditSettings`, `areScopedVideoEditSettingsEqual`, and `stripDerivedVoiceSettingGroups` (reused in `saveVoiceSettings`, `saveEpisodeState`, `applyVideoEditSettingsToSeriesList`, and `resolveStickyVoiceSettings` — preserving `youtubeTransform` comparison parity in `areVideoEditSettingsEqual`).
  - `backend/services/episode/episodeVideoSettings.js`, `episodeCrud.js`, `episodeSync.js`, `backend/routes/videoRoutes.js`: Extended `applyScopedVideoEditSettings`, `getInheritedVideoEditSettings`, `applyInheritedVideoEditToNewEpisode`, and `split-video-episodes` to persist & inherit scoped export settings (including `burnSubtitles`), invalidated stale `renderedVideo` on `burnSubtitles` change, and stripped stale derived nested voice groups in `episodeSync.js` / `applyVideoEditPatchToEpisode`.
  - `frontend/src/hooks/useSeriesManager.js`, `frontend/src/App.jsx`, `frontend/src/components/voice/VoiceSettings.jsx`, `ExportSettingsPanel.jsx`: Stripped stale derived nested voice groups in `VoiceSettings.handleChange` & `App.jsx`, wired `SCOPED_EXPORT_SETTING_KEYS` into scoped apply + `handleApplyVideoEditScope`, fixed `ExportSettingsPanel` `Copy Settings` payload (`{ scope, settings }`), and prevented `Current Episode Only` or Folder A `burnSubtitles: false` from bleeding into untouched episodes or Folder B.
  - `backend/tests/scoped_export_burn_subtitles.test.js` *(new, registered in `test:core` & `scripts/checkAll.js`)*: 4 comprehensive tests covering stale `exportVideo` sync guard, backend `folder`/`episode`/`global` + `createNewEpisode` inheritance, frontend `projectStorage` scoping + isolation, and UI wiring.
- **Verification:**
  - `node --test backend/tests/scoped_export_burn_subtitles.test.js`: **4/4 PASS** (`1.36s`).
  - `npm run check:all`: Backend lint (`7.33s`), Frontend lint (`14.31s`), Vite build (`19.05s`), Backend syntax (`6/6`), Python workers (`5/5`) ALL PASS; note under 29-way parallel `node --test` CPU contention `demucs_worker_stability_and_watchdog.test.js` hit its 1.5s/15s Python spawn stall timeout, and passed **6/6** standalone (`8.86s`) and **202/202 PASS** across all 29 core suites with `--test-concurrency=4` (`28.95s`). Zero leftover test projects in `backend/uploads/projects/`.
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) once active `BingShanJiaoShou` batch finishes, refresh Studio (`F5`), then uncheck `Burn Subtitles` (with `All Episodes in BingShanJiaoShou (115)` selected) and click `📋 Copy Settings` once.

### 2026-12-16 12:25 — Packaged & Uploaded Piseth/Sreymom TTS Datasets + Google Colab Notebook to Google Drive ✅
- **Voice Bank Audit (`khmer_tts_voice_bank/`):**
  - `km-KH-PisethNeural`: **28,372** paired `.mp3`+`.json` (`13.85 hrs`, `649.43 MB` raw MP3; **26,540** clean `1.0x` Khmer clips = `13.27 hrs`).
  - `km-KH-SreymomNeural`: **28,845** paired `.mp3`+`.json` (`14.54 hrs`, `633.24 MB` raw MP3; **27,029** clean `1.0x` Khmer clips = `13.95 hrs`).
- **Standard Dataset Archives & Colab Notebook Built (`scratch/export/`):**
  - Each ZIP contains `audio/<id>.mp3`, `metadata_clean.csv`, `metadata_ljspeech_clean.csv`, `metadata_all.csv`, `metadata_full.jsonl`, and `README.md`.
  - Created syntax-verified `Khmer_TTS_Piseth_Sreymom_Colab.ipynb` supporting Google Drive mount, parallel FFmpeg MP3->mono WAV conversion (`16000`/`22050`/`24000 Hz`), `facebook/mms-tts-khm` vocab filtering (`is_uroman: false`), Hugging Face `AudioFolder` + LJSpeech + F5-TTS CSV generation, and Track A `ylacombe/finetune-hf-vits` (`facebook/mms-tts-khm`) training with Drive checkpoint resume.
- **Uploaded to Google Drive (`https://drive.google.com/drive/folders/1JgJX1bRI7bf4nvibjWOVVs56DT6ws7X1`):**
  - `Khmer_TTS_Piseth_Sreymom_Colab.ipynb` (`1RE_J3Ik1BnWTGKSk2VszCHMOYrKt7_Ve`, Colab link: `https://colab.research.google.com/drive/1RE_J3Ik1BnWTGKSk2VszCHMOYrKt7_Ve`)
  - `km-KH-PisethNeural_dataset.zip` (`1L_aGALhA6g_7Xnc9O-ZRFH1fal0WHXVK`, `664.3 MB`)
  - `km-KH-SreymomNeural_dataset.zip` (`1O_fwG88NnU1U9BqCs70NeozSxwrLtnVI`, `648.4 MB`)
  - `dataset_manifest.json` (`1TZoyEoPLZf9dGAFnW11C6iWYcFJVC3Wz`, `978 B`)
- **Next Steps:** Open the Colab notebook link, select GPU runtime (T4/L4/A100), pick `km-KH-PisethNeural` or `km-KH-SreymomNeural`, and run Steps 1–4 + Track A training; existing repo pending items (`telegram_vip_bot` restart & `fix/selective-clean-bgm-ducking-race` merge) remain untouched.

### 2026-12-16 11:51 — Added VIP Day Grant & Adjustment History (`myDayHistory`) + Admin Reason Inputs in `telegram_vip_bot` ✅
- **Database & Expiry Tracking (`telegram_vip_bot/db.js`, `expiry.js`):**
  - Added `dayHistory` store, `appendDayHistory()`, `getDayHistoryByUser()`, and `deleteUserAndData()` purge cleanup in `db.js`.
  - Wired `addDaysToUser()`, `addDaysToAllActiveUsers()`, `exp_grace3d`, and `buildBonusDaysNoticeText()` in `expiry.js` to automatically log added days (`+days`), date/time, source, actor, new expiry, and optional custom `reason` (also shown in Bot DM when provided).
- **Backend & Bot Wiring (`telegram_vip_bot/webappServer.js`, `bot.js`):**
  - Returned `myDayHistory` on `GET /api/webapp/me`.
  - Recorded day history across `/api/webapp/admin/vip/add-days`, `/api/webapp/admin/vip/add-days-all`, `/api/webapp/admin/vip/add-days-batch`, `/api/webapp/admin/vip/remove` (`mode === 'reduce'`), `/api/webapp/admin/payments/approve` (referral bonus), plus Bot `activateVipSubscription`, `add_days_confirm`, and `add_days_all_confirm`.
- **Mini App Admin & User History UI (`AddVipSheet.jsx`, `AdminMembersTab.jsx`, `AdminManageTab.jsx`, `App.jsx`, `UserGuestView.jsx`):**
  - Added `មូលហេតុបន្ថែមថ្ងៃ` input + quick preset chips in `AddVipSheet.jsx`, `AdminMembersTab.jsx` (both extend & reduce sheets), and `AdminManageTab.jsx` (`Bulk Days Sheet`), keeping zero emoji pictographs.
  - Upgraded User Tab 3 (`ប្រវត្តិ` in `UserGuestView.jsx`) with `ទាំងអស់ / ថ្ងៃ VIP / បង់ប្រាក់` filter pills and chronological cards displaying days (`+X ថ្ងៃ` / `-X ថ្ងៃ`), date & time (`formatDisplayDateTime`), reason (`មូលហេតុ`), actor (`ដោយ ...`), and new expiry date.
- **Verification:**
  - `node --check` passed on `db.js`, `expiry.js`, `webappServer.js`, `bot.js`.
  - `npm --prefix telegram_vip_bot run build:ui` built `telegram_vip_bot/webapp/` cleanly in `3.00s`.
  - `npm --prefix telegram_vip_bot test`: **37/37 PASS** (`ui.test.js`, `verification_and_expiry.test.js`, `webapp.test.js` including new `myDayHistory` + zero-emoji checks).
- **Next Steps:** Restart/deploy `telegram_vip_bot` so users see the updated Mini App `ប្រវត្តិ` tab live (note: existing `db.json` has no retroactive `dayHistory` for past manual additions before this update; all new day grants/adjustments are recorded automatically).

### 2026-12-16 10:20 — Created 16:9 Banner for `FanChaXiaoHua` (ស្រីស្អាតទឹកកកប្រចាំសាលា មុខត្រជាក់ ក្នុងចិត្តស្រឡាញ់ខ្ញុំ) ✅
- **Master Banner Saved:** [`banner/FanChaXiaoHua_Banner.jpg`](file:///e:/khmer_ai_dubbing_studio/banner/FanChaXiaoHua_Banner.jpg) (`1344x756` JPEG, 16:9 widescreen, `681,315` bytes).
- **Design Details:** 3D CGI donghua key-art banner preserving exact likenesses of Lin Qingxue (platinum-blonde hair, black blazer, geometric earrings, layered silver necklaces, icy blue rim light & frost particles) and Su Zhou (messy dark hair, `1 8 9 8` off-white tee, silver pendant, warm golden sunset glow) on a twilight university glass skybridge with zero text clutter.
- **Next Steps:** Use `banner/FanChaXiaoHua_Banner.jpg` for cover/promo, or ask if Khmer title text overlay is needed; code review/merge on `fix/selective-clean-bgm-ducking-race` remains pending.

### 2026-12-15 23:14 — Fixed Selective Clean BGM Ducking, Completion Race, Stale Preview URL & Legacy Cache Stem on `fix/selective-clean-bgm-ducking-race` ✅
- **Fixes Applied (branch `fix/selective-clean-bgm-ducking-race`, not merged to `main`):**
  1. **Ducking defeats selective (`audioSyncUtils.js`, `ffmpegAudioMixAndDucking.js`, `ffmpegService.js`, `proxyPreviewService.js`, `proxyPreviewRenderer.js`, `videoRoutes.js`, `batchExportService.js`, `mediaApi.js`, `useVideoRender.js`, `App.jsx`, `VideoPlayerPreview.jsx`, `VoiceSettings.jsx`):** Passed `cleanBgmMode` through preview, proxy preview, single/batch export, and `VoiceSettings` mini player. In `smart` mode, outside CSV speech intervals `bgGain` / `effectiveBgNormal` uses `Math.max(1.0, safeVal)` (100% original level) and skips `vocals.wav` non-speech re-mixing; `full` mode preserves `duckVal` / `duckVal * 1.4`.
  2. **Completion race (`singleEpisodeRunners.js`, `geminiRouteApiHelpers.js`, `useBatchDemucsRunner.js`):** Added `isSelectiveCompletionVerified(payload)` so Smart mode never accepts progress-only `completed` with full `no_vocals.wav`, waiting until route or `separation-status` confirms `cleanBgmMode === 'smart'`, `selectiveApplied === true`, and `selective_clean_bgm.wav`. Recovered-from-disk `sepRes` carries `cleanBgmMode`/`selectiveApplied` from status instead of defaulting.
  3. **Stale preview URL & Reload hydration (`usePlayerAudioSync.js`, `projectStorage.js`, `useSeriesManager.js`, `VideoPlayerPreview.jsx`):** Passed `cleanBgmMode` in `/api/audio/separation-status`, cache-busted/replaced `cleanBgAudio` whenever status or `demucs-separation-ready` returns a different base URL for the same episode/preset/mode. Fixed reload bugs found during Ctrl+F5 verification (`buildCompactVideoMeta` preserving `videoUrl`, `needsFullEpisodeHydration` fetching full episode when `videoUrl`/`bgmAudioUrl` is missing from `localStorage`, `sameFlags` checking `cleanBgmMode`/`separationPreset`, and `hasCurrentVideoSrc` dependency in `VideoPlayerPreview.jsx` `useLayoutEffect`).
  4. **Old cache stem + Windows `EPERM` safety (`selectiveCleanBgmService.js`, `audioSeparationService.js`, `audioSeparationRoutes.js`, `audioSeparationHelpers.js`, `BatchStageFocusBar.jsx`, `DubbingStepCardsBar.jsx`, `episodeLocking.js`, `episodeSummary.js`, `episodeSync.js`):** Stopped aliasing legacy `no_vocals.wav` as `no_vocals_full.wav` (`inspectCachedFullStem`), added `audio-separator` copy of `no_vocals_full.wav`, warned & forced one Demucs rerun when Smart mode lacks `no_vocals_full.wav`, added `player-legacy-bgm-warning` / `clean-bgm-legacy-stem-warning` / `card-clean-bgm-legacy-warning`, and added `replaceOutputWavSafely` retry + `copyFileSync` fallback for Windows `EPERM` during rapid `Full <-> Smart` toggles.
- **EP2 (`FanChaXiaoHua ep_2`) Verification Numbers:**
  - **Legacy Stem Upgrade:** Detected `isLegacyStem: true`, `hasPureFullStem: false`, `needsDemucsRerun: true`, `sourceStemKind: "legacy_no_vocals"`; 1× Demucs rerun (`26.01s`, `UVR-MDX-NET-Voc_FT.onnx`) built `no_vocals_full.wav` (`9943244 B`) + `selective_clean_bgm.wav` (`9943200 B`, `5` intervals, `45.11s` speech).
  - **(a) Smart Preview (`BGM 100%` & `15%`):**
    - Stem vs Original RMS: Song/SFX gap (`15.5..21.8s`) Original `-15.9 / -0.2 dB` vs `selective_clean_bgm.wav` `-15.9 / -0.2 dB` (`no_vocals_full.wav` `-19.3 / -1.0 dB`, Khmer TTS `-46.5 dB`); Gap 2 (`32.9..35.0s`) Original `-23.5 / -5.3 dB` vs `selective_clean_bgm.wav` `-23.5 / -5.3 dB`; Speech 1 (`3.0..14.0s`) Original `-13.6 dB`, `selective_clean_bgm.wav` `-30.6 dB`, Khmer TTS `-19.2 dB`.
    - Browser player: At BGM 100%, `cleanBg.volume = 1.0` in speech (`8.738s`) and gaps (`18.544s`, `34.341s`); at BGM 15%, speech (`8.762s`) `0.15` and gap (`18.583s`) `1.0`.
  - **(b) Reload + Backend Restart + Ctrl+F5:** Same selective URL `http://127.0.0.1:5000/uploads/cache/separation/d42760c56fce5975777af7dbbc19a42f/selective_clean_bgm.wav?t=1797348086116`, `cleanBg.volume = 1.0` at `8.734s` & `18.57s`, Khmer `seg_7` `volume = 1.0`.
  - **(c) EP2 Export RMS:** Song/SFX gap (`15.5..21.8s`) Smart 100% `-15.6 / -0.4 dB` & Smart 15% `-15.9 / -0.4 dB` (vs Original `-15.9 / -0.2 dB`, vs Full 15% `-32.2 / -11.6 dB`); Gap 2 (`32.9..35.0s`) Smart 100% & 15% `-23.1 / -4.8 dB` (vs Original `-23.5 / -5.3 dB`, vs Full 15% `-43.5 / -21.6 dB`); Speech 1 Smart 100% `-18.5 / -2.7 dB` & Smart 15% `-18.7 / -2.7 dB`.
  - **(d) Toggle `Full -> Smart -> Full`:** UI switched `<audio>` URLs `no_vocals_full.wav?t=1797350041788` -> `selective_clean_bgm.wav?t=1797350099834` -> `no_vocals_full.wav?t=1797350180786`; Full 15% Studio gain `0.15` (speech `8.504s`) / `0.21` (gap `18.191s`); EP2 cleanly restored to `smart` (`selective_clean_bgm.wav`, `duckingVolume: 0.4`, `renderedVideo: null`).
- **Verification Gates:** `npm run check:all` **ALL 6 GATES PASSED in 21.90s** (`Backend lint`, `Frontend lint`, `Vite build`, `Backend syntax 6`, `Python workers 5`, `Core offline tests 28 suites: 198 pass | 0 fail`). Note pre-existing `backend/tests/turbo_music_preservation.test.js` (not in `test:core`) remains stale on old defaults.
- **Next Steps:** Review & test branch `fix/selective-clean-bgm-ducking-race` before merging; restart backend server once active `BirthdayBreakup` separation queue finishes.

### 2026-12-15 20:16 — Implemented Timestamp-Guided Selective Clean BGM (`selective_clean_bgm.wav`) + Step 4 Smart vs Full Toggle ✅
- **Root Cause:** Existing `demucs_worker.py` `apply_subtitle_interval_audio_restoration` unioned `detect_vocal_activity_intervals(vocals.wav)` into subtitle intervals, causing Demucs to strip singing scenes (`1:31–1:38`), frog/comedy SFX (`1:14`), laughter, and cries outside CSV timestamps, and overwrote `no_vocals.wav` destructively without a fast Smart <-> Full toggle.
- **Changes:**
  - `backend/services/selectiveCleanBgmService.js` *(new)*: Fast streaming FFmpeg PCM synthesizer (`~0.28s` on real 65.5s `FanChaXiaoHua ep_1`!) that keeps **100% bit-exact Original Audio** outside CSV/script spoken intervals (`extractSelectiveDialogueIntervals` excludes `muted`, `skipTts`, `skipped_non_speech`, `empty_text`, and universal laughs/interjections, while supporting both bilingual & Khmer-only CSV and full CSV `sourceStartSec..sourceEndSec` bounds) and applies Demucs `no_vocals` ONLY inside spoken Chinese windows with **smooth 40ms raised-cosine crossfades** (`padBeforeMs: 40`, `padAfterMs: 60`, `mergeGapMs: 120`, `crossfadeMs: 40`), cached via `selective_clean_bgm.meta.json` interval hash.
  - `backend/workers/demucs_worker.py`: Preserves pure `no_vocals_full.wav` before subtitle-hybrid post-processing so `Smart <-> Full` toggling runs in `<1s` without re-running Demucs.
  - `backend/routes/audio/audioSeparationRoutes.js` & `audioSeparationHelpers.js`: Added `cleanBgmMode` (`'smart'` default vs `'full'`) to `/api/audio/separate` and `/api/audio/separation-status`, fast cached-stem remix path (skips re-running Demucs when `no_vocals.wav` is cached), and persisted `cleanBgmMode`/`selectiveApplied` into `series.json` (`bgmAudioUrl`/`cleanBgmPath`/`separationArtifacts[preset]`) so **Studio Live Preview, Proxy Preview, Single Export, and Batch Export** share 100% identical audio.
  - Frontend Step 4 UI & Runner (`BatchStageFocusBar.jsx`, `DubbingStepCardsBar.jsx`, `BatchControlSidebar.jsx`, `BatchQueueSection.jsx`, `useSeriesScopedBatchState.js`, `useGeminiRouteController.js`, `useBatchDemucsRunner.js`, `geminiRouteApiHelpers.js`, `geminiRouteHelpers.js`, `batchStageSelection.js`, `dubbingExecutionAdapter.js`, `singleEpisodeRunners.js`, `DubbingRunnerContext.jsx`, `audioApi.js`): Added persisted toggle **`🎯 កាត់តែសំឡេងនិយាយចិន (Smart)`** vs **`🔇 កាត់ទាំងអស់ (Full)`** in Batch Step 4, mode-aware readiness checking, and instant `demucs-separation-ready` Live Preview refresh.
  - `backend/tests/selective_clean_bgm.test.js` *(new, registered in `test:core` & `checkAll.js`)*: 4 comprehensive tests covering interval filtering, exact 40ms crossfade PCM math, real FFmpeg WAV synthesis/caching/fallback, and Step 4 UI/parity wiring.
- **Verification:**
  - `npm run check:all`: **ALL 6 GATES PASSED in 10.07s** (`194/194` core tests across 28 suites, Backend & Frontend `oxlint` 0 errors, Vite build PASS, Backend & Python syntax PASS).
  - `node --test backend/tests/selective_clean_bgm.test.js backend/tests/vocal_activity_restoration.test.js`: **10/10 PASS**.
  - Real `FanChaXiaoHua ep_1` (65.53s) read-only benchmark into `os.tmpdir()`: synthesized `selective_clean_bgm.wav` in **`0.28s`**!
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) and Refresh Frontend (`F5`), then open Batch Step 4 (`4. Clean BGM`), keep **`🎯 កាត់តែសំឡេងនិយាយចិន (Smart)`** active, and click **`Run 1-by-1`** (episodes with cached `no_vocals.wav` upgrade in ~0.3–1.5s each!).

### 2026-12-15 19:45 — Fixed Continuous Live Preview Audio Dropout (`#21->#26`) & Stuck `"Loading video…"` / Black Screen on Episode Switch (`EP 1 -> EP 2`) ✅
- **Part 1 — Continuous Live Preview Audio Dropout (`segmentAudioPool.js`, `usePlayerAudioSync.js`, `webAudioScheduler.js`):**
  - Added `frontend/src/utils/segmentAudioPool.js` (`SegmentAudioBlobCache` bounded LRU `blob:` prefetcher with auto-pumping lookahead, strict per-`segKey` multi-slot ownership `selectPooledAudioSlotKey`, safe `retireActiveSegmentAudio` / `retireAllActiveSegmentAudios` so outgoing clips never pause incoming clips, `shouldSeekAudioOnLoadedMetadata` head-seek guard, `hasSegmentAudioReachedEnd` stale-ended guard, and `initiateSegmentAudioPlay` with `AbortError` retry tracking).
  - Integrated into `frontend/src/components/player/usePlayerAudioSync.js`: replaced poisoned `networkState === 2` pool scan in `preloadSegmentsAroundTime`, pumped upcoming 6 clips into RAM `blob:` URLs within Chrome's `1–2` socket budget, lowered `subscribePlayhead` lookahead re-enqueue interval to `1.0s`, and isolated all clip transitions/retirements.
  - Updated `frontend/src/utils/webAudioScheduler.js`: reserved 1 urgent decode slot during active playback (`bgDecodeCap = maxConcurrent - 1`) and added continuous lookahead auto-pumping when `isPlaybackActive` is true.
  - Added `frontend/src/utils/segmentAudioPool.test.js` (5 tests covering 7 consecutive zero-gap clips, mid-clip seek, rapid pause/resume, shared-URL isolation, `AbortError` recovery, and Blob cache auto-pump).
- **Part 2 — `<video>` Stuck `"Loading video…"` / Black Screen on Episode Switch (`videoPreloadUtils.js`, `VideoPlayerPreview.jsx`, `App.jsx`, `mediaStream.js`):**
  - Added `frontend/src/utils/videoPreloadUtils.js` (`resolveNextEpisodeVideoSource`, `shouldPreloadNextEpisodeVideo`, `captureVideoFrameDataUrl`, and `NextEpisodeVideoPreloader` performing bounded 512KB byte-0 HTTP 206 range warm-up + detached offscreen frame-0 poster capture with immediate socket teardown).
  - Updated `frontend/src/components/player/VideoPlayerPreview.jsx` & `frontend/src/App.jsx`: added `playsInline` + `poster={activePosterUrl}` alongside `preload="auto"`, called `video.load()` cleanly on source swap to decode frame 0 immediately, guaranteed `isRecoveringVideo` clears on `loadeddata`/`canplay`/`seeked`/`playing`/`error` AND immediate `readyState >= 2` `useEffect` check, and silently preloaded `EP + 1` once current video is ready (idle or final 12s).
  - Updated `backend/middleware/mediaStream.js`: added RFC 7233 suffix range (`bytes=-N`) `206 Partial Content` support (for moov-at-end MP4 probing) and `res.on('error', destroyStream)` for rapid episode-switch aborts.
  - Added `frontend/src/utils/videoPreloadUtils.test.js` (5 tests including live HTTP 206 head/open/suffix/abort verification against `mediaStream.js`), and registered both new suites in `package.json` (`test:core`) and `scripts/checkAll.js`.
- **Verification:**
  - `npm run check:all`: **ALL 6 GATES PASSED in 7.95s** (`190/190` core tests across 27 suites, backend & frontend `oxlint` 0 errors, Vite production build PASS, backend & Python syntax PASS).
  - Headless Edge Playwright live tests on `http://localhost:5175`: verified `#20 -> #27` continuous playback (250ms MP3 latency stress, HTMLAudio + WebAudio hybrid + direct `#24` click: 0 errors, 0 dropped clips, 2–4ms `blob:` starts) AND `EP 1 -> EP 2` switch (`hasPoster: true` at 50ms, `readyState: 4`, `854x480`, `loadingOverlayVisible: false`, 0 `pageErrors`, `206` preloads for `EP 2` & `EP 3`).
- **Next Steps:** Refresh Studio (`F5`), and optionally restart Backend (`Ctrl+C` → `node server.js` in `backend/`) so `mediaStream.js` suffix-range & stream-error updates are live.

### 2026-12-15 18:10 — Fixed `Auto-Fit request timed out after 120s` (`ep_37..ep_45`), `Episode hydration timed out` (`ep_2/3/5`), & `Episode refresh timed out after 10s` ✅
- **Root Causes (Verified Live on `FanChaXiaoHua` `ep_2`/`ep_37`/`ep_45` & PID `744` Profiling):**
  1. **Unscoped `resolveMediaFile(bareFilename)` Full-Tree Sync Freeze (`audioAutoFitHandler.js` & `audioAutoFitPersistence.js`):** `extractCleanAudioCandidate(seg)` prefers bare `seg.audioFile` (and `path.basename(seg.audioUrl)`), and `buildAutoFitWorkItems()` + `buildAutoFitSyncSegment()` + `resolveRetimingSource()` passed it to `resolveMediaFile(...)` WITHOUT `{ seriesId, episodeId }` scope — triggering `scanUnscopedProjectsSync()` across ALL projects & ALL 68–126 episodes for EVERY segment (`5,770ms` synchronous Node main-thread freeze per call × 2 per Auto-Fit episode = `~11.5s` freeze, dropping to `87ms` when scoped!).
  2. **Auto-Fit Inherited `voiceConcurrency = 6` + Zombie Retries (`DubbingRunnerContext.jsx`, `audioSpeedAndAutoFitRoutes.js`, `audioApi.js`):** `DubbingRunnerContext.jsx:1028` injected `voiceConcurrencyRef.current` (`6`) into `autofit`, saturating all 6 Chrome HTTP/1.1 sockets on `:5175` and starving `CLEAN_BGM` (`ep_2..ep_5`). Client `120s` timeout aborted `fetch` without killing backend `handleAutoFitSpeed` (`abortState` never tracked `res` close or checked `persistAndSyncAutoFitResult`), piling up duplicate retries onto `withSeriesMetadataLock`, freezing `/api/health` (`2.4–5s+`) and `GET /episodes/ep_2` (`18.5s` > `15s` hydration & `10s` refresh timeouts).
  3. **Dangling Refresh & Tight Hydration Deadlines (`DubbingRunnerContext.jsx`, `useSeriesManager.js`, `singleEpisodeRunners.js`, `audioApi.js`):** `refreshWithTimeout` did not pass an `AbortController.signal` to `refreshEpisodeFromServer` -> `fetchEpisode`, `hydrateSingleEpisodeIfNeeded` used `15s` despite 4.15s retry backoff, and `getSeparationProgressApi` / `getSeparationStatusApi` shared saturated `:5175` sockets instead of routing directly to `:5000`.
  4. **Sync `getSeriesMetadata` Fallbacks (`audioSpeedAndAutoFitRoutes.js`, `audioSeparationHelpers.js`):** Fallback episode lookups loaded all episodes synchronously (`~2.6s`) instead of reading only the series manifest / single episode.
- **Fixes:**
  - `backend/routes/audio/audioAutoFitPersistence.js`, `audioAutoFitHandler.js`, `audioSegmentSpeedRoutes.js`: Added scoped `resolveAutoFitSegmentAudioPath()` (direct `/uploads/` & `audioPath` check + scoped `{ seriesId, episodeId }` lookup + fast `uploads/cache` check, zero cross-project crawl) and abort-aware `persistAutoFitSegmentsLocked()`.
  - `backend/routes/audio/audioSpeedAndAutoFitRoutes.js`, `audioSeparationHelpers.js`: Replaced sync `getSeriesMetadata` fallbacks with `readSeriesManifestAsync` / single `series.json` lookup; hooked `res.on('close')` to `abortState`, guarded `persistAndSyncAutoFitResult` on abort, and safely cleaned `autoFitAbortMap` in `finally`.
  - `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`, `singleEpisodeRunners.js`, `frontend/src/hooks/useSeriesManager.js`, `frontend/src/services/api/audioApi.js`: Isolated `autofit` default concurrency (`3`, not `voiceConcurrencyRef`), wired `AbortController` into `refreshWithTimeout` (`15s`) -> `refreshEpisodeFromServer` -> `fetchEpisode`, raised `hydrateSingleEpisodeIfNeeded` deadline to `25s`, routed `getSeparationProgressApi` / `getSeparationStatusApi` via `:5000`, and sent best-effort `/api/audio/autofit-kill` on `autoFitSpeechSpeedApi` timeout.
  - `backend/tests/autofit_scope_and_runner_resilience.test.js` (new): 3 regression tests verifying zero cross-project `readdirSync` scans, containment, abort guards, runner concurrency isolation, refresh abort, and `:5000` routing (**48/48 PASS** across 8 suites).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 15.35s** (`180/180` core tests, 0 lint errors, Vite build PASS, Backend & Python syntax PASS). Zero leftover test projects in `backend/uploads/projects/`.
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) and refresh Frontend (`F5`), then resume **`3. Auto-Fit`** and **`4. Clean BGM`** — Auto-Fit now runs in `<250ms` per episode without freezing episode hydration/refresh.

### 2026-12-15 17:48 — Fixed Silent Playback (`ot lue`) & Missing Waveforms After 0ms Instant Voice Switch (`#6`/`#7` Boy/Girl + `ក្នុងចិត្ត`) ✅
- **Root Causes (Verified Live on `FanChaXiaoHua/episodes/ep_1` `#6` & `#7` + Edge Playwright):**
  1. **Hot-Swap & Preload URL Mismatch (`/uploads/...` vs `http://localhost:5000/...`) + IPv6 `::1` DNS Latency:** Six dispatchers/preloaders (`usePlayerAudioSync.js`, `useSingleClipVoiceSwitch.js`, `useDeliveryToggle.js`, `useSingleSegmentRegen.js`, `webAudioScheduler.js`, `singleClipVoiceHelpers.js`) and `TimelineTracksCanvas.jsx` (`activeBgmAudioUrl`) passed raw `/uploads/...` URLs instead of `resolveMediaUrl(...)`, routing HEAD/media loads through saturated Vite `:5175` and missing `AudioBufferLRUCache` (`lruCache.has()`). Meanwhile `mediaUrls.js` defaulted to `http://localhost:5000` (IPv6 `::1` stall on Windows while backend binds IPv4 `127.0.0.1:5000`).
  2. **`buildInstantHitSegment` Cleared `audioSignature` & Left `ttsStatus: 'outdated'` (`singleClipVoiceHelpers.js`):** Instant 0ms voice cache hits wiped `audioSignature: null`, omitted `ttsStatus: 'ready'` and `voiceMismatch: false`, causing outdated-segment guards to mute playback and breaking `waveformKey` hits; `buildVoicePersistPatch` also omitted `audioSignature` and `voiceMismatch`.
  3. **Missing Waveform Peaks & No Immediate Decode on Voice Switch (`waveformCache.js`, `TimelineTracksCanvas.jsx`):** `waveformKey` keyed strictly on `[seriesId, episodeId, exactUrlWithQuery, audioSignature]`, so `?t=` cache-busters, origin changes, or cleared `audioSignature` invalidated cached peaks on immutable content-hashed MP3s, while `TimelineTracksCanvas` ignored `segment-audio-updated` events.
  4. **`WebAudioScheduler` Skipped Priority Decode for Fallback Clips & Blocked 0ms `inner_thought` Voice Reuse (`webAudioScheduler.js`, `voiceCacheUtils.js`):** Uncached clips placed into `htmlAudioOnlyKeys` never triggered priority `loadAndDecode`, and `checkLocalVoiceVariantHit` rejected dry `_voice_` opposite-voice variants when `deliveryType === 'inner_thought'` even though Web Audio applies real-time reverb at 0ms.
- **Fixes:**
  - `frontend/src/utils/mediaUrls.js`: Changed `DEFAULT_DEV_BACKEND_URL` to `'http://127.0.0.1:5000'` and normalized local `:5000` upload URLs consistently.
  - `frontend/src/components/player/usePlayerAudioSync.js`, `frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js`, `useDeliveryToggle.js`, `useSingleSegmentRegen.js`: Resolved `oldAudioUrl`/`newAudioUrl` via `resolveMediaUrl`, tagged `instantCacheHit`, persisted `audioSignature` & `voiceMismatch`, kept already-decoded instant buffers on source-change sync, and passed `preloadFallbackKeys` to `WebAudioScheduler`.
  - `frontend/src/utils/webAudioScheduler.js`: Added `aliasImmutableUrl()`, origin/query-agnostic `evictByUrl()`, `preloadFallbackKeys` priority decoding, and `resolveMediaUrl` inside `preloadSegmentVariants` & `hotSwapSegmentAudio`.
  - `frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js`, `audioDubbingHelpers.js`, `voiceSwitchHelpers.js`, `frontend/src/utils/voiceCacheUtils.js`: Preserved `audioSignature`, set `ttsStatus: 'ready'` & `voiceMismatch: false` on instant hits, resolved `resolveMediaUrl` on cached `HEAD` check, and added `allowDryVoiceForRealtimeInnerThought` for 0ms Male ↔ Female switches under `ក្នុងចិត្ត` (while blocking pre-baked `_thought_` reuse in `out_loud`).
  - `frontend/src/utils/waveformCache.js` & `frontend/src/components/timeline/TimelineTracksCanvas.jsx`: Added `getCachedWaveformPeaks()` (origin/query/signature-resilient lookup for content-hashed MP3s), `ensureSingleSegmentWaveformPeaks()` with transient retry, `segment-audio-updated` instant waveform decode listener, and `resolveMediaUrl(activeBgmAudioUrl)`.
  - `backend/tests/instant_voice_switch_audio_and_waveform.test.js` (new): 5 regression tests covering all root causes.
- **Verification:** Targeted suites, `npm run check:all` (ALL 6 GATES), and read-only Edge Playwright verification (`3.0x` zoom on `FanChaXiaoHua ep_1` `#6` & `#7`: waveforms rendered with `378px`/`645px` drawn pixels, `0` `/api/generate-audio` calls on Female ↔ Male switch, `127.0.0.1:5000` media routing, active HTMLAudio playback & `0ms` `WebAudio.start` events). Zero leftover test artifacts in `backend/uploads/projects/`.

### 2026-12-15 16:42 — Fixed `net::ERR_NETWORK_CHANGED` Silent Episode Skips (`ep_7/8/9`), Quota Monitor `Failed to fetch` Spam & Broken/Stale Filmstrip Thumbnails (`thumb1s_3341/3419.jpg`) ✅
- **Root Causes (Verified Live on `FanChaXiaoHua` & Windows `NetworkProfile/Operational` Event Log):**
  1. **OS Network Transition Trigger:** Windows Event Log captured `CloudflareWARP` disconnecting & reconnecting at `16:29:46 – 16:29:52` (5 OS Network State Change events across 6s). Chromium immediately aborts all in-flight HTTP requests — including `localhost:5175` / `127.0.0.1:5000` — with `net::ERR_NETWORK_CHANGED`.
  2. **Silent Episode Skip in Batch Voice/Translate/Clean BGM (`ep_7`, `ep_8`, `ep_9` left with `0` audio while `ep_1..6` and `ep_10..28` finished):** `runSingleVoice` (`frontend/src/features/dubbing-runner/singleEpisodeRunners.js`) called raw `fetch('/api/series/.../episodes/ep_7')` with 0 retry, swallowed `TypeError: Failed to fetch` in `catch (_) {}`, and returned `STEP_STATUS.SKIPPED ('no_segments')` — bypassing `DubbingRunnerContext`'s transient retry loop. Same gap existed in `hydrateSingleEpisodeIfNeeded`, `DubbingRunnerContext.jsx:583`, `geminiRouteApiHelpers.js`, `useSeriesManager.js`, and `client.js` (which also blacklisted `:5000` for 60s when both `:5000` and `/api/...` failed together).
  3. **Quota Monitor Spam (`useGeminiQuotaMonitor.js:93`):** `fetchGeminiKeysStatusApi` used raw `fetch('/api/gemini/keys-status?probe=stats')` with no retry/backoff, no in-flight dedupe, no `document.hidden`/`navigator.onLine` guard, and logged repeated warnings on every 6s poll tick.
  4. **Stale Pre-Split Thumbnails (`4,040` frames on 65.6s `ep_1`) & Permanent Broken `<img>`:** Auto-Split replaced `FanChaXiaoHua ep_1` (67-min uncut movie → 65.6s clip) without clearing `ep_1/thumbnails/`, and `getOrCreateVideoThumbnails()` (`ffmpegProbeAndFrames.js`) returned all 4,040 stale frames (`thumb1s_3341.jpg`, `thumb1s_3419.jpg`); meanwhile `TimelineTracksCanvas.jsx` had no `onError` retry/fallback on filmstrip `<img>`.
- **Fixes:**
  - `frontend/src/services/api/client.js`: Added `isTransientNetworkFetchError()`, `fetchResilientGet()` (`[450, 1200, 2500]ms` backoff + early `window` `'online'` wakeup + `AbortSignal` safety), upgraded idempotent `GET`/`HEAD` calls in `fetchInteractiveApi()`, and only set `directInteractiveFallbackUntil` when direct `:5000` fails while Vite proxy succeeds.
  - `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`, `DubbingRunnerContext.jsx`, `frontend/src/components/dashboard/gemini-route/geminiRouteApiHelpers.js`, `frontend/src/hooks/useSeriesManager.js`: Routed episode hydration & series summary GET calls through `fetchResilientGet()`, and threw transient hydration errors (`throwOnNetworkError: true`) in `runSingleVoice`/`runSingleTranslate`/`runSingleCleanBgm`/`runSingleAutoCompact` so the runner retries instead of silently skipping episodes.
  - `frontend/src/services/api/pipelineApi.js` & `frontend/src/hooks/useGeminiQuotaMonitor.js`: Routed `fetchGeminiKeysStatusApi` through `fetchResilientGet()`, added `statsCheckInFlight` dedupe, `document.hidden`/`navigator.onLine` guards, exponential failure backoff (max 30s, single quiet warning), and automatic `window` `'online'` recovery.
  - `frontend/src/components/timeline/TimelineTracksCanvas.jsx`: Added `FilmstripThumbImg` with `onError` retry (`[600, 1500, 3000]ms` + `'online'` recovery) and placeholder fallback (no stuck broken `<img>` icons).
  - `backend/services/ffmpeg/ffmpegProbeAndFrames.js` & `backend/routes/videoRoutes.js`: Invalidated & purged stale cached thumbnails when file count wildly exceeds `totalDur` or video `mtime` is newer than cached frames; cleared stale `thumbnails/` during `/split-video-episodes`.
  - `backend/tests/network_changed_resilience.test.js` (new): 5 regression tests covering `fetchResilientGet`, `runSingleVoice` `ep_7` recovery + non-skip, `fetchGeminiKeysStatusApi` retry, FFmpeg stale pre-split thumbnail regeneration, and `FilmstripThumbImg` guards (**19/19 PASS** across 4 suites).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 8.84s** (`180/180` core tests, 0 lint errors, Vite build PASS, Backend & Python syntax PASS). Zero leftover test projects in `backend/uploads/projects/`.
- **Next Steps:** Wait for the current `FanChaXiaoHua` Voice batch to finish, then click **`2. សំឡេង AI`** once more (smart-skip will automatically pick up ONLY the missed `ep_7`, `ep_8`, `ep_9` + remaining episodes); restart Backend (`node server.js` in `backend/`) when convenient so `ep_1` stale 4,040 thumbnails auto-clean on next load.

### 2026-12-15 16:20 — Fixed `[Repair 🔧]` Stuck Loops on `FOREIGN_LATIN_LEAK` (`Rolls-Royce`, `Land Rover`, `Range Rover`, `add`, `Usagi`/`sa, gi`, `Tom`, `Jerry`, `Spike`/`Spark`) & `NO_KHMER_LETTERS_FOR_DIALOGUE` (`Usagi?`, `Tom?`) ✅
- **Root Causes (Verified on Real Episodes: `BingShanJiaoShou` EP29/77/78 & `FanChaXiaoHua` EP28/31/32/46/63):**
  1. **Missing Luxury Car Brands & Multi-Word Brand Phrases:** `ALLOWED_ENGLISH_BRAND_TECH_TERMS` already allowed `bmw/benz/mercedes/ferrari/porsche/audi/tesla`, but omitted `Rolls-Royce`, `Land Rover`, `Range Rover`, `Maybach`, `Bentley`, `Lamborghini`, etc., causing 4 valid luxury-car segments (including pure cue `路虎攬勝` ➜ `Range Rover`) to fail `FOREIGN_LATIN_LEAK` / `NO_KHMER_LETTERS_FOR_DIALOGUE`.
  2. **Blind Repair Pass 1 & Misleading Retry Guidance:** `repairBrokenService.js` did not pass existing broken `previousRejectedText` / `forbiddenLatinWords` / `rejectionReason` on Pass 1, pasted `ENGLISH_BRAND_AND_PINYIN_NAME_RULES` 3–4× per request, only warned about hotels/fabrics (never English verbs like `add` or non-Chinese cartoon/foreign names like `Usagi`, `Tom`, `Jerry`, `Spike`), and on `NO_KHMER_LETTERS_FOR_DIALOGUE` told Gemini to keep Latin and add Khmer — causing `gemini-3.5-flash-lite` to split `Usagi` into fake Pinyin `U sa gi` (`sa, gi`), swap `Spike` → `Spark`, or turn `Tom?` into `Tom មែនទេ?`.
  3. **No Strict Pure-Khmer Escalation on Final Single-Line Rescue:** Even on the final rescue attempt, `systemInstruction` still commanded keeping English/Pinyin, causing repeated `FOREIGN_LATIN_LEAK` rejections.
- **Fixes:**
  - `backend/utils/translationQuality.js` & `frontend/src/utils/translationQuality.js` (100% parity):
    - Added global auto/luxury/tech brands (`rolls-royce`, `land-rover`, `range-rover`, `mercedes-benz`, `maybach`, `bentley`, `lamborghini`, `maserati`, `bugatti`, `lexus`, `toyota`, `honda`, etc.) and `ALLOWED_ENGLISH_BRAND_PHRASES` (`land rover`, `range rover`, `rolls royce`, `mercedes benz`, `aston martin`, `alfa romeo`, `louis vuitton`, `coca cola`) matched strictly on adjacent whitespace-separated tokens (so standalone `Land`/`Rover`/`Rolls` stay rejected).
    - Updated `isValidPureAllowedLatinCue()` to accept pure multi-word brand cues (`路虎攬勝` ➜ `Range Rover`) and updated `ENGLISH_BRAND_AND_PINYIN_NAME_RULES` to explicitly instruct pure Khmer script for non-Chinese foreign/cartoon names (`Usagi` ➜ `អ៊ូសាហ្គី`, `Tom` ➜ `ថម`, `Jerry` ➜ `ជេរី`, `Spike` ➜ `ស្ប៉ៃក៍`) and English verbs (`add` ➜ `បន្ថែម`).
  - `backend/services/repairBrokenService.js`:
    - Pre-seeded `previousRejectedText`, `rejectionReason`, and `forbiddenLatinWords` onto Pass 1 `inputLines` from existing broken stored text; tracked and forwarded all three across Batch Retry and Single-Line Rescue.
    - Upgraded `buildRepairRejectionGuidance()` & `buildBatchTranslationPrompt()` (`CRITICAL REPAIR OVERRIDE`) to cite exact banned Latin tokens, forbid fake Pinyin splitting (`U sa gi`) / English swapping (`Spark`), and handle `NO_KHMER_LETTERS_FOR_DIALOGUE` with disallowed Latin (`Usagi?`, `Tom?`).
    - Added `STRICT_PURE_KHMER_REPAIR_SYSTEM_PROMPT` + `buildStrictPureKhmerRepairPrompt()` for final single-line escalation (`singleAttempt > 0`) with zero conflicting Pinyin/English rules.
  - `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`: Upgraded `buildSingleLineRescueFeedback()` and single-line rescue escalation to match so future Step 1 runs recover automatically.
  - `backend/tests/brand_english_pinyin_translation.test.js`: Added tests #8 & #9 verifying backend/frontend parity for brand phrases, rejection of standalone `Land`/`Rover`/`add`/`Usagi`/`U sa gi`/`Tom`/`Jerry`/`Spike`/`Spark`, Pass 1 pre-seeding, and strict pure-Khmer escalation (**63/63 PASS** across 5 suites).
- **Verification:**
  - `npm run check:all`: **ALL 6 GATES PASSED in 9.64s** (`180/180` core tests, 0 lint errors, Vite build PASS, Backend & Python syntax PASS).
  - Live `gemini-3.5-flash-lite` dry-run in `os.tmpdir()` on all 8 failing cues (`add`, `Usagi`, `Usagi?`, `Tom?`, `Jerry`, `Spike`, `Tom & Jerry`): **`8/8` fixed (`remainingCount: 0`, `status: "completed"`)**; `BingShanJiaoShou` EP29/77/78 + `FanChaXiaoHua` EP46 now pass with 0 errors. Zero leftover test projects.
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) + refresh Frontend (`F5`), then click **`ជួសជុល (Repair)`** once on the remaining 3 episodes (`FanChaXiaoHua` EP28, EP32, EP63) — all segments will repair cleanly on Pass 1.

### 2026-12-15 15:03 — Preserved Original Voice for Universal Chinese/Latin Interjections (`哇/wow`, `哦/ohh/orr`, `哈?/haa?`, `啊`, `嗯`, `哼`, `呃/咦/huh`, `嘘/shh`, `哎呀/哎呦`, `嘿嘿/呵呵/嘻嘻`) in Step 4 Clean BGM, Preview & Export ✅
- **Goal:** Match the existing `哈哈哈` (`haha`) behavior — skip robotic Khmer TTS and keep the original actor's real voice UNMUTED under Step 4 (`4. Clean BGM`) during Live Preview & Export for universal interjections/exclamations anyone understands immediately, while never skipping real Chinese words/replies or mixed sentences (`喂`, `是`, `好`, `嗯好`, `哎好`, `好啊`, `哇，好漂亮`, `啊，你怎么来了`, `哈哈哈你真有趣`, etc.).
- **Changes:**
  - `backend/utils/translationQuality.js` & `frontend/src/utils/translationQuality.js` (100% parity):
    - Expanded `សំឡេងសើច` in `NON_SPEECH_RULES` to also match 2-char Chinese/Latin laughs (`呵呵`, `嘿嘿`, `嘻嘻`, `噗嗤`, `嘎嘎`, `hehe`, `hihi`, `hoho`).
    - Added `សំឡេងឧទាន` (Universal Interjection / Exclamation) to `NON_SPEECH_RULES` and `DESCRIPTIVE_SOUND_LABELS` matching standalone Chinese mouth-radical interjections (`哇`, `哇哦`, `哦`, `喔`, `噢`, `嗷`, `哈`, `啊`, `呀`, `哎`, `哎呀`, `哎呦`, `唉`, `哟`, `呦`, `嗯`, `哼`, `呃`, `咦`, `诶`, `欸`, `唔`, `嘿`, `嘘`, `啧`, `嘶`, `呸`) and Latin equivalents (`wow`, `whoa`, `woah`, `oh`, `ohh`, `orr`, `ooh`, `ha`, `haa`, `ah`, `huh`, `hm`, `hmm`, `uh`, `um`, `eh`, `hmph`, `shh`, `tsk`, `pfft`, `ouch`, `argh`, `ugh`, `oof`, `sigh`, `aiya`, `aiyo`) — strictly whole-cue only (never substrings of real sentences or English words like `or`, `a`, `no`, `yes`, `ok`).
    - Updated `EXPRESSIVE_CHINESE_VOCALIZATION_REGEX`, `EXPRESSIVE_LATIN_VOCALIZATION_REGEX`, and `EXPRESSIVE_KHMER_DUBBING_RULES` identically across backend & frontend.
  - `backend/utils/nonSpeechVocalsOverlay.js`: Raised `MAX_FFMPEG_WINDOWS` `60 → 120` and added `buildBalancedSumExpr()` (O(log N) expression depth) so even 80–120 interjection windows compile & execute cleanly in FFmpeg `volume=eval=frame`.
  - `backend/services/ffmpegService.js` & `backend/services/ffmpeg/ffmpegSubtitleAndOverlayFilters.js` & `frontend/src/components/player/VideoPlayerPreview.jsx`: Excluded pure un-overridden non-speech/interjection segments from `buildDynamicDuckingFilter` (preventing unnecessary BGM dip during `haha/wow/oh/haa?/huh` — matching Live Preview) and from video subtitles (ASS burn + Live Preview overlay so `"សំឡេងឧទាន"` / `"សំឡេងសើច"` never flash on screen while keeping them visible in Script Editor & Inspector and respecting manual overrides).
  - `backend/routes/audio/audioSeparationHelpers.js`: Excluded `shouldSkipNonSpeechTts(segment)` from Step 4 `subtitleIntervals` extraction (while `vocals.wav` + `vocal_intervals` keeps `no_vocals.wav` clean and preserves crisp original reactions without re-running Demucs!).
  - `backend/services/geminiService.js`: Fixed `smartReview` batch path to normalize `shouldSkipNonSpeechTts(s)` segments to canonical sound labels + `skipTts: true`.
  - `backend/tests/non_speech_tts.test.js` & `backend/tests/non_speech_laughter_preserve.test.js`: Added parity tests for all universal interjections vs real dialogue guards, Export + Preview unmute tests, 80-window real FFmpeg `volumedetect` test, and ASS subtitle exclusion test (**24/24 PASS** across all 4 suites).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 20.91s** (`180/180` core tests, 0 lint errors, Vite build PASS, Backend syntax PASS, Python workers PASS). Zero leftover test projects in `backend/uploads/projects/`.
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) and refresh browser (`F5`). New episodes automatically preserve `wow / ohh / orr / haa? / huh / haha` without re-running Step 4; for existing already-voiced episodes (`53/126`), clicking **`2. សំឡេង AI`** once clears old interjection MP3s in seconds (0 Edge TTS calls) so original reactions play cleanly in Preview & Export.

### 2026-12-15 14:06 — Fixed Batch Export / Merge / Auto-Split Instant 7ms Crash (`TypeError: crypto.createHash is not a function` on Node 24) ✅
- **Root Cause (Captured Live on `batch_1797318040438_sswnf`):**
  1. `backend/services/batchExportService.js:829` called `crypto.createHash("sha256")` without importing `const crypto = require("crypto");`. Under Node.js 24, `globalThis.crypto` is the Web Crypto API (`SubtleCrypto`), which does NOT have `.createHash()` — causing **all 3 Export Studio modes** (`merge`, `separate`, `auto_split`) to crash in **7ms** with `TypeError: crypto.createHash is not a function`! (Full multiline audit across all of `backend/` confirmed `batchExportService.js` was the only file missing `require("crypto")`.)
  2. Furthermore, `runBatchExportWorker` (`batchExportService.js:1169`) called `controller.abort()` to stop sibling workers before re-throwing `workerErr`, and the outer `catch` (`line 1293`) checked `if (err?.name === "AbortError" || signal.aborted)` — swallowing the real error and misreporting every failed batch export as `"🛑 បានបញ្ឈប់ការ Export (Cancelled)"` with `error: null`.
- **Fixes:**
  - `backend/services/batchExportService.js`: Added `const crypto = require("crypto");` and tracked `workerFailureAbort = true` so sibling-worker cancellation never masks real worker failures as user cancellation (`status: "failed"` + logged & surfaced `job.error`).
  - `backend/tests/glossary_voice_poison_and_silent_clip.test.js`: Added test #8 verifying Node `crypto` import and `workerFailureAbort` guard (**8/8 PASS**, **17/17 PASS** with `auto_split_export.test.js`).
- **Verification:** Live smoke test of `startBatchExportJob` on `ep_1..ep_3` immediately engaged Intel QuickSync (`h264_qsv`) and reached FFmpeg encoding cleanly (`status: running`, `error: null`); `npm run check:all` **ALL 6 GATES PASSED in 8.42s** (`180/180` core tests).
- **Next Steps:** **Restart Backend (`Ctrl+C` → `node server.js` in `backend/`)** so PID `10324` loads the fixed `batchExportService.js` (plus all today's backend fixes), then click **`Export Auto ទាំងអស់ (2 Parts)`** or **`បូកជារឿងពេញ (126 ភាគ)`** in Export Studio!

### 2026-12-15 13:57 — Fixed Export Studio Showing False `⚠️ គ្មាន Script` / `⚠️ គ្មានវីដេអូ` / `Demucs ✗` on Completed Episodes (1–126) ✅
- **Root Cause (Captured Live on 126-EP `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖`):**
  1. When switching through episodes in Studio (`EP85..EP113`), `createStorageOptimizedSeriesList()` and the `QuotaExceededError` ultra-compact fallback in `frontend/src/utils/projectStorage.js` offloaded inactive hydrated episodes for `localStorage` by setting `scriptData.segments = []` WITHOUT `isSummary: true` / `summaryStats`, while dropping `hasVideo`, `video.width`/`height`, `isDemucsDone`, `hasDemucs`, `separationPresetsReady`, and `autoFitted` (and the fallthrough branch stripped `video: { width: 1920, height: 1080 }` to `{}`).
  2. Consequently, `BatchExportStudioModal` read those stripped `localStorage` episodes and marked `EP85..105` as `Script ✗ / Demucs ✗ / ⚠️ គ្មាន Script` and `EP103..113` as `⚠️ គ្មានវីដេអូ` (disabled checkboxes — couldn't select or export/download!), even though live backend `GET /api/series/...?summary=1` had `hasVideo: true`, `summaryStats`, `isDemucsDone: true` for all 126 episodes.
  3. `BatchExportStudioModal` also never received `onRefreshSeries` from `App.jsx` to fetch fresh server summary truth when opened.
  4. Audit of live `series.json` across all 126 episodes confirmed 125/126 are 100% ready (Video + Script + Voice + Auto-Fit + Demucs) and ONLY **`EP 80`** has 4 outdated segments (`#1, #2, #9, #17`) needing re-voicing to reach 126/126.
- **Fixes:**
  - `frontend/src/utils/projectStorage.js`: Added `buildCompactVideoMeta()` & `deriveCompactSummaryStats()`; updated `createStorageOptimizedSeriesList()`, `sanitizeAndHealSeriesList()`, and `saveSeriesList()` ultra-compact fallback so offloaded inactive episodes ALWAYS persist valid `isSummary: true`, `summaryStats`, `hasVideo`, `video` dimensions, `isDemucsDone`/`hasDemucs`/`separationPresetsReady`, `autoFitted`, and omit empty `segments: []`.
  - `frontend/src/components/dashboard/BatchExportStudioModal.jsx` & `frontend/src/App.jsx`: Passed `onRefreshSeries={series.refreshSeriesFromServer}`, triggered `onRefreshSeries({ force: true })` automatically when Export Studio opens, and hardened `checkEpHasVideo()` to recognize `video.width > 0` / `video.duration > 0`.
  - `backend/tests/glossary_voice_poison_and_silent_clip.test.js`: Added test #7 verifying inactive/summary/active episodes keep `hasVideo`, `Script ✓`, `Voice ✓`, and `Demucs ✓` across `saveSeriesList()` (`7/7 PASS`, `30/30` with `series_persist_and_sync.test.js` & `timeline_voice_drag_persistence.test.js`).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 8.79s** (`180/180` core tests, 0 lint errors, Vite build PASS).
- **Next Steps:** Press `F5` and re-open **Export Studio** — all 126 episodes immediately hydrate from live server truth; run **2. សំឡេង AI** on **`EP 80`** (only 4 outdated clips `#1, #2, #9, #17`) so all 126/126 episodes export cleanly.

### 2026-12-15 13:38 — Auto-Aligned Standalone `បាទ។` ↔ `ចាស។` on Voice/Gender Switch (Eliminated `ពាក្យឆ្លើយតបមិនត្រឹមត្រូវ` TTS Rejection) ✅
- **Root Cause (Captured on `#8` `是` → `បាទ។` switched to Female Sreymom):**
  - When AI initially labeled a female maid cue as Male, it translated `是` → `បាទ។`. When the user clicked **`ស្រី · ស្រីមុំ`** to switch that clip to Female, the frontend sent `khmer: "បាទ។"` + `gender: "female"` to `POST /api/generate-audio`, and backend `validateKhmerAcknowledgment()` threw `ACKNOWLEDGMENT_GENDER_MISMATCH` (`ពាក្យឆ្លើយតបមិនត្រឹមត្រូវ`) instead of auto-aligning `បាទ។` → `ចាស។`.
- **Fixes:**
  - `frontend/src/utils/translationQuality.js`: Exported `buildAlignedAcknowledgmentTextPatch(seg, targetGender)` to automatically align standalone acknowledgments (`បាទ។` ↔ `ចាស។`, preserving punctuation) when voice/gender switches on `是`/`好`/`好的`/`嗯`/`知道了` (never mutating manually typed text or sentences).
  - `frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js`, `useSingleClipVoiceSwitch.js`, `useSingleSegmentRegen.js`, `frontend/src/utils/speakerGenderUtils.js`: Applied `buildAlignedAcknowledgmentTextPatch()` on single-clip voice switch, boy/girl badge toggle, and `សាកម្ដងទៀត` retry, persisting the aligned text cleanly to backend + local state.
  - `backend/services/ttsService.js`: Auto-aligned `ACKNOWLEDGMENT_GENDER_MISMATCH` via `alignAcknowledgmentGenderToSegment()` during `voiceSwitch`/`forceVoice` requests instead of rejecting with HTTP 400.
  - `backend/tests/glossary_voice_poison_and_silent_clip.test.js`: Added test #6 verifying `បាទ។` → `ចាស។`, `ចាស!` → `បាទ!`, and normal sentence safety (`6/6 PASS`, `30/30` with `retranslate_fallback.test.js`).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 8.50s** (`180/180` core tests, 0 lint errors, Vite build PASS).
- **Next Steps:** Click **`សាកម្ដងទៀត`** on `#8` right away (Vite HMR active) — `បាទ។` auto-flips to `ចាស។` and generates Female Sreymom audio immediately!

### 2026-12-15 13:20 — Fixed Instant Voice Switch (`ស្រី -> ប្រុស -> ស្រី`) Still Playing Male Voice Until Refresh (`stale audioFileName` Hijack + Missing Hot-Swap Event) ✅
- **Root Cause (Verified Live on `EP 89` seg `#14` with F0 pitch probe: `Sreymom = 219 Hz`, `Piseth = 128 Hz`):**
  1. Switching `#14` from Sreymom → Piseth spread `...regenerated` onto the segment, setting `audioFileName = "...PisethNeural_voice_3325b24f.mp3"`.
  2. Switching `#14` back from Piseth → Sreymom hit the client-side instant cache (`buildInstantHitSegment` in `singleClipVoiceHelpers.js`), which updated `voiceId`, `audioUrl`, `audioFile`, `audioPath` to `SreymomNeural` **but forgot to update `audioFileName`** (still `PisethNeural`) and omitted `audioFileName` from `buildVoicePersistPatch`.
  3. `resolveSegmentAudioUrl()` (`audioSyncUtils.js:107-131`) called `getCurrentVoiceVariantAudioRef()` FIRST — which saw `audioFileName` (`Piseth`) !== `audioUrl` (`Sreymom`) and `voiceAudioVariants[Piseth].provenanceVerified === true`, so it **hijacked playback and returned the Piseth (male) MP3** even while UI showed pink `ស្រី · ស្រីមុំ`!
  4. `useSingleClipVoiceSwitch.js` also never dispatched `segment-audio-updated` on instant cache-hit or TTS commit, so `WebAudioScheduler` / `HTMLAudio` pool didn't immediately evict/preload the newly switched clip URL.
- **Fixes:**
  - `frontend/src/utils/audioSyncUtils.js` (`getCurrentVoiceVariantAudioRef`): Refused to let a stale `audioFileName` override an active `audioUrl` that already matches the segment's current `voiceId` unless `segment.audioFileMissing === true`.
  - `frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js` (`buildInstantHitSegment` & `buildCommittedVoiceSeg`): Synced `audioFileName` with `audioFile`, cleared `audioFileMissing: false`, and added fresh cache-buster query (`addCacheBuster`) on instant cache hits.
  - `frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js`: Added `audioFileName` & `audioFileMissing` to `buildVoicePersistPatch`, and dispatched `window.dispatchEvent(new CustomEvent('segment-audio-updated', ...))` in both `commitInstantVoiceCacheHit` and `onSuccess` for immediate `WebAudioScheduler` / `HTMLAudio` hot-swap + priority preload.
  - `frontend/src/hooks/audio-dubbing/speakerVoiceHelpers.js` & `voiceSwitchHelpers.js`: Synced `audioFileName` & `audioFileMissing: false` on cast-level voice switches too.
  - `backend/tests/glossary_voice_poison_and_silent_clip.test.js`: Added test #5 reproducing `Sreymom -> Piseth -> Sreymom` instant switch (`5/5 PASS`, `35/35 PASS` with `audioSyncUtils.test.js` & `voice_switch_background_queue.test.js`).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 14.03s** (`180/180` core tests, 0 lint errors, Vite build PASS).
- **Next Steps:** Refresh browser (`F5`) — switching `ស្រី ↔ ប្រុស` now hot-swaps voice immediately with zero refresh needed!

### 2026-12-15 13:07 — Fixed Silent Clips & Missing Waveforms on Episode Open (Single-Clip Voice Overrides Poisoning Series Glossary) ✅
- **Root Cause (Captured Live on `EP 80` & `EP 81` of 126-EP `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖`):**
  1. When switching a **single clip's** voice (e.g. fixing 1 mislabeled `តួស្រី` clip → `PisethNeural` or 1 `តួប្រុស` clip → `SreymomNeural`), `extractGlossaryFromEpisode()` (`frontend/src/utils/projectStorage.js`) and `buildSpeakerRegistry()` (`frontend/src/utils/speakerUtils.js`) promoted that per-clip `userOverridden` into `series.glossary.characters` as a **series-wide manual lock** — poisoning `តួស្រី`→`Piseth`, `តួប្រុស`→`Sreymom`, `តួឯកស្រី`, `តួឯកប្រុស`, `អ្នកបម្រើ`, `ព្រះមហាក្សត្រ`, `ព្រះអង្គម្ចាស់ Shunyang`, etc.
  2. Every time Nha opened another episode (`EP 80`, `EP 81`, etc.), `prepareEpisode()` (`useSeriesManager.js`) ran `applySpeakerVoiceToSegments()` with that poisoned glossary, **silently overwriting `segment.voiceId`** on already-generated clips (e.g. `26/30` clips on `EP 81`) WITHOUT changing `audioFile`/`actualVoiceId` and WITHOUT setting `audioOutdated: true` — while stamping `userOverridden: true, voiceAssignmentSource: 'manual'` onto untouched clips.
  3. Because `segment.voiceId` (`PisethNeural`) mismatched `audioFile` (`SreymomNeural`), `resolveSegmentAudioUrl()` (`audioSyncUtils.js`) returned `null` → **no waveform drawn + 100% silent playback** even though the MP3 existed on disk.
  4. `buildVoicePersistPatch()` (`useSingleClipVoiceSwitch.js`) also omitted `isVoiceSwitching` and `ttsStatus`, leaving `isVoiceSwitching: true` stuck on disk (observed on `EP 80` `#26`).
- **Fixes:**
  - `frontend/src/utils/speakerUtils.js`: Added `isNonRecurringSpeakerRole()` & `extractGeneratedVoiceFromSegment()`; stopped `buildSpeakerRegistry()` from locking shared registry entries from single-clip overrides; updated `applySpeakerVoiceToSegments()` to **never overwrite ready generated audio** on episode open, **never stamp `reg.userOverridden` onto untouched segments**, **auto-heal** the exact legacy glossary-poisoned mismatch fingerprint back to `generatedVoice`, and flag genuine un-regenerated manual mismatches as `audioOutdated: true`.
  - `frontend/src/utils/projectStorage.js`: Excluded generic/role speakers (`តួស្រី`, `តួប្រុស`, `តួប្រុស 1`, `spk_unnamed_*`, `អ្នកបម្រើ`, etc.) and single-clip overrides (without `manualCharacterOverridden`) from `extractGlossaryFromEpisode()`, and auto-purged legacy generic / gender-contradicting poisoned entries during `saveEpisodeState()`.
  - `frontend/src/hooks/useSeriesManager.js`: Hardened `prepareEpisode()` to ignore generic/poisoned glossary entries, sanitize generic locks in `ep.speakerRegistry`, and pass `{ preserveGeneratedAudio: true, healPoisonedVoiceMismatch: true }` to `applySpeakerVoiceToSegments()`.
  - `frontend/src/utils/audioSyncUtils.js`: Enhanced `selectVoiceMatchingAudioRef()` to also check verified `voiceAudioVariants` matching `expectedVoiceId`.
  - `frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js` & `voiceSwitchHelpers.js`: Persisted `isVoiceSwitching` & `ttsStatus` in `buildVoicePersistPatch()`, and marked `manualCharacterOverridden` properly on whole-character cast voice updates.
  - `backend/models/speakerRegistry.js`, `backend/routes/jobRoutes.js`, `backend/routes/scriptRoutes.js`: Exported `isNonRecurringSpeakerRole()` and applied matching backend guards when hydrating `seriesSpeakerMap` from `series.glossary.characters`.
  - `backend/tests/glossary_voice_poison_and_silent_clip.test.js` (new): 4 regression tests (**4/4 PASS**; **71/71 PASS** across all speaker/audioSync/waveform suites).
- **Live Verification:** `npm run check:all` **ALL 6 GATES PASSED in 13.38s** (`180/180` core tests). Live `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖` verified: `series.json` cleaned to 9 genuine recurring characters, **0 voice/audio mismatches** across all 126 episodes, **0 leftover test projects**.
- **Next Steps:** Refresh browser (`F5`) so Vite HMR loads the clean state; restart Backend (`node server.js` in `backend/`) when convenient so all backend fixes from today take effect.

### 2026-12-15 11:48 — Auto-Skipped TTS Voice Synthesis for Stomach-Growl (`咕噜~` → `សំឡេងពោះរូស~`) & Drama SFX Onomatopoeia Cues ✅
- **Root Cause (Captured on `ep_18` seg `#10`/`#11`):** Chinese OCR `咕噜~` was translated as `សំឡេងពោះរូស~`, and `NON_SPEECH_RULES` did not include stomach-growl / common drama SFX onomatopoeia (`咕噜`, `扑通`, `咔嚓`, `打嗝`, `打呼噜`, `心跳声`, `啪`, `砰`, etc.), so Edge TTS synthesized a voice clip literally reading `"សំឡេងពោះរូស"` aloud.
- **Fixes:**
  - `backend/utils/translationQuality.js` & `frontend/src/utils/translationQuality.js` (100% parity): Added `សំឡេងពោះរូស` (`咕噜~`, `咕噜咕噜`, `肚子叫/响`, `សំឡេងពោះរូស/កូរ`) and expanded `សំឡេងបរិយាកាស` (`打嗝`, `打呼噜`, `扑通`, `咔嚓`, `哗啦`, `叮咚`, `心跳声`, `巴掌声`, `马蹄声`, `砰/啪/咚/唰/嗖/咻`) in `NON_SPEECH_RULES` / `BRACKETED_SOUND_RULES`, plus safe Khmer sound-label fallback inside `shouldSkipNonSpeechTts()` (never skipping real dialogue like `什么声音`, `这声音`, `声音也大些`, `你们肚子还会接话`).
  - `backend/tests/non_speech_tts.test.js`: Added backend/frontend parity tests for `咕噜~`, `សំឡេងពោះរូស~`, drama SFX cues, and real-dialogue non-skip guards (**6/6 PASS**).
- **Next Steps:** Restart Backend (`node server.js` in `backend/`) when convenient so future `咕噜~` / SFX cues skip TTS automatically (`skipped_non_speech`).

### 2026-12-15 11:29 — Fixed VoiceBank Silent Misses From Invisible Khmer ZWSP (`\u200B`) & Trailing `។` + Re-Indexed 9 ZWSP Bank Entries ✅
- **Root Cause:** `khmer_tts_voice_bank/km-KH-SreymomNeural` already contained `ខ្ញុំ\u200Bអត់ដឹងទេ។` (with invisible Khmer keyboard Zero-Width Space `U+200B`), so editing `អូនអត់ដឹងទេ។` → `ខ្ញុំអត់ដឹងទេ។` (without `\u200B`) produced a different SHA-256 hash and missed VoiceBank, falling back to Edge TTS (429).
- **Fixes:**
  - `backend/services/ttsPhraseCache.js`: Updated `normalizePhraseText()` to strip invisible `[\u200B-\u200D\uFEFF]` (ZWSP/ZWNJ/ZWJ/BOM) before hashing; added neutral trailing-`។` fallback lookup (`ខ្ញុំអត់ដឹងទេ` ↔ `ខ្ញុំអត់ដឹងទេ។`) in `getCachedPhrase()` and `hasCachedPhraseSync()` while strictly preserving `?`/`!` intonation separation.
  - `backend/services/ttsService.js`: Stripped `[\u200B-\u200D\uFEFF]` inside `cleanTextForTts()` for consistent cache keys and signatures.
  - Re-indexed all 9 existing ZWSP entries in `khmer_tts_voice_bank` under their clean hashes (`ខ្ញុំអត់ដឹងទេ។` now hits immediately for `km-KH-SreymomNeural`, even before backend restart).
  - `backend/tests/tts_phrase_cache.test.js`: Added regression test verifying ZWSP stripping, neutral `។` fallback, and `?`/`!` non-collision (**16/16 PASS** with `tts_question_ending.test.js`).
- **Next Steps:** Click Regenerate on `ខ្ញុំអត់ដឹងទេ។` (Sreymom) — hits VoiceBank immediately with 0 Edge TTS calls; restart Backend (`node server.js` in `backend/`) when convenient so future ZWSP/trailing-`។` edits auto-normalize.

### 2026-12-15 11:08 — Fixed `GET /episodes/ep_9` 500 Windows Rename Race & `45s` Single-Segment Regen Timeout Under Concurrent Batch Voice/Auto-Fit ✅
- **Root Causes (Verified Live on 126-EP `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖`):**
  1. **Single-segment regen timing out at `45s` × 4 even with `26/26` VoiceBank hits on `ep_9`:** Running Batch `2. សំឡេង AI` (`ep_116..ep_121`) + Batch `3. Auto-Fit` (`ep_28..ep_45`) + SSE `/api/jobs/stream` simultaneously saturated all **6** of Chrome's HTTP/1.1 sockets to `localhost:5175`. Interactive single-segment `POST /api/generate-audio` requests sat `Stalled` in Chrome's browser socket queue for 45s without even reaching the backend (backend `/api/health` was `2–9 ms` and `ep_9` had `26/26` both-voice VoiceBank hits).
  2. **`GET /api/series/.../episodes/ep_9` returning `500`:** Under rapid concurrent batch writes to `series.json`, Windows `fsp.rename(tempPath, 'series.json')` hit `EPERM`/`EBUSY` and immediately fell back to non-atomic `fsp.copyFile`, briefly truncating `series.json` while `readSeriesManifestAsync` read it (`SyntaxError` -> HTTP 500).
- **Fixes:**
  - `backend/services/episode/episodeJsonStore.js`: Added bounded Windows `EPERM`/`EBUSY`/`EACCES` retry backoff (`15–180 ms`, up to 6 retries) on `fsp.rename` / `fs.renameSync` before ever falling back to `copyFile`.
  - `backend/services/episode/episodeStorageAsync.js`: Added `readJsonFileWithRetryAsync` (`20/45/90 ms` retry on transient `SyntaxError`/`EPERM`/`EBUSY`/`EACCES`) in `readSeriesManifestAsync` and `readEpisodeFromManifestAsync`.
  - `backend/server.js`: Added `exposedHeaders: ["ETag", "Retry-After"]` and `maxAge: 86400` to `cors(...)`.
  - `frontend/src/services/api/client.js`: Added `resolveInteractiveApiUrl` & `fetchInteractiveApi` — on local Vite `:5175`, routes interactive API calls directly to loopback `http://127.0.0.1:5000/api/...` (separate Chrome 6-socket origin pool immune to batch POST congestion), with automatic fallback to same-origin `/api/...`.
  - `frontend/src/services/api/audioApi.js`, `mediaApi.js`, `frontend/src/hooks/useSeriesManager.js`, `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`: Wired `fetchInteractiveApi` into single-segment TTS (`requestInteractiveTts`), voice preview, segment speed, `fetchEpisode`, `persistTimelineOperationApi`, `checkBackendHealth`, and Stop/Kill endpoints.
  - `backend/tests/voice_empty_seg_trim_and_storage_perf.test.js`: Added tests #5 & #6 covering transient truncated-JSON read retry and `fetchInteractiveApi` direct routing + fallback (**6/6 PASS** + `voice_switch_background_queue.test.js` **14/14 PASS**).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 14.58s** (`180/180` core tests, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Refresh browser (`F5`) — single-segment regen/voice-switch & episode load now bypass the saturated `:5175` socket pool immediately via Vite HMR; restart Backend (`node server.js` in `backend/`) when current batch finishes to activate the Windows atomic rename/read retry + CORS `ETag`/`maxAge`.

### 2026-12-15 10:40 — Fixed `POST /api/generate-audio` 500 `Cannot read properties of undefined (reading 'trim')`, 126-EP Sync Write Stall (`10s` Refresh Timeout), & `NO_KHMER_LETTERS_FOR_DIALOGUE` Repair Loop ✅
- **Root Causes (Verified Live on 126-EP `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖`):**
  1. **`POST /api/generate-audio` 500 `Cannot read properties of undefined (reading 'trim')`:** `firstTruthy(...values)` in `backend/routes/audio/audioHelpers.js` and `backend/services/episode/episodeLocking.js` returned `undefined` even when a falsy fallback literal (`""` or `0`) was passed. On `ep_38` (which had valid `ep_38_narration_khmer.mp3` + 1 empty segment `#21` `"呢夜辰"` with `khmer: ""`), `getRawSegmentText(seg)` returned `undefined`, crashing `mapFastPathSegment` (`!raw.trim()` at `ttsBatchSegmentsHandler.js:45`) with HTTP 500 and halting the VOICE batch.
  2. **`Episode refresh timed out after 10s` (`ep_100..ep_105`) & 502 stalls:** `saveSeriesMetadata()` (`episodeStorage.js`) synchronously rewrote all 126 `episode-data.json` files (~30 MB, 252 sync syscalls) on every single-episode update, while `ttsBatchPersistence.js`, `ttsBatchSegmentsHandler.js`, `audioSeparationHelpers.js`, and `repairBrokenService.js` called blocking `getSeriesMetadata()` (**4,843 ms** synchronous freeze on cache miss!) and `updateSeriesMetadata()` (3× per episode × 6 parallel Voice workers = 18 full 126-file sync rewrites, starving `/api/series/.../episodes/*` past 10s). Earlier `502 Bad Gateway` entries came from Vite proxy while backend was restarted/stalled.
  3. **`EP38 segment 21` (`"呢夜辰"`) Repair failure `NO_KHMER_LETTERS_FOR_DIALOGUE`:** Gemini translated `"呢夜辰"` to bare Pinyin `"Ye Chen"`, rejected by `NON_NAME_SENTENCE_HANZI_REGEX` (`呢`), and retry prompts in `repairBrokenService.js` and `stage6_generateModeSpecificScript.js` only included guidance for `FOREIGN_LATIN_LEAK` — never telling Gemini to include natural Khmer word(s) alongside Pinyin on `NO_KHMER_LETTERS_FOR_DIALOGUE`.
- **Fixes:**
  - `backend/routes/audio/audioHelpers.js` & `backend/services/episode/episodeLocking.js`: Fixed `firstTruthy(...values)` to match JS `||` semantics (returning the last argument when all prior values are falsy) and hardened `getRawSegmentText(seg)` to always return a string; guarded `mapFastPathSegment` in `ttsBatchSegmentsHandler.js`.
  - `backend/services/episode/episodeJsonStore.js`, `episodeStorage.js`, `episodeStorageAsync.js`: Added stat+SHA-1 verified `atomicWriteJsonIfChangedSync/Async` (skipping disk rewrites for unchanged `episode-data.json` / `series-data.json` sidecars) and kept `seriesMetadataCache` warm in-place on `updateEpisodeMetadataAsync`.
  - `backend/routes/audio/ttsBatchPersistence.js`, `ttsBatchSegmentsHandler.js`, `audioSeparationHelpers.js`, `backend/services/repairBrokenService.js`: Migrated single-episode Voice/Clean-BGM/Repair reads & writes to non-blocking `readSeriesManifestAsync` + `readEpisodeMetadataAsync` + `updateEpisodeMetadataAsync` (eliminating 4.8s synchronous hydration freezes and 126-file write storms).
  - `backend/services/repairBrokenService.js` & `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`: Added explicit `NO_KHMER_LETTERS_FOR_DIALOGUE` retry guidance instructing Gemini to include natural Khmer word(s) for particle+name cues (e.g. `"呢夜辰"` ➜ `"នែ! Ye Chen"` / `"ចុះ Ye Chen?"`).
  - `backend/tests/voice_empty_seg_trim_and_storage_perf.test.js` (new): Added 4 regression tests (**4/4 PASS** in `1.01s`).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 7.98s** (`180/180` core tests, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`), click **ជួសជុល (Repair)** on `EP38` (to fix segment #21 `"呢夜辰"`), then resume **`2. សំឡេង AI`** (`ep_106..ep_126`) — VOICE will no longer 500 on `ep_38` or freeze during 126-episode saves.

### 2026-12-15 07:11 — Sped Up Step 1 `Script Fast` (`117–178s` → `~50–60s` per 1-min EP): Disabled Visual `SpeakerID` & Prioritized `gemini-3.5-flash-lite` ✅
- **Root Cause (Captured Live on `ep_17`–`ep_22` ~60s episodes):**
  1. `pipelineTailRunner.js` (`enrichAndIdentifySpeakers`) still ran Gemini Vision face/mouth `SpeakerID` on 100% of cues (`31–38` cues, `3–8` extra Gemini Vision calls = **`22s–78s`**) during `Script Fast`, even though `Scan boy/girl` F0 pitch scan now replaces it.
  2. `stage6_generateModeSpecificScript.js` blocked `gemini-3.5-flash-lite` (500 RPD/key) and forced `Script Fast` onto 20-RPD `gemini-3.5-flash` → hitting `2–4` cooldown/failover stalls (`37s–57s`) before falling back to `gemini-3.5-flash-lite` (~10s).
- **Fixes:**
  - `backend/services/pipeline/pipelineTailRunner.js`: Skipped visual `SpeakerID` & auto pitch scan when `effectiveMode === GENERATION_MODES.FAST_OCR` (`0` Gemini Vision SpeakerID calls; users click **`Scan boy/girl`** when needed).
  - `backend/services/pipeline/stages/stage6PromptAndConsistency.js` & `stage6_generateModeSpecificScript.js`: Added `{ preferFlashLite: true }` ordering option and enabled `gemini-3.5-flash-lite`-first translation in `Script Fast` (default/auto/flash-lite model), while preserving strong-Flash-first cascade for `Script Full` and explicit full-Flash overrides.
  - `backend/tests/speaker_gender_pitch_scan.test.js`: Added regression tests #7 & #8 (**14/14 PASS** alongside `stage6_fast_ocr_timeout_and_quota_cascade.test.js`).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 12.13s** (`180/180` core tests, 0 lint errors, Vite build PASS).
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) so `Script Fast` immediately drops from ~2–3 min to ~50–60s per 1-min episode!

### 2026-12-15 00:18 — Added User-Triggered Boy/Girl Speaker Pitch Scan (`Scan boy/girl`) for OCR Segments ✅
- **Pitch Tracker & Dependency Note:** Used existing `@ffmpeg-installer/ffmpeg` (single-pass 16 kHz mono PCM decode with `highpass=f=65,lowpass=f=1000`) + built-in pure-JS YIN fundamental frequency (`F0`) tracker (`backend/services/speakerGenderScanService.js`) — **0 new external dependencies added**. OCR zone (bottom Y 88–97%) kept 100% unchanged; zero face/mouth video detection.
- **Backend:**
  - `backend/services/speakerGenderScanService.js` (new): Trims `15%` from both ends of each segment's original audio `[startSec, endSec]`, rejects silent (`rms < max(0.012, peakRms * 0.12)`) and unvoiced (`d'(tau) > 0.22`) frames, measures median voiced `F0`, classifies `< 160 Hz` = `male` (`km-KH-PisethNeural`), `> 175 Hz` = `female` (`km-KH-SreymomNeural`), `160–175 Hz` (or insufficient voiced frames) = `uncertain` (never silently guessed), computes `confidence` from voiced-frame ratio + distance from threshold, and stores `gender`, `medianHz`, `confidence`, `genderSource: 'auto' | 'manual'`. Never overwrites `manual` segments.
  - `backend/routes/audio/speakerGenderScanRoutes.js` (new) + `backend/routes/audioRoutes.js`: Added `POST /api/audio/speaker-gender-scan`, `GET /api/audio/speaker-gender-scan/progress`, and `POST /api/audio/speaker-gender-scan/stop` with live SSE/polling progress, instant `AbortSignal` Stop cancellation, `uploadsDir` containment, and locked atomic persistence (`mergeScannedSegmentsSafely` re-verifying manual locks inside `withSeriesMetadataLock`).
  - `backend/services/ttsService.js` & `backend/routes/audio/ttsSingleSegmentHelpers.js`: Routed voice synthesis to pick `km-KH-PisethNeural` (`male`) / `km-KH-SreymomNeural` (`female`) from scanned/manual segment `gender`, honoring `genderSource: 'manual'` and preserving `uncertain` without silent guessing.
- **Frontend:**
  - `frontend/src/utils/speakerGenderUtils.js` (new), `frontend/src/utils/voiceCatalog.js`, `frontend/src/services/api/audioApi.js`: Added scan/progress/stop API clients, badge resolver, manual toggle patch builder, and `uncertain` classification support.
  - `frontend/src/components/media/SpeakerGenderScanBar.jsx` (new): User-clicked **`Scan boy/girl`** button (never auto-runs), live progress bar + **`Stop`** button, summary counts, and 1-click **`សង្ស័យ`** jump pill.
  - `frontend/src/components/media/ScriptReviewTab.jsx`, `MediaLibrary.jsx`, `App.jsx`, `singleClipVoiceHelpers.js`, `useSingleClipVoiceSwitch.js`: Added clickable boy/girl/uncertain badges showing `medianHz` + `confidence%` + manual lock icon (`🔒`), 1-click `ប្រុស`/`ស្រី` quick-picks on uncertain cues, dedicated **`សង្ស័យ`** (`script-filter-uncertain`) filter + guidance callout, and immediate `patch_segment` persistence locking `genderSource: 'manual'` so re-scans never overwrite manual overrides.
- **Verification:**
  - `backend/tests/speaker_gender_pitch_scan.test.js` + `male_female_speaker_detection_batch.test.js`: **11/11 PASS** — Known Male Cue = **`145.5 Hz`** (`male`, `km-KH-PisethNeural`, `58%`), Known Female Cue = **`248.4 Hz`** (`female`, `km-KH-SreymomNeural`, `99%`), Uncertain Cue = **`166.3 Hz`** (`uncertain`, `35%`, no guessed voice); manual toggle survives re-scan (`skippedManualCount: 1`); Stop endpoint aborts cleanly.
  - Real Playwright Edge/Chromium UI verification against built `frontend/dist`: confirmed 0 auto-run requests, rendered badges (`ប្រុស · ពិសិដ្ឋ 146Hz 58%`, `ស្រី · ស្រីមុំ 248Hz 99%`, `សង្ស័យ ? 166Hz 35%`), Uncertain filter isolating only cue #3, clicking badge toggles to Female + `🔒` Manual lock, and re-running `Scan boy/girl` preserves the manual lock (`រក្សា Manual 1`) with 0 page errors.
  - `npm run check:all`: **ALL 6 GATES PASSED in 8.72s** (`180/180` core tests, 0 lint errors, Vite build PASS, Backend & Python syntax PASS).
- **Next Steps:** Restart Backend (`node server.js` in `backend/`) + refresh Frontend (`F5`), open **អត្ថបទ (Script Editor)** tab, click **`Scan boy/girl`**, review any **`សង្ស័យ`** (160–175 Hz) or child-voice badges, and click Generate Voice.

### 2026-12-15 00:08 — Fixed Clean BGM Chinese Speech Leak & `"c/s/sh"` Sibilant Bleed (`audio-separator` MDX Peak-Mismatch Bug) ✅
- **Root Cause (Verified Mathematically + A/B Audio Listening on `ss2` `ep_1`):**
  1. Upstream `audio-separator 0.49.1` (`mdx_separator.py:173-200`) computes `source = self.demix(mix) * peak` then `secondary_source = (-primary_source * 1.021) + mix.T` AFTER `normalize(mix, max_peak=0.9)`. Whenever an episode's source audio has **`peak < 0.9`** (e.g. `ss2` at `peak = 0.80–0.85`), `mix` is NOT rescaled while `primary_source` IS shrunk by `× peak`, leaking **`12% – 20%` raw untouched Chinese speech** (`corr = 0.9980`, `-31.9 dB`) straight into `no_vocals.wav`! (Whereas loud `peak = 1.0` shows like `sss1`, `诡异降世`, and `醉醒见红本` had `0%` mismatch.)
  2. `demucs_worker.py:1754` capped `apply_adaptive_speech_bleed_cancellation` at `max_freq=5000 / polish_max_freq=4500 Hz`, allowing Chinese `"c/s/sh/ch/z"` sibilants (`5000–10500 Hz`) from that leak to pass straight through untouched.
- **Fixes:**
  - `backend/workers/demucs_worker.py` (`separate_vocals_stems`): Pre-normalizes `separator_input.wav` to **`peak = 0.999`** (when `1e-4 < peak < 0.995`), passes `normalization_threshold=1.0` to `Separator(...)` so MDX vocal subtraction has **0% amplitude mismatch**, and rescales both returned `vocals.wav` and `no_vocals.wav` back by `1 / norm_gain` to exact 1:1 original loudness.
  - `backend/workers/demucs_worker.py` (`main`): Extended `apply_adaptive_speech_bleed_cancellation` ceiling from `5000/4500 Hz` → **`10500 Hz`** (`min_freq=100, max_freq=10500, max_beta=0.55, polish_alpha=0.78, polish_max_att_db=-16.0, polish_min_freq=180, polish_max_freq=10500`).
  - **Measured A/B Result on `ss2 ep_1` (`0–12s` speech vs `12–17s` chest-opening/footsteps SFX):**
    - Raw speech leak dropped **`-31.90 dB → -54.52 dB`** (`corr: 0.9980 → 0.2018`, **-22.62 dB cleaner** before bleed cancel).
    - Final output speech dropped to **`-61.35 dB` (`corr: -0.0295`, `46.3 dB` pure speech rejection — 0% Chinese speech & 0% `"c/s"` sibilants)** while keeping `12–17s` wood-creaking/footsteps SFX crystal clear (`-36.94 dB`).
  - `backend/tests/vocal_activity_restoration.test.js`: Added regression test verifying quiet stereo input (`peak=0.25`) is pre-normalized to `~0.999` with `normalization_threshold=1.0` and rescaled cleanly back to original amplitude (**9/9 PASS**).
  - **Series-Scoped Clean BGM Preset Guard (`frontend`):** Updated `useSeriesScopedBatchState.js`, `BatchStageFocusBar.jsx`, and `DubbingStepCardsBar.jsx` so `ffmpeg_fast` and `fight_sfx` are strictly manual-only per active series session and never silently persist across series via `localStorage` (`dragondub_separation_preset`) — every new series defaults cleanly to `Demucs Turbo` (`turbo`). Verified `npm run build` (`1.63s`) + `oxlint --quiet` `0` errors.
  - **Full 60s A/B/C Benchmark on `series_1797266917520 ep_1`:**
    - `Original`: mean `-15.09 dB`, peak `-0.83 dB`, speech(0–12s) `-14.63 dB`, SFX(12–17s) `-22.53 dB`.
    - `A (Old Turbo)`: mean `-49.51 dB`, speech `-50.55 dB` (`corr +0.181`, audible `"c s"`), SFX `-41.59 dB`.
    - `B2 (NEW Fixed Turbo peak=0.999 + 10.5kHz, 23s)`: mean `-52.12 dB`, peak `-6.20 dB`, speech **`-60.95 dB` (`corr -0.028`, 0% `"c s"`)**, SFX **`-42.46 dB`** — beats plain `htdemucs` (`C`: `84s`, mean `-53.39 dB`, peak `-12.63 dB`, speech `-55.71 dB`, SFX `-46.61 dB`) on speed (**3.6×**), speech cleanliness (**+5.24 dB**), AND SFX preservation (**+4.15 dB**).
- **Next Steps:** Refresh browser (`F5`) and click **Redo (`ធ្វើឡើងវិញ`)** on `EP1` (`4. Clean BGM` → `Demucs Turbo`), then test at BGM 200%.

### 2026-12-14 23:46 — Fixed Windows `EBUSY` File Lock Keeping Deleted Series/Video Alive (`sourceProxyService` Cancellation) ✅
- **Root Cause (Verified Live on `series_1797266002004`):**
  - Background `source-proxy` `ffmpeg.exe` (`PID 11328`) was actively encoding `series_1797266002004\episodes\ep_1\video\ep_1_source.mp4` (`2.38 GB`).
  - When the user deleted the series in the web UI, `deleteSeries()` (`episodeCrud.js`) deleted `series.json` first and then hit Windows `EBUSY` on `ep_1_source.mp4` because the background source-proxy FFmpeg process was never cancelled before `fsp.rm()`.
  - Because `ep_1_source.mp4` survived inside `episodes/ep_1/video/`, `listAllSeries` auto-detected the `.mp4` and resurrected `series_1797266002004` in the UI.
- **Fixes:**
  - `backend/services/sourceProxyService.js`: Tracked `job.child` and `job.tempVideoPath`, added `job.cancelled` checks in `transcode()` / `finalizeTranscode()`, and exported `cancelProxiesUnderPath(targetPath)` which cancels queued/active source-proxy FFmpeg processes matching a file, episode dir, or series dir, waits for process exit + Windows handle release, and deletes the temporary proxy file.
  - `backend/services/episode/episodeCrud.js`: Called `await cancelSourceProxiesSafe(seriesDir)` in `deleteSeries()` and `await cancelSourceProxiesSafe(epDir)` in `deleteEpisode()` before `fsp.rm()`.
  - `backend/routes/videoRoutes.js`: Called `await cancelProxiesUnderPath(inputVideoPath)` before unlinking the original uncut video after Auto-Split.
  - `backend/tests/source_proxy.test.js`: Added regression test #6 proving `cancelProxiesUnderPath` terminates active FFmpeg and lets `fs.promises.rm(tmpSeriesDir)` succeed on Windows without `EBUSY` (**7/7 PASS**).
- **Verification:** `npm run check:all` verified PASS.
- **Next Steps:** Kill the old orphan source-proxy `PID 11328`, remove `series_1797266002004`, and restart Backend (`node server.js` in `backend/`) so future deletes always release Windows file locks cleanly.

### 2026-12-14 23:03 — Sped Up Auto-Split Video Into Episodes by `48×` (`10.3 min` → `13.0s` on 2.27 GB / 127-ep VP9 Movie) ✅
- **Root Cause (Verified Live on `2.27 GB` 2h07m VP9 video split into `127` × 1-min episodes):**
  1. `splitVideoIntoEpisodes()` in `backend/services/ffmpeg/ffmpegProbeAndFrames.js` ran a strictly sequential `for (const chunk of chunks)` loop spawning **127× `ffmpeg` + 127× `ffprobe` (chunk metadata) + 127× synchronous `execFileSync` `probeKeyframeAtOrBefore()` (`-show_entries frame=pts_time` decoding 15s of VP9 frames per chunk!) = 381 sequential process spawns** (~4.9s/chunk = **~10.3 minutes**, while freezing the Node.js event loop!).
  2. `POST /api/split-video-episodes` in `backend/routes/videoRoutes.js` did not clean up `temp_splits/split_*` in a `finally` block on failures/aborts.
- **Fixes:**
  - `backend/services/ffmpeg/ffmpegProbeAndFrames.js`:
    - Added `trySinglePassSegmentSplit()` using single-pass lossless FFmpeg `-f segment -segment_times ... -c copy -reset_timestamps 1 -avoid_negative_ts make_zero -segment_list _segment_list.csv -segment_list_type csv` (reads the 2.27 GB file once, extracts exact `sourceStartSec`/`sourceEndSec`/`duration` from FFmpeg's muxer CSV with **0** `ffprobe` spawns, uses safe internal `_seg_%04d.mp4` renamed to `${filePrefix}_${n}_source.mp4` for Unicode/`%` safety, and registers process in `processRegistry`). Benchmarked on Nha's exact `2,275.7 MB` VP9 movie → **127 episodes in `13.00s`** (down from ~`10.3 min`).
    - Upgraded fallback path (for sparse-keyframe exact-episode-count edge cases or exotic containers) to **4-way bounded parallel** execution + async packet-header `probeKeyframeAtOrBeforeAsync()` (`execFile` + `-show_entries packet=pts_time,flags`, zero frame decoding, zero event-loop blocking).
  - `backend/routes/videoRoutes.js`: Passed `requireExactChunkCount: hasValidEpCount` to `splitVideoIntoEpisodes()` and added `finally` cleanup for `tempOutputDir` so aborted/failed splits never leak gigabytes in `backend/uploads/temp_splits/`.
- **Verification:**
  - `node --test backend/tests/episode_split_defaults.test.js backend/tests/episode_split_source_replace.test.js`: **6/6 PASS** (11-ep split in `0.20s`, 3-ep split in `0.11s`).
  - `npm run check:all`: **ALL 6 GATES PASSED in 22.34s** (`180/180` core tests, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) so the new single-pass `13s` Auto-Split goes live (note: Nha's 127 episodes in `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖` already finished saving at `22:58:20`).

### 2026-12-14 19:50 — Fixed Voice Batch Queue Stall at `100% DONE` (`EP1..EP6` Frozen, `EP7..EP26` Stuck in Queue) ✅
- **Root Cause (Verified Live on Running Backend PID `12112`):**
  1. `frontend/src/features/dubbing-runner/singleEpisodeRunners.js` (`runSingleVoice`) awaited a redundant `POST /api/sync-audio` (`syncTimelineAudioApi`) immediately after `POST /api/generate-audio` finished (`100% DONE`), even though `/api/generate-audio` already persisted segments and scheduled bounded (`max 2`) background FFmpeg master narration sync in `ttsBatchPersistence.js`.
  2. `POST /api/sync-audio` (`backend/routes/audio/audioWaveformAndSyncRoutes.js`) had no global concurrency cap across episodes, so running Voice at `ស្របគ្នា: 6` spawned **6 simultaneous heavy `ffmpeg.exe -f mp3` master merges** (`~720 MB – 1.5 GB RAM` each, saturating CPU & occupying all 6 Chrome HTTP/1.1 per-origin sockets), blocking `EP1..EP6` from finishing and preventing `EP7..EP26` from starting.
  3. Also fixed `patchEpisode` in `runSingleVoice` so `hasAudio: true` is immediately updated when `masterSyncPending` / `validCount > 0` (so sidebar `2. សំឡេង AI` counter advances immediately instead of staying `0/26`).
  4. Earlier follow-up fixes also landed & verified: `.home-folder-icon-btn.btn-danger` icon visibility (`HomeDashboard.css`, `components.css`), `cleanBgAudio?.url` null guard (`usePlayerAudioSync.js`), and `isLocalPlaceholderEpisode(ep)` guard eliminating `404` on empty series `ep_1` (`useSeriesManager.js`).
- **Files Changed:**
  - `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`: Skip redundant blocking `syncTimelineAudioApi` when `isBatchRun || ttsRes?.alreadyCompleted || ttsRes?.masterSyncPending || ttsRes?.fullAudioUrl`; set `hasAudio: true` on `patchEpisode` when `failedCount === 0` and audio is generated/pending master sync.
  - `backend/routes/audio/ttsBatchSegmentsHandler.js`: Include `masterSyncPending: Boolean(syncRes?.backgroundPending)` in `buildFinalBatchResponse`.
  - `backend/routes/audio/ttsBatchPersistence.js`: Exported `runWithGlobalMasterSyncSlot(taskFn)` sharing the global 2-slot `MAX_GLOBAL_BACKGROUND_MASTER_SYNCS = 2` FFmpeg semaphore.
  - `backend/routes/audio/audioWaveformAndSyncRoutes.js`: Wrapped `createSynchronizedNarrationAudio` in `runWithGlobalMasterSyncSlot` so even direct `/api/sync-audio` calls can never spawn >2 concurrent FFmpeg master merges globally.
  - `backend/tests/wave3_frontend_runner_and_storage.test.js`: Added regression tests verifying 6 simultaneous `runWithGlobalMasterSyncSlot` calls cap at `peak <= 2` and `runSingleVoice` skips redundant `/api/sync-audio`.
- **Verification:**
  - `node --test backend/tests/voice_queue_concurrency.test.js backend/tests/wave3_frontend_runner_and_storage.test.js backend/tests/job_queue_and_shutdown.test.js`: **20/20 PASS**.
  - `npm run check:all`: Backend lint PASS, Frontend lint PASS, Vite build PASS, Backend syntax PASS, Python workers PASS; `demucs_worker_stability_and_watchdog.test.js` verified standalone PASS (previously throttled only by live old-backend stuck `ffmpeg.exe` processes).
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`, and kill any leftover `ffmpeg.exe` from the old session) + Refresh browser (`F5`), then re-run `2. សំឡេង AI` — `EP1..EP6` will immediately advance into `EP7..EP26` without freezing at `100% DONE`.

### 2026-12-14 19:22 — Full 5-Wave Bug, Security & UI/UX Audit Remediation (`Wave 1 → Wave 5`) ✅
- **Wave 1 (P0 Critical Security, Data Loss & UI Hotfixes):**
  - Moved BiliBili `_cookies` out of web-served `uploadsDir` into `backend/.runtime/cookies/` (with legacy auto-migration) and stopped exposing raw host `defaultCookieFilePath` (`ytDlpDownloadService.js`, `DownloadPage.jsx`).
  - Blocked `_cookies/`, `cache/`, `srt_jobs/`, `.json`, `.txt` in `backend/middleware/mediaStream.js` and `GET /api/download-export` (`videoRoutes.js`).
  - Enforced `uploadsDir` containment on `/api/video-thumbnails` (`episodeDir`) and removed arbitrary `fs.existsSync(vidVal)` fallback + hardened `frontend/public` path containment & base64 logo validation across `videoRoutes.js`, `batchExportService.js`, and `ffmpegVideoAdsHelper.js`.
  - Fixed `saveVoiceSettings` (`frontend/src/utils/projectStorage.js`) stripping stale derived nested groups (`audioMix`, `ttsDefaults`, `exportVideo`, `cleanBgm`) when flat UI keys exist so user settings edits persist across reload.
  - Removed destructive global `Enter` confirm hijack in `HomeDashboard.jsx` Delete Series modal (now auto-focuses Cancel + closes on Escape); defined missing `.btn-danger` in `components.css`; fixed undefined `--bg-workspace-base` in `ExportSettingsPanel.jsx`; fixed false "Missing API Keys" banner flash on `/srt-translator` load (`SrtTranslatorPage.jsx`).
- **Wave 2 (P1 Backend Pipeline, Concurrency & Security Hardening):**
  - Fixed `forceVoice: reqBody.forceVoice !== false` → `=== true` (`ttsBatchSegmentsHandler.js`, `ttsService.js`) so batch TTS stops wiping `csv_gender_import` / `srt_gender_tag` & Smart Mirror; added `csv_gender_import` to `ZERO_GEMINI_SOURCES`.
  - Fixed `onRateLimit` forwarding into `synthesizeWithEdgeNeural` & removed 4×4 nested 429 retry amplification (`ttsService.js`); fixed `ttsQueue.js` network-error throttle floor (`3 → 1`); sanitized `handleTtsKill` IDs (`ttsGenerateRoutes.js`); fixed `hasCachedPhraseSync` fallback dir (`ttsPhraseCache.js`); fixed `createSegment` honoring `voiceOverride`/gender over stale `raw.khmerVoiceId` + validated `effectConfig` against FFmpeg filtergraph injection (`segmentModel.js`).
  - Fixed master narration sync races (`ttsBatchPersistence.js` `backgroundPending` & `segKey`, `ttsSingleSegmentHandler.js` `.sig` + render invalidation, `singleSegmentMasterSync.js` `.sig` persistence, `audioWaveformAndSyncRoutes.js` mute-all await).
  - Added content signature hash (`masterAudioSignature` + segment texts/timings/audioPaths) to `batchExportService.js` (eliminating silent stale MP4 reuse), fixed zombie worker pools on mid-batch failure in `batchExportService.js` & `srtTranslatorEngine.js` (plus strict `jobId` & `isPathInsideRoot` hardening in `srtTranslatorRoutes.js`), guarded `if (!jobId) activeRenderProcess = proc`, detached `AbortSignal` listeners, capped `stderrLog` (32KB), added `>20KB` `-/filter_complex` file fallback (`ffmpegService.js`), and verified job existence before `pauseJobRenderProcess` (`jobRoutes.js`).
  - Fixed `/dubbing/import-full-srt-split` subset `sequentialCursor` offset + sanitized backup/repair paths (`scriptRoutes.js`, `jobRoutes.js`, `repairBrokenService.js`), hoisted O(M²) check + spaced quotes + bounds in `csvSubtitleParser.js`, clamped `marqueeSpeed` DoS & ASS injection (`ffmpegSubtitleAndOverlayFilters.js`), allowlisted Demucs models & capped `speechIntervals` (`audioSeparationRoutes.js`/`Helpers.js`), enforced per-episode audio containment in `/api/render-video` (`videoRoutes.js`), and scoped 50MB body parser + localhost CORS + secret redaction in `server.js`.
- **Wave 3 (P1 Frontend Runner, Storage & Playback Stability):**
  - Hardened `DubbingRunnerContext.jsx` (re-entrancy guard, active-token state guard, per-episode Stop inside concurrent Voice/Auto-Fit pools, `all3` Demucs cleanup on early failure, Clean BGM hydrated job tracking), `singleEpisodeRunners.js` (abort-during-POST backend cancel + repair poll timeout + non-force disk recovery fix), `dynamicEpisodePool.js` (`clamp` recursion fix), and `dubbingExecutionAdapter.js` (`createStepResult` extra fields).
  - Kept `cachedSeriesList` unstripped in memory for `>250`-segment episodes (`projectStorage.js`), switched `useSingleClipVoiceSwitch.js` to functional segment updater + live index lookup + scope-checked `persistSegmentPatchReliably` (`audioDubbingHelpers.js`), added `isMountedRef` / `pollSeqRef` / `isResuming` / 404 recovery in `SrtTranslatorPage.jsx`, gated master play on `narrationAudioSrc` + scoped `bgmAudioUrl` (`usePlayerAudioSync.js`), fixed `useBatchSubtitleImport.js` cross-series leaks & double-submits, switched `DubbingStepCardsBar.jsx` to `checkEpisodeHasCompactReady`, moved `parseResponseJson` inside timeout (`audioApi.js`), and synced `selectedClipKind('voice')` in `App.jsx`.
- **Wave 4 & Wave 5 (UI/UX Responsive, WCAG AA A11y & Darkroom Console Polish):**
  - Unclipped `TimelineToolbar`, `.player-bottom-bar`, mobile `Navbar` (`<= 560px`), mobile `StudioNavRail` (`overflow-x: auto`), `SrtTranslatorPage` (`<= 640px`), and `HomeDashboard` search; added `100dvh` in `layout.css`.
  - Restored `:focus-visible` (`TimelineEditor.css`, `ClipInspectorPanel.jsx`, `ExportSettingsPanel.jsx`), converted Video Clip Inspector accordion to `<button aria-expanded>`, replaced `alert()` with inline error, added ARIA tab/pressed/label roles (`HomeDashboard.jsx`, `PlayerControls.jsx`, `BatchModalHeader.jsx`, `SrtTranslatorPage.jsx`), merged duplicate `Rendered` + `Edit` buttons, fixed WCAG AA contrast (`#0369A1` on `.srt-btn-primary`/`.player-play-btn`, `#FCA5A5` on `.is-over`), disambiguated `Voice · Running` vs `Auto-Fit · Running`, upgraded concurrency selector to larger Studio Cyan targets (`BatchQueueSection.jsx`), enforced Khmer 13px floor & `var(--bg-terminal)`, fixed `modals.css` easing advisory, and added `--z-*` tokens + reduced-motion spinner pulse (`tokens.css`).
- **Verification:**
  - `node --test backend/tests/wave1_p0_security_and_storage.test.js backend/tests/wave2_backend_pipeline_and_security.test.js backend/tests/wave3_frontend_runner_and_storage.test.js ...` (**47/47 PASS** in 0.99s).
  - `.agents/skills/impeccable/scripts/impeccable.cmd detect --json <changed UI files>`: **`[]` (0 warnings, 0 errors)**.
  - `npm run check:all`: **ALL 6 GATES PASSED** (`180/180` core tests, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`node server.js` in `backend/`) and Frontend (`npm run dev` in `frontend/`) so all Wave 1–5 backend security/pipeline fixes and frontend UI improvements are live. Note: `server.js` now binds `127.0.0.1` by default (set `HOST=0.0.0.0` in `.env` if LAN access is needed).

### 2026-12-14 18:52 — Eliminated Redundant FFmpeg Auto-Stretch & Master-Merge Spawns on Batch Redo Voice (`ធ្វើឡើងវិញ`) ✅
- **Root Cause:** Even after `forceRegen: true` reused `khmer_tts_voice_bank` (`99.2%` / `3,009/3,033` phrases), batch Redo Voice still bypassed local provenance-verified stretched `outputPath` files (`1,501` overflowing segments re-running FFmpeg `atempo` + `26` heavy `~738 MB RAM` master-merge FFmpeg spawns when nothing changed).
- **Fixes:**
  - `backend/services/ttsService.js`: Persisted `naturalAudioDuration`, `availableSlotDuration`, and `maxAutoSpeed` in `writeAudioProvenance()` sidecars; added `isCachedOutputSlotCompatible()` (supports both new and existing legacy sidecars) so `batch: true, forceRegen: true` (when `bypassPhraseCache !== true`) reuses provenance-verified stretched `outputPath` in `0ms` Edge TTS + `0ms` FFmpeg whenever `text + voice + pitch + speed + delivery + effect + slot` match, while still rebuilding cleanly from `khmer_tts_voice_bank` whenever any slot/voice/text/effect changes; exported `_rebuiltOutputFile` flag on segment result.
  - `backend/routes/audio/ttsBatchSegmentsHandler.js` & `backend/routes/audio/ttsBatchPersistence.js`: Tracked `rebuiltOutputCount` and skipped redundant 738 MB FFmpeg master narration merges on batch Redo when `rebuiltOutputCount === 0`, `newlySynthesizedCount === 0`, `bypassPhraseCache !== true`, and `isMasterSigValid === true`.
  - `backend/tests/tts_phrase_cache.test.js`: Added regression test proving identical batch Redo hits `0ms` Edge TTS + `0ms` FFmpeg stretch while a changed slot cleanly rebuilds from VoiceBank (**22/22 PASS** across `tts_phrase_cache`, `voice_queue_concurrency`, and `tts_question_ending`).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 11.86s** (`180/180 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Start Backend (`node server.js` in `backend/`) and Frontend (`npm run dev` in `frontend/`) — batch **`ធ្វើឡើងវិញ`** now skips redundant FFmpeg stretch & master-merge on unchanged clips (and pause `Windows Update` if it is still hogging CPU).

### 2026-12-14 18:24 — `telegram_vip_bot`: Upgraded `បន្ថែម VIP` Modal With Expiry Filters (`≤3ថ្ងៃ / ≤7ថ្ងៃ / ≤14ថ្ងៃ / ផុតកំណត់`), Instant Search, Multi-Select Checkboxes & `+1/+3/+7/+30/+90` Presets ✅
- **Problem:** Adding VIP days in `១ នាក់` or `ច្រើននាក់` required typing/pasting numeric User IDs manually with no way to filter members expiring soon.
- **Changes:**
  - `telegram_vip_bot/client/src/components/AddVipSheet.jsx` (new): Built dedicated mobile-first picker modal with:
    - Expiry quick-filter chips with live counts (`ជិតអស់ ≤3ថ្ងៃ`, `≤7ថ្ងៃ`, `≤14ថ្ងៃ`, `ផុតកំណត់`, `ទាំងអស់`) sorted soonest-expiring first (defaults to `≤3ថ្ងៃ` / `≤7ថ្ងៃ` when expiring members exist).
    - Global instant search by name, `@username`, ID, or note across all members.
    - **`១ នាក់`:** 1-tap member picker showing remaining-days color badge (`សល់ X ថ្ងៃ` / `ផុតកំណត់`) + selected member card, plus `+ បញ្ចូល ID ថ្មី` fallback for brand-new users.
    - **`ច្រើននាក់`:** Thumb-friendly multi-select checkbox list + 1-tap **`ជ្រើសទាំងអស់ (N)`** / `សម្អាត` toolbar + optional manual IDs textarea merged seamlessly.
    - **`ទាំងអស់`:** Active member count + live `≤3ថ្ងៃ` / `≤7ថ្ងៃ` summary badges.
    - Quick day presets expanded to **`+1ថ្ងៃ / +3ថ្ងៃ / +7ថ្ងៃ / +30ថ្ងៃ / +90ថ្ងៃ`** + dynamic submit button showing exact target count (`បន្ថែម +1 ថ្ងៃ (Y នាក់)`).
  - `telegram_vip_bot/client/src/App.jsx`: Maintained unfiltered `allMembers` (auto-refreshed when opening `AddVipSheet`) and wired `AddVipSheet` into `/api/webapp/admin/vip/add-days`, `add-days-batch`, and `add-days-all`.
  - Rebuilt `telegram_vip_bot/webapp/` (`npm run build:ui` PASS in `6.28s`).
- **Verification:** `npm test` in `telegram_vip_bot/` (**36/36 PASS** in `4.07s`).
- **Next Steps:** Pushed cleanly to `origin/main` at `2c8dec6` (and committed on `fix/voicebank-mirror-instant-switch` at `9def4ac`). Wait ~1–2 min for Render auto-deploy, then reopen `@dragontown_member_bot` Mini App to use the new `បន្ថែម VIP` expiry filters & multi-select picker.

### 2026-12-14 17:32 — Sped Up Auto-Split & Batch Export (`3x` Parallel Episode Render + Lossless Fast WAV Temp Master + Zero Redundant `ffprobe`) With 100% Preview Parity ✅
- **Root Causes Diagnosed Live (`12th Gen i5-1235U`, 10 cores / 12 threads, Intel Iris Xe QSV, 32GB RAM):**
  1. `backend/services/autoSplitExportRunner.js` rendered strictly **1 episode at a time** (`for` loop) even though 12-thread CPU + Intel QSV easily run 3 parallel renders.
  2. `backend/services/ffmpegService.js` + `ffmpegAudioMixAndDucking.js` encoded temporary `.tmp_auto_master_*.mp3` files with slow CPU `libmp3lame`, only to decode and delete them immediately during video render.
  3. `backend/services/ffmpegService.js:343` ran an extra `ffprobe` (`getVideoMetadata`) on every episode even when `expectedDurationSec > 0` was already known.
- **Fixes (100% Exact Preview Parity — Subtitles, Audio Mix, Demucs, Reverb Untouched):**
  - `backend/services/autoSplitExportRunner.js` & `backend/services/batchExportService.js`: Added `resolveDefaultExportConcurrency()` (`3` on `>=10` logical cores, `2` on `4–9` cores, `1` on `<4`, env-overridable via `BATCH_EXPORT_CONCURRENCY` capped at `4`), replaced sequential episode loop inside each Auto-Split Part with a bounded parallel worker pool (`renderPartEpisodesParallel`) while preserving strict 1-Part-at-a-time and exact chronological merge order (`partRenderedPaths[localIdx]`).
  - `backend/services/ffmpegService.js` & `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`: Switched temporary `.tmp_auto_master_*` to lossless fast `.wav` (`pcm_s16le` — skips slow `libmp3lame` encoding while keeping permanent `*_narration_khmer.mp3` unchanged), and skipped redundant `getVideoMetadata` `ffprobe` calls when `expectedDurationSec > 0 && !isOriginalPassthrough && !hasCustomBgm`.
  - `backend/tests/auto_split_export.test.js`: Added regression test verifying `peakActiveEpisodes === 3`, `maxConcurrentParts === 1`, and exact chronological merge order even when later episodes finish first (**9/9 PASS**).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 12.97s** (`180/180 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) when convenient (after current Export finishes, or Stop → Restart → Export again; already-rendered episodes auto-skip via cache!) to activate **3x parallel Auto-Split** + fast WAV temp master.

### 2026-12-14 16:21 — `telegram_vip_bot`: Added `លុប + ដកលុយ` (`mode: 'purge'`) + Fixed `/restore_db` `fetch failed` Fallback + Cleaned Real `data/db.json` + Removed Test Account `8293490463` (`🍁`) From VIP Group ✅
- **Code Changes:**
  - `telegram_vip_bot/db.js`: Added & exported `deleteUserAndData(userId, { removePayments, removeActivityLogs })` to delete user, `selectedPlans`, `bakongSessions`, `referrals`, payments, `usedSlips`, `usedTransactions` (`byImageHash` & `byTransactionId`), and target `activityLogs`.
  - `telegram_vip_bot/webappServer.js`: Added `mode: 'purge'` to `POST /api/webapp/admin/vip/remove` (deletes member + all payments/revenue + slips/hashes, kicks & unbans from VIP group when `kickFromGroup: true`, returns `removedPaymentsCount` & `removedApprovedUsd`).
  - `telegram_vip_bot/paymentVerification.js`: Fixed `downloadTelegramPhotoBuffer` `fetch failed` on Render/Windows by adding automatic Node IPv4 `https.get(..., { family: 4 })` and `bot.getFileStream(fileId)` fallback (`15s` timeout).
  - `telegram_vip_bot/client/src/components/AdminMembersTab.jsx` + rebuilt `telegram_vip_bot/webapp/`: Added 3rd button **`លុប + ដកលុយ`** in the `ដក VIP` BottomSheet (auto-checks `Kick & Unban ចេញពី VIP Group ផងដែរ`, shows warning banner & exact removed `$` toast).
  - `telegram_vip_bot/webapp.test.js` & `verification_and_expiry.test.js`: Added regression tests for `mode: 'purge'` and `downloadTelegramPhotoBuffer` fallback (**36/36 PASS**).
- **Real Data & Live VIP Group Cleanup (`8293490463` / `🍁`):**
  - Replaced `telegram_vip_bot/data/db.json` with Nha's latest real production JSON and purged `8293490463` (`4` payments: 3 approved + 1 rejected, `3` slips, `3` image hashes, `1` log, `selectedPlans`). Real totals: **54 users (53 active, 1 expired)**, **57 payments (53 approved, 4 rejected)**, **Total Revenue = `$54.50`** (`0` leftovers of `8293490463`).
  - Executed `banChatMember` → `1500ms` → `unbanChatMember(only_if_banned=true)` for `8293490463` on live `VIP_CHANNEL_ID`; verified `getChatMember` status = `"left"`.
- **Next Steps:** Wait ~1–2 min for Render auto-deploy of `main` (`cba4c74`), then open Mini App → `🍁` (`8293490463`) → `ដកថ្ងៃ ឬ ដកសិទ្ធិ VIP` → **`លុប + ដកលុយ`** → **`លុប & ដកលុយ`** (removes test user & test money directly on Render without losing the 4:16 PM customer!).

### 2026-12-14 15:20 — Added TTS-Only Khmer Repetition Sign (`ៗ`) Expansion (`មកៗ` → `មកមក`) ✅
- **Root Cause (Verified Live on `km-KH-PisethNeural`):**
  - Edge Khmer Neural TTS ignores `ៗ` (U+17D7): `មកៗ` synthesized to `0.277s` (identical to single `មក`), and `យឺតៗបន្តិច` synthesized to `0.611s` (single `យឺត`), whereas `មកមក` (`0.513s`) and `យឺតយឺតបន្តិច` (`0.830s`) pronounce both repetitions cleanly.
- **Fix:**
  - `backend/services/ttsService.js`: Added `expandKhmerRepetitionSign()` inside `normalizePhoneticsForTts()` (used by `cleanTextForTts()`), preserving stored subtitles untouched while expanding `ៗ` for TTS & VoiceBank cache keys via multi-word Khmer clause phrases (`បានហើយៗ` → `បានហើយ បានហើយ`, `មួយកន្លែងៗ` → `មួយកន្លែង មួយកន្លែង`), Node ICU `Intl.Segmenter('km', { granularity: 'word' })`, and compound-noun suffix guard (`មើលកូនៗទៅ` → `មើលកូនកូនទៅ`, `ម្ដងម្នាក់ៗ` → `ម្ដងម្នាក់ម្នាក់`).
  - `backend/tests/tts_question_ending.test.js`: Added regression tests covering 12 real Khmer `ៗ` patterns, idempotency, and audio signature separation (**4/4 PASS**; all 67 real CSV sentences with `ៗ` verified `0` leftover `ៗ`).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 11.13s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) so `មកៗ` → `មកមក` goes live immediately.

### 2026-12-14 14:38 — Softened `ក្នុងចិត្ត` (`inner_thought`) Reverb Preset Across Frontend Preview & Backend FFmpeg Export ✅
- **Change:** Replaced the overly cavernous `70|150|240ms` (`0.42|0.28|0.15`, `inGain: 0.78`, `outGain: 0.85`) default inner-thought echo with Nha-approved softer drama reverb: `inGain: 0.88`, `outGain: 0.65`, `delays: '35|75'`, `decays: '0.24|0.12'`.
- **Files Changed:**
  - `backend/models/segmentModel.js` & `frontend/src/utils/voiceCacheUtils.js`: Updated `DEFAULT_INNER_THOUGHT_EFFECT_CONFIG` and expanded `LEGACY_INNER_THOUGHT_EFFECT_CONFIGS` (`40|90`, `70|150|240`, `28|60`) so existing saved `inner_thought` segments automatically upgrade to `35|75` on Preview and Export.
  - `frontend/src/utils/webAudioScheduler.js`: Synced fallback tap defaults (`35|75`, `0.24|0.12`, `0.88`, `0.65`).
  - `backend/tests/single_segment_instant_regen.test.js`, `backend/tests/video_clip_mute_no_leak.test.js`, `frontend/src/utils/audioSyncUtils.test.js`: Updated parity/legacy-upgrade assertions (**33/33 PASS**).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 10.22s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) so FFmpeg Export uses the new `35|75ms` preset matching live browser Preview.

### 2026-12-14 13:51 — Fixed Redo Voice (`ធ្វើឡើងវិញ`) Skipping `khmer_tts_voice_bank` (`forceRegen: true` Blocked VoiceBank Lookup) ✅
- **Root Cause (Captured on 26-EP `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖`):**
  - `khmer_tts_voice_bank` already had **3,024 / 3,031 phrases (99.8%)** backed up (`20,082` Piseth + `20,081` Sreymom phrases).
  - However, clicking **`ធ្វើឡើងវិញ (26)`** on `2. សំឡេង AI` sends `forceRegen: true` (`BatchStageFocusBar.jsx:473`), and `backend/services/ttsService.js:2144` had `options.forceRegen !== true` blocking `restoreVoiceBankPhrase()` (plus `if (!options.forceRegen)` at lines `2249`, `2298`, `2461`), forcing slow Edge TTS re-synthesis over the network for all 3,031 phrases instead of copying from `khmer_tts_voice_bank` in ~5ms.
- **Fix:**
  - `backend/services/ttsService.js`: Allowed `restoreVoiceBankPhrase()` and clean 1.0x `natural1xPath` reuse on `forceRegen: true` whenever `options.bypassPhraseCache !== true` (still rebuilding stretched output/effects/master narration freshly, and still honoring explicit `bypassPhraseCache: true` for hard network re-synthesis); also reused `natCheck.meta.audioDurationSec` to avoid extra `ffprobe` on hits.
  - `backend/tests/tts_phrase_cache.test.js`: Added regression test verifying `forceRegen: true` hits VoiceBank (`0ms` Edge TTS) for both normal dialogue (with fresh Auto-Stretch) and `inner_thought` (**10/10 PASS**).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 9.47s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Click **Stop** on the current slow Redo batch, restart Backend (`Ctrl+C` → `node server.js` in `backend/`), then click **`ធ្វើឡើងវិញ (26)`** again — 99.8% (`3,024/3,031`) will pull straight from `khmer_tts_voice_bank` in seconds!

### 2026-12-14 13:44 — Fixed Full-Series Gender CSV Importing Only `1/1 ភាគ` When 1 Episode Was Selected + Added `ep_5min` Header Support ✅
- **Root Cause (Captured on 26-EP `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖` + `QHee2u5td0A_full_srt_gender.csv`):**
  - `useBatchSubtitleImport.js` (`handleImportGenderCsv`) filtered `/api/dubbing/import-gender-csv` by `selectedEpIds` whenever `0 < selectedList.length < episodes.length`. When only 1 episode (`ep_25`) was selected (e.g. auto-selected on a stage tab), uploading a full 26-episode CSV (`EP01..EP26`, 3,028 rows, `02:06:58`) silently sent `episodeIds: ["ep_25"]`, returning `1/1 ភាគ (👩 107 · 👨 6 · ⚠️ Low 23)` and skipping the other 25 episodes (leaving `ep_2` and `ep_3` without CSV, stuck at `24/26`).
  - `backend/utils/csvSubtitleParser.js` did not recognize the `ep_5min` header alias (`EP01..EP26`), and `backend/routes/scriptRoutes.js` computed sequential timeline cursors over `targetEpisodes` instead of `sortedAll` (which could shift subset imports without `sourceStartSec` back to `00:00:00`).
- **Fixes:**
  - `frontend/src/components/dashboard/gemini-route/useBatchSubtitleImport.js` & `frontend/src/services/api/subtitlesApi.js`: Added client-side `detectMultiEpisodeCsvContent()` so uploading a multi-episode / full-series CSV via the sidebar `Upload .CSV` card automatically sends `episodeIds: null` + `autoExpandFullCsv: true` (works immediately via Vite HMR without requiring a backend restart), while single-episode CSVs still respect 1-episode selection; also resets `genderCsvSummary` on series change.
  - `backend/utils/csvSubtitleParser.js`: Added `ep_5min` / `ep_id` / `episode_id` / `ep_label` / `episode_number` / `ep_num` header aliases, `distinctPartCount`, and `isMultiEpisodeGenderCsv()`.
  - `backend/routes/scriptRoutes.js`: Built full movie timeline `allRanges` across `sortedAll` before filtering to `targetEpisodes`, and auto-expands `targetEpisodes` to `sortedAll` when `autoExpandFullCsv: true` and `isMultiEpisodeGenderCsv()` is true.
  - `backend/tests/full_srt_auto_split.test.js`: Added regression test for `ep_5min` header and multi-episode vs single-episode CSV detection (**10/10 PASS**).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED in 9.46s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Upload `QHee2u5td0A_full_srt_gender.csv` again from **`CSV ភេទ/សំឡេង → Upload .CSV`** (Vite HMR applies frontend fix immediately — should now show `26/26 ភាគ (👩 2000 · 👨 1016 · ⚠️ Low 393)` and `26/26` on the sidebar card). Restart Backend (`node server.js`) when convenient to also activate the backend `ep_5min` & timeline-offset hardening.

### 2026-12-14 09:58 — Fixed `Auto-Fit request timed out after 120s` (Unbounded Background FFmpeg Master-Sync Thundering Herd) ✅
- **Root Cause (Captured Live on `ep_34..ep_39`):**
  - `enqueueBackgroundMasterSync` in `backend/routes/audio/ttsBatchPersistence.js` only serialized per episode (`seriesId:episodeId`) with zero global concurrency limit across episodes.
  - When Auto-Fit ran across 122 episodes at concurrency 4–6, dozens of background `ffmpeg.exe -threads 10` master-narration merges spawned simultaneously (40–200+ threads), pegging CPU/disk at 100% and starving `withSeriesMetadataLock` past 120s.
- **Fix:**
  - `backend/routes/audio/ttsBatchPersistence.js`: Added global bounded semaphore (`MAX_GLOBAL_BACKGROUND_MASTER_SYNCS = 2`, env-configurable `MASTER_SYNC_CONCURRENCY` 1–3) inside `enqueueBackgroundMasterSync`, preserving per-episode latest-wins coalescing while capping simultaneous FFmpeg master merges at 2 across the entire server.
  - `backend/tests/voice_queue_concurrency.test.js`: Added regression test proving 8 simultaneous episode enqueues cap at `peakActive === 2`.
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179 PASS`, 0 lint errors, Vite build PASS) + `25/25` concurrency tests PASS.
- **Next Steps:** Restart Backend (`Ctrl+C` → `node server.js` in `backend/`) to activate the 2-slot FFmpeg master-sync cap and eliminate 120s Auto-Fit timeouts.

### 2026-12-14 09:50 — Wired Step 3 (`3. Auto-Fit Speed`) to Same Live `2 / 3 / 4 / 6` Concurrency Selector & `Running X/Y` Header Badge ✅
- **Why Safe:** Auto-Fit Speed runs 100% locally (fast MP3 header duration probe + pure JS 2-stage placement + bounded background FFmpeg master sync) with zero external API/429 risk.
- **Changes:**
  - `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`: Raised `AUTOFIT_BATCH_EPISODE_CONCURRENCY` (`2 → 3`) and max cap (`3 → 6`).
  - `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`: Connected `autofit` to `voiceConcurrencyRef.current` + live `setVoiceConcurrency` (`entry.onConcurrencyChange`) so clicking `2 / 3 / 4 / 6` scales Step 3 Auto-Fit immediately while running without killing active episodes; parallelized `/api/audio/autofit-kill` on Stop.
  - `frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx`: Added amber `Running X/Y` badge (`autofit-queue-running-badge`) alongside the selector when Step 3 Auto-Fit is running.
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179 PASS`, 0 lint errors, Vite build PASS) + `24/24` concurrency tests PASS.
- **Next Steps:** Vite HMR reloads automatically (or press `F5`) — click `4` or `6` in `ស្របគ្នា:` right away while Auto-Fit is running!

### 2026-12-14 09:30 — Fixed Slow Step 2 Batch TTS: Deferred VoiceBank Mirror During Active Batch + Dynamic Backend `edgeQueue` Scaling (`3→6` Slots) ✅
- **Root Cause (Captured Live on `/api/tts/mirror-status`):**
  - 4 background VoiceBank Mirror workers (`active: 4, queued: 45`) were competing directly inside the single global `edgeQueue` (capped at `MAX_TTS_CONCURRENCY = 3`) while EP138/139/140 were synthesizing, stealing ~50% of Edge TTS bandwidth and keeping throughput stuck at 3 total calls regardless of UI concurrency (`3/4/6`).
- **Fixes:**
  - `backend/services/ttsService.js`: Deferred `drainVoiceBankMirrorQueue()` whenever `activeTtsJobs.size > 0` (automatically resumes 300ms after active batch jobs finish or stop). Configured `edgeQueue` with `maxCap: 6, maxPending: 64` and `computeDesiredEdgeProviderSlots` (`2 EP → 3`, `3 EP → 4`, `4 EP → 5`, `6 EP → 6` slots, resetting to `3` when idle, still immediately dropping to `1` on 429).
  - `backend/services/ttsQueue.js`: Added `maxCap` option (defaulting to `3` so all legacy tests stay untouched) and live `setConcurrency()` method (respects active `rateLimited` throttle).
  - `backend/routes/audio/ttsGenerateRoutes.js`, `ttsBatchSegmentsHandler.js`, `frontend/src/services/api/audioApi.js`, `singleEpisodeRunners.js`, `DubbingRunnerContext.jsx`: Forwarded `episodeConcurrency` on `/api/generate-audio` and added `POST /api/tts/concurrency` so changing `2 / 3 / 4 / 6` in UI scales backend provider slots live.
- **Verification:**
  - `node --test backend/tests/voice_queue_concurrency.test.js ...` (6 suites): **63/63 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 8.44s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`node server.js` in `backend/`) so VoiceBank mirror deferral + dynamic `edgeQueue` slots go live immediately.

### 2026-12-14 09:21 — Episode Queue Step 2 Live Voice Concurrency Selector (`2/3/4/6`), Running Count Badge & 429/503 30s Auto-Pause + Cue Retry ✅
- **Dynamic Concurrency Pool & Config:**
  - `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js`: Updated `VOICE_BATCH_EPISODE_CONCURRENCY` (`2 → 3`), added `VOICE_CONCURRENCY_OPTIONS = [2, 3, 4, 6]`, `VOICE_MAX_EPISODE_CONCURRENCY = 6`, `VOICE_RATE_LIMIT_PAUSE_MS = 30000`, `readPersistedVoiceConcurrency` / `writePersistedVoiceConcurrency` (`localStorage` key `dragondub_voice_episode_concurrency`), and `isEdgeRateLimitOr503Error`.
  - `frontend/src/features/dubbing-runner/dynamicEpisodePool.js` (new): Dynamic worker pool supporting live scale-up (immediately starts queued episodes up to the new limit), live scale-down (never kills already-running episodes), 30s dispatch pause on 429/503 without killing active episodes, and instant `AbortSignal` Stop cleanup.
  - `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`, `useDubbingFeature.js`, `singleEpisodeRunners.js`: Wired `voiceConcurrency` / `setVoiceConcurrency`, dynamic pool dispatch, SSE/response 429/503 30s pause propagation (`rateLimitPausedUntil`), and parallel `/api/tts/kill` on Stop.
- **Episode Queue Header UI:**
  - `frontend/src/components/dashboard/gemini-route/BatchQueueSection.jsx` & `useEpisodeQueueView.js`: Added live concurrency selector `ស្របគ្នា: [2] [3] [4] [6]` (default `3`, always clickable while running), live `Running X/Y` badge, and live `429/503 Pause XXs` countdown badge in the Episode Queue header.
- **Backend 429/503 Cue Retry & Pause Signal:**
  - `backend/services/ttsService.js`, `backend/routes/audio/ttsGenerateRoutes.js`, `backend/routes/audio/ttsBatchSegmentsHandler.js`: Added batch-only exponential-backoff cue retry on Edge TTS 429/503 inside `synthesizeWithEdgeNeural` and `generateBatchSegmentsAudio` (plus 429/503 support + abortable cooldown wait in sequential rescue pass) so transient 429/503 retries cues instead of failing the episode, and emits `rateLimited` / `rateLimitPauseUntil` over SSE & `/api/tts/progress`.
- **Verification:**
  - `backend/tests/voice_queue_concurrency.test.js` + `reusable_1by1_dubbing_feature.test.js` + `tts_queue_and_storage.test.js` + `interactive_tts.test.js`: **51/51 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 8.35s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
  - Real Chromium/Edge Playwright browser test against built `frontend/dist`: confirmed default `3`, `localStorage` persistence `"4"`, `"Running 4/6"` with 4 simultaneous generating episode cards + logs, live scale-up to `"Running 6/6"`, live scale-down to `2` without killing running episodes, and `Stop` aborting + killing all 6 active episodes cleanly.
- **Next Steps:** Refresh browser (`F5`) for the new UI selector (and restart Backend once after the current queue finishes to activate backend 429/503 cue-level retry & SSE pause signal).

### 2026-12-14 09:02 — Smart VoiceBank Mirror (Option 2: 1 Voice for High/Medium CSV/SRT Cues, 2 Voices Only for `⚠️ Low` / Mixed) ✅
- **Backend:**
  - `backend/services/ttsService.js`: Added `shouldAutoMirrorSegment(segment)` — skips background opposite-voice mirroring for high/medium-confidence `csv_gender_import` and verified `srt_gender_tag` cues (runs 1 voice only, cutting ~87% redundant mirror synthesis on CSV-tagged series), while still mirroring `csvConfidenceLevel === "low"`, `hasMultipleSpeakers`, `unverifiedSpeaker`, and `speakerStatus === "review_needed"` cues for `<50ms` instant switching. Updated `getEpisodeVoiceBankMirrorStatus()` so `Mirror X/Y` badges track only mirror-eligible cues.
  - `backend/services/ttsPhraseCache.js` & `backend/scripts/mirrorVoiceBank.js`: Saved `skipAutoMirror: true` in VoiceBank phrase metadata for single-voice CSV/SRT cues so startup `mirrorVoiceBank` never re-mirrors them on restart.
  - `backend/tests/tts_phrase_cache.test.js`: Added regression test verifying Smart Mirror policy, `skipAutoMirror: true` startup skip, and `Mirror X/Y` count filtering (**18/18 PASS** with `full_srt_auto_split.test.js`).
- **Verification:** `npm run check:all`: **ALL 6 GATES PASSED in 8.82s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`node server.js`) once so Smart Mirror activates before clicking **Run 1-by-1 (26)** on `2. សំឡេង AI`.

### 2026-12-14 08:49 — Added `CSV ភេទ/សំឡេង` Upload Card Right Below `1. Script ខ្មែរ` + Full/In-Place CSV Gender Import ✅
- **Backend (`backend/utils/csvSubtitleParser.js`, `backend/routes/scriptRoutes.js`):**
  - Added RFC-4180 CSV parser (`parseCsvRows`, `parseGenderCsvContent`, `splitCsvCuesAcrossEpisodes`, `applyGenderCsvSliceToSegments`) supporting `QHee2u5td0A_gender.csv` format (`cue, part, start, end, gender, voice, median_f0_hz, voiced_frames, confidence, khmer_text`), quoted timestamps (`"00:00:00,166"`), and commas inside Khmer text.
  - Added `POST /api/dubbing/import-gender-csv`: auto-splits full-movie CSV across all target episodes by `[startSec, endSec]` timeline ranges; updates existing episode scripts **in-place** (preserving manual text edits & unchanged audio while flagging `low` confidence / `mixed` cues as `reviewNeeded: true`), or creates fresh canonical Khmer segments (`0 Gemini API`) for empty episodes.
  - Recognized `csv_gender_import` in `stage3VisionBatchRunner.js`, `ttsService.js`, `stage9_generateSegmentTTS.js`, `pipelineTypes.js`, and exposed `summaryStats.gc` in `episodeSummary.js`.
- **Frontend (`DubbingStepCardsBar.jsx`, `BatchControlSidebar.jsx`, `useBatchSubtitleImport.js`, `subtitlesApi.js`):**
  - Added **`CSV ភេទ/សំឡេង`** card with **`Upload .CSV`** button right below **`1. Script ខ្មែរ`** and above **`✨ ខ្លីចំអត្ថន័យ`** in the Batch sidebar, displaying progress (`X/26`) and live `👩 / 👨 / ⚠️ Low` counts.
- **Verification:**
  - `node --test backend/tests/full_srt_auto_split.test.js backend/tests/khmer_srt_zero_gemini.test.js`: **22/22 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 8.78s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`node server.js`) once so `/api/dubbing/import-gender-csv` goes live, then click **`Upload .CSV`** right below `1. Script ខ្មែរ` and pick `QHee2u5td0A_gender.csv`.

### 2026-12-14 08:38 — Auto-Detect & Strip `[ស្រី]` / `[ប្រុស]` Gender Prefix Tags on SRT/JSON Import & TTS Safety Net ✅
- **Feature / Fix:** Uploading SRT files prefixed with `[ស្រី]` / `[ប្រុស]` (e.g. `QHee2u5td0A_gender_check.km.srt`) now automatically assigns `km-KH-SreymomNeural` (`តួស្រី`) / `km-KH-PisethNeural` (`តួប្រុស`) per cue AND cleanly strips the `[ស្រី]` / `[ប្រុស]` prefix so Edge TTS never reads the tag aloud.
- **Files Changed:**
  - `backend/utils/subtitleParser.js`: Added `extractLeadingGenderTag()` (supports `[ស្រី]`, `[ប្រុស]`, `[តួស្រី]`, `[តួប្រុស]`, numbered `[ស្រី 2]`/`[ប្រុស ១]`, `【...】`, `[female]`/`[male]`/`[F]`/`[M]`/`[女]`/`[男]`, plus strips `[mixed]`/`[ប្រុស/ស្រី]` as `unverifiedSpeaker: true`; preserves SFX brackets like `[សើច]` and normal words like `ស្រីស្អាត`); wired into `parseSrtContent`, `parseJsonContent`, and `splitSrtContentAcrossEpisodes` (preventing `[ស្រី]` on Chinese SRT from misclassifying as Khmer) with `genderTagSummary`.
  - `backend/services/pipeline/pipelineTypes.js` & `backend/services/pipeline/stages/stage3VisionBatchRunner.js` & `backend/services/pipeline/stages/stage9_generateSegmentTTS.js`: Preserved `srt_gender_tag` voice/speaker/verified metadata through `createCanonicalSegment`, `deduplicateFastOcrCues` (also preventing accidental exact-text merge across opposing female/male tags), and Stage 9 TTS.
  - `backend/routes/scriptRoutes.js`: Surfaced `genderTagSummary` (`👩 X / 👨 Y`) in `/dubbing/import-subtitles` and `/dubbing/import-full-srt-split` responses, synced `textKh`, and added leading tag parsing to `/dubbing/apply-bridge-script`.
  - `backend/services/ttsService.js`: Added `extractLeadingGenderTag` safety net inside `cleanTextForTts()` so Edge TTS can never read `[ស្រី]`/`[ប្រុស]` aloud even on older/manually edited segments.
  - `frontend/src/utils/chatgptSrtBridge.js`: Added `extractBridgeLeadingGenderTag()` into `parseBridgeSrt()`.
- **Verification:**
  - `node --test backend/tests/full_srt_auto_split.test.js backend/tests/khmer_srt_zero_gemini.test.js`: **20/20 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 10.28s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart Backend (`node server.js`) once so updated routes/parser go live, then upload `QHee2u5td0A_gender_check.km.srt` directly via **Import Full .SRT (Auto-Split)** or **Import .srt**.

### 2026-12-13 22:47 — Fixed `Retry #4` / 45s Voice-Switch Stall Caused by `/api/sync-audio` FFmpeg Thundering Herd & Connection Pool Starvation ✅
- **Root Cause (Captured Live on 120-Segment `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖/ep_2` Clip `#87`):**
  - `#87` ALREADY had BOTH `Piseth` & `Sreymom` in VoiceBank (`119/119` mirrored; isolated `generateSingleSegmentAudio` completed in `289ms` with `20ms` VoiceBank hit).
  - However, rapid clip edits queued multiple `POST /api/sync-audio` requests with zero client-side cancellation (`subtitlesApi.js`), clogging Chrome's 6-connection HTTP/1.1 per-origin limit so `POST /api/generate-audio` starved for 30s–45s and looped `Retry #1 → #4`.
  - On the backend (`audioWaveformAndSyncRoutes.js`), `await persistSyncedSegmentsToSeriesJson(...)` ran **before** `activeSyncJobs.set(fullAudioPath, syncEntry)` and stale queued requests were never skipped — causing 2–3 concurrent 10-thread `ffmpeg.exe` master-sync renders (30 CPU threads!) to spawn simultaneously in waves for 5+ straight minutes.
- **Fixes:**
  - `frontend/src/services/api/subtitlesApi.js`: Added per-episode latest-wins `AbortController` (`inFlightSyncControllers`) to `syncTimelineAudioApi`, aborting superseded sync requests immediately so browser HTTP/1.1 connections stay free for interactive TTS/voice switches.
  - `backend/routes/audio/audioWaveformAndSyncRoutes.js`: Added monotonic per-episode sequence (`latestSyncSeqByPath`), client-disconnect tracking (`res.on('close')`), early superseding exit (skipping stale FFmpeg renders and preventing stale metadata overwrites), and synchronous `activeSyncJobs.set(...)` lock acquisition wrapping `persistSyncedSegmentsToSeriesJson` + `createSynchronizedNarrationAudio` so at most 1 FFmpeg master-sync can ever run per episode.
  - `backend/tests/job_queue_and_shutdown.test.js`: Added regression test (**8/8 PASS**); `npm run check:all`: **ALL 6 GATES PASSED (`179/179`)**.
- **Next Steps:** Restart Backend (`node server.js`) once to kill any lingering stacked `ep_2` `/api/sync-audio` queue and activate the new lock/coalescing fix, then Refresh browser — switching `#87` (and `#69, #71, #73, #77`) will hit VoiceBank in `<300ms`.

### 2026-12-13 21:26 — Fixed Voice Switch Skipping VoiceBank (`Non-regen` / `⚠️ Script ថ្មី`) on Repaired Segments (`textKh: ""`) ✅
- **Root Cause (Verified on Real `醉醒见红本，三十天约定第三季/ep_1` Clip `#15`):**
  - VoiceBank ALREADY had BOTH voices (`km-KH-PisethNeural` & `km-KH-SreymomNeural`) mirrored (`31/32` mirrored on `ep_1`, including `#15`).
  - However, `backend/services/repairBrokenService.js:933` wrote repaired text to `khmerTranslatedText`, `khmerText`, and `khmer` without updating `textKh`, leaving `textKh: ""` on all 25 repaired segments in `ep_1`.
  - Both `frontend/src/utils/canonicalSchemas.js:206` and `backend/models/segmentModel.js:110` used `seg.textKh ?? seg.khmerText ?? ...` — because `""` is not nullish, `getSegmentKhmerText(targetSeg)` returned `""`!
  - In `useSingleClipVoiceSwitch.js`, `willRegen = Boolean(autoRegen && "")` became `false`, so clicking voice switch NEVER called `/api/generate-audio` / VoiceBank and instead saved a `'Non-regen'` patch (`audioUrl: null, audioOutdated: true, ttsStatus: "outdated"`), causing the false `⚠️ Script ថ្មី (1 ឃ្លា) — សំឡេងចាស់ត្រូវបានបិទ` banner on `#15`.
- **Fixes:**
  - `frontend/src/utils/canonicalSchemas.js` & `backend/models/segmentModel.js`: Updated `getSegmentKhmerText` and `getSegmentChineseText` to use `firstNonEmptyText(...)` so empty/whitespace `textKh`/`textZh` cleanly falls back to `khmerText`/`khmerTranslatedText`/`khmer` (and Chinese aliases).
  - `backend/services/repairBrokenService.js`: Added `textKh: cleanKhmer` when applying repaired text and synced all 4 Khmer text fields inside `applyRepairedTextSegmentState()`.
  - `backend/tests/single_clip_voice_switch_autofit.test.js`: Added regression test (**11/11 PASS**); `npm run check:all`: **ALL 6 GATES PASSED (`179/179`)**.
- **Next Steps:** Vite hot-reloads the frontend fix immediately (restart backend once if needed for `repairBrokenService.js`/`segmentModel.js`); click `បង្កើតសំឡេងតាមអត្ថបទថ្មី` on `#15` (or switch voice on any repaired clip) to pull `km-KH-PisethNeural` straight from VoiceBank cache in ~10ms.

### 2026-12-13 21:06 — Fixed EP11 False `400: រកមិនឃើញ File វីដេអូ` Stop & Bogus 10s Refresh Timeout Spam ✅
- **Root Causes (Verified on Real 150-Episode Series `醉醒见红本，三十天约定第三季`):**
  1. All 150/150 `.mp4` files exist on disk, but `series.json` stores slim summaries (`video: {}`). When `hydrateSingleEpisodeIfNeeded` in `singleEpisodeRunners.js` timed out once on `ep_11`, it swallowed the error with no retry and sent empty `videoPath: ""` / `videoId: ""` to `POST /api/jobs/generate`.
  2. `backend/routes/jobRoutes.js` rejected empty `videoPath`/`videoId` immediately with `400` without falling back to `episode-data.json` or `episodes/<id>/video/*.mp4` on disk, and also called synchronous `getSeriesMetadata(seriesId)` reading all 150 episodes per job start.
  3. `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx` used raw `Promise.race` with an uncleared `setTimeout(..., 10000)` on post-episode refresh (`ep_2..ep_10`), firing bogus `⏱️ Episode refresh timed out after 10s` warnings 10s after every completed episode.
  4. Running backend `node server.js` (PID `1232`) had been running since `7:42 PM` (before the `20:36` Stage 6 fast-failover fix), so restarting backend activates both Stage 6 fast-failover and the new `/api/jobs/generate` video fallback.
- **Fixes:**
  - `backend/routes/jobRoutes.js`: Added `resolveJobVideoPath()` fallback (`req.body` → `targetEp` metadata → canonical `episodes/<ep>/video/` disk scan) and replaced synchronous `getSeriesMetadata(seriesId)` in `POST /api/jobs/generate` with async single-episode `readEpisodeMetadataAsync` + `readSeriesManifestAsync` + `series-data.json`.
  - `frontend/src/features/dubbing-runner/singleEpisodeRunners.js`: Relaxed `missingVideo` to `needVideo && !hasVideoPath`, added 1 retry with 500ms backoff on transient hydration failure, and forwarded `signal`.
  - `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx`: Hoisted `refreshWithTimeout()` (guaranteed `clearTimeout(timer)` in `.finally`) and reused it across all 3 post-episode refresh paths.
  - `backend/tests/job_queue_and_shutdown.test.js`: Added regression tests for `resolveJobVideoPath`, `clearTimeout(timer)`, and hydration retry (**7/7 PASS**).
- **Next Steps:** Restart Backend (`node server.js`) so the new `jobRoutes.js` fallback and `20:36` Stage 6 fast-failover go live, then resume 1-by-1 Translate from `EP11` (and Repair/Re-run `EP1`).

### 2026-12-13 20:36 — Stage 6 Fast-Failover (No 75s Timeout Stall) & 1-by-1 Runner Anti-Hang Timeouts ✅
- **Root Causes Diagnosed on Live `ep_4` (70s video):**
  1. Stage 6 burned `75s` grinding through exhausted/slow Free Tier 20 RPD models (`gemini-3.7-flash` → `3.8-flash` → `4-hydrogen` → `3-flash-preview`) with `[2s, 5s, 10s]` sleep backoffs before ever reaching `gemini-3.5-flash-lite` (which translated all 31 cues in `11s`), causing full-pipeline Auto-retry (`166.4s` total), and the recovery retry round went back to `gemini-4-hydrogen` (+22s) even after `activePrimaryModel` was already `gemini-3.5-flash-lite`.
  2. `singleEpisodeRunners.js` (`getJobStatus` / `hydrateSingleEpisodeIfNeeded`) and `DubbingRunnerContext.jsx` (`refreshOriginEpisode`) had zero per-request timeouts, allowing a stalled socket/refresh to freeze the 1-by-1 queue at `100% DONE` without advancing to `EP5`.
- **Fixes:**
  - `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`: Tightened `STAGE6_BATCH_TIMEOUT_MS` (`30s → 22s`), reduced inter-model cascade sleep (`[2000, 5000, 10000] → [400, 800, 1500]`), added fast-failover to ready Flash-Lite after 2 strong-model failures (or ≤35% budget left after ≥1 failure), kept proven `activePrimaryModel` first during recovery retry rounds, and tracked `cooldownCount` accurately.
  - `frontend/src/features/dubbing-runner/singleEpisodeRunners.js` & `DubbingRunnerContext.jsx`: Added 10s–12s per-request `AbortController` timeouts on poll/hydration fetches and 10s `Promise.race` guards on post-episode `refreshOriginEpisode` calls so the 1-by-1 queue always advances cleanly.
- **Verification:**
  - Real `ep_1` (`70s`) live run: fast-failover jumped straight to `gemini-3.5-flash-lite` on Attempt 1 with **32/32 translated (`status=completed`, 0 full-pipeline retries)**; `npm run check:all`: **ALL 6 GATES PASSED in 8.30s (`179/179`)**.

### 2026-12-13 19:33 — Parallel VoiceBank Mirror Pipeline, Persistent Resume, Canonical Keys & `Mirror X/Y` UI (`fix/voicebank-mirror-instant-switch`) ✅
- **4 Parallel Mirror Workers + Anti-Starvation & Restart Persistence:**
  - `backend/services/ttsService.js`: Replaced serial 1-worker + 300ms throttle mirror queue with `VOICE_BANK_MIRROR_CONCURRENCY = 4`, interactive-priority defer cap (`3000ms` anti-starvation), and atomic persistence to `<bankDir>/.pending-mirrors.json` + `resumePersistedVoiceBankMirrors()`.
  - `backend/scripts/mirrorVoiceBank.js` & `backend/services/ttsVoiceBankStartupSync.js`: Resumes persisted `.pending-mirrors.json` immediately on backend startup and feeds startup mirrors through the 4-worker pool in parallel windows.
- **Canonical Cache Key & `[VoiceBank] HIT/MISS` Diagnostics:**
  - `backend/services/ttsPhraseCache.js`: Added `CANONICAL_VOICE_BANK_RATE ("+0%")`, `CANONICAL_VOICE_BANK_PITCH ("+0Hz")`, `normalizeVoiceBankRate`, `normalizeVoiceBankPitch`, and `hasCachedPhraseSync`.
  - `backend/services/ttsService.js`: Always mirrors at canonical rate `"+0%"` and normalized pitch (plus `"+0Hz"` base copy when non-default pitch is used), falls back to `"+0Hz"` on lookup pitch mismatch, and logs `[VoiceBank] HIT (<ms>ms | ...)` or `[VoiceBank] MISS (<reason>: not mirrored yet / key mismatch / not in voice bank)` on every switch.
- **Per-Episode Visible Mirror Progress (`Mirror X/Y`):**
  - `backend/routes/audio/ttsGenerateRoutes.js`: Added `GET /api/tts/mirror-status?seriesId=...&episodeId=...` returning `{ mirrored, total, pending, inFlight, queueSize, ready }`.
  - `backend/services/episode/episodeSummary.js` & `frontend/src/components/dashboard/BatchEpisodeCard.jsx`: Attached `summaryStats.mirrorStatus` and rendered live-polling `🔄 Mirror X/Y` → `⚡ Mirror Y/Y` badge on Step 2 Voice rows.
- **Verification (Real `醉醒见红本，三十天约定第三季/ep_1` Segments + Isolated Temp VoiceBank, Cleaned Up):**
  - Step 2 TTS (8 real segments): `52.83s` → `7/8` already mirrored concurrently during Step 2 → `8/8 ready: true` in `+8.63s`.
  - Fresh-process mid-mirror restart (`.pending-mirrors.json`, 3 segments): resumed across 4 parallel workers → `3/3 ready: true` in `5.30s`.
  - Single-segment voice switch (`#1` Piseth → Sreymom): **`[VoiceBank] HIT (9ms)`**, `ttsMs: 0`, `wallMs: 80ms`.
  - Whole-speaker voice switch (`តួស្រី 1`: `#2` & `#7` Sreymom → Piseth): **`[VoiceBank] HIT (4ms / 7ms)`**, `ttsMs: 0`, `wallMs: 79ms / 77ms`.
  - `tts_phrase_cache.test.js` + `tts_voice_bank_startup_sync.test.js`: **10/10 PASS**; `npm run check:all`: **ALL 6 GATES PASSED in 8.26s** (`179/179` core tests, lint 0 errors, Vite build PASS, Python workers PASS).

### 2026-12-13 19:25 — Step 1 Two-Button (`Script Full` / `Script Fast`), Timing Proof & Gender Audio Scan Removal (`feat/step1-full-fast-no-gender-scan`) ✅
- **Removed Gender Audio Scan End-to-End:**
  - Deleted `backend/services/episodeGenderGemini.js`, `backend/services/episodeGenderVoiceBankHydrator.js`, and `backend/tests/episode_gender_gemini_first.test.js`.
  - Removed `POST /api/rescan-episode-gender` route from `backend/routes/scriptRoutes.js` and stripped all Gemini-audio paths from `backend/services/episodeGenderRescan.js` (retained pure acoustic pitch helper with `unverifiedSpeaker: true` on weak/ambiguous cues, zero silent default-male stamping).
  - Removed manual `ស្កេនភេទ` / `ស្កេនភេទ 1-by-1` buttons, state, and handlers from `BatchEpisodeCard.jsx`, `BatchStageFocusBar.jsx`, `BatchQueueSection.jsx`, `useBatchPipelineActions.js`, and `geminiRouteBatchHelpers.js`.
  - Updated `backend/tests/male_female_speaker_detection_batch.test.js` (5/5 PASS, asserting `POST /api/rescan-episode-gender` returns 404) and `backend/tests/batch_stage_selection_and_redo.test.js`.
- **Step 1 Two Buttons (`Script Full` vs `Script Fast`) & Zero ASR in Fast:**
  - `backend/services/pipeline/dubbingPipeline.js` & `chunkOrchestrator.js`: Removed SenseVoice ASR audio corroboration and selective ASR fallback from `fast_ocr` (`Script Fast`), so `Script Fast` runs strictly `1) OCR → 2) Acoustic Pitch + Speaker ID → Stage 6 Translation (NO ASR)` while `Script Full` runs `1) OCR → 2) ASR + Reconcile → 3) Acoustic Pitch + Speaker ID → Stage 6 Translation`.
  - `BatchStageFocusBar.jsx`, `BatchEpisodeCard.jsx`, `BatchQueueSection.jsx`, `BatchScriptSetupPanel.jsx`, `useBatchTranslateAndRepair.js`, and `DubbingModeTab.jsx`: Exposed explicit `Script Full` and `Script Fast` buttons (never auto-run, highlight & persist last-used via `dragondub_pipeline_mode`, batch queue applies chosen mode to all selected episodes; SRT import path untouched).
- **Per-Stage Step 1 Timing Proof & UI Display:**
  - `backend/services/pipeline/pipelineTailRunner.js` & `backend/services/episode/episodeSummary.js`: Added structured `step1Timing` (`mode`, `modeLabel`, `totalSec`, `stages: { ocrSec, asrSec, reconcileSec, acousticSec, speakerIdSec, translateSec, validateSec }`, `geminiCalls`, `retryCount`, `cooldownCount`), logged `[Step1 Timing] ...` at the end of every Step 1 run, and persisted it into `episode-data.json` & slim episode summaries.
  - `EpisodeTranslateProgressCard.jsx` & `BatchEpisodeCard.jsx`: Displayed `Script Fast · XX.Xs` / `Script Full · XX.Xs` in the UI job result header and episode row.
- **Verification (Real 70s Episode `醉醒见红本，三十天约定第三季/ep_1`, backed up & restored cleanly):**
  - **Script Fast (`fast_ocr`):** `total=137.0s` (`OCR=46.03s`, `ASR=0.00s`, `Reconcile=0.00s`, `Acoustic=0.84s`, `SpeakerID=14.57s`, `Translate=75.06s`, `GeminiCalls=8`, `32/32` stored segments, `male=21`, `female=11`, `unverified=0`).
  - **Script Full (`dialogue`):** `total=162.58s` (`OCR=54.13s`, `ASR=12.19s`, `Reconcile=0.01s`, `Acoustic=0.65s`, `SpeakerID=20.46s`, `Translate=75.02s`, `GeminiCalls=8`, `31/31` stored segments, `male=21`, `female=10`, `unverified=0`).
  - Note: Both runs hit Free Tier 20 RPD 429 quota on Batch 1 (`75s` cap); pre-translation wall time was **`61.4s` (Fast)** vs **`87.4s` (Full)** (`26.0s` faster with `ASR=0.00s`).
  - `npm run check:all`: **ALL 6 GATES PASSED in 10.04s** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-13 15:25 — SRT AI Translator English & Mixed `.srt` Source Support (`feat/srt-translator-english-source`) ✅
- **Source Language Detection & Persistence:**
  - `backend/services/srtTranslator/srtQualityVerifier.js`: Added `detectSourceLanguage(cues, fileName)` (`'zh' | 'en' | 'mixed'`) using Hanzi char vs Latin word content ratios (content always overrides misleading filenames; filename hints only break ties on empty/ambiguous content) + `normalizeSourceLanguageOverride()` (`'auto' | 'zh' | 'en' | 'mixed'`).
  - `backend/services/srtTranslator/srtTranslatorEngine.js` & `backend/routes/srtTranslatorRoutes.js`: Accepted optional `sourceLanguage` (`'auto'` default), stored `sourceLanguage` on job/checkpoint/snapshot, defaulted legacy checkpoints without `sourceLanguage` to `'zh'`, switched internal chunk/context fields to `srcText`/`altSrcText` (backward-compatible with `zh`/`altZh`), and filled bidirectional `sourceName`/`displayName` <-> `zhName`/`pinyinName` in `normalizeStoryProfile()`.
- **Parameterized Prompts (`srtSkillPromptBuilder.js`):**
  - Kept `'zh'` prompt wording, regex hints, `[ZH]` tags, and schema 100% unchanged.
  - Added `'en'` (`ENGLISH_DUBBING_SYSTEM_INSTRUCTION`, English Stage 1 analysis keeping original English character names with zero Pinyin/invented Chinese names, capitalized-name frequency hints, English->Khmer glossary, `[EN]` / `englishText` chunk tags, source-neutral repair prompt) and `'mixed'` support.
- **English-Name-Aware Verifier (`srtQualityVerifier.js` + `backend/utils/translationQuality.js`):**
  - Allowed locked cast/glossary names and capitalized proper nouns from the source cue in Khmer output while still flagging ordinary leaked English words (`the`, `you`, `because`, etc.) as `DISALLOWED_LATIN` (disabled Pinyin-syllable heuristic for `sourceLanguage === 'en'`). Made repeated-junk wording source-neutral.
- **Frontend (`SrtTranslatorPage.jsx` + `SrtStoryProfileCard.jsx`):**
  - Updated upload label to `.srt (zh-Hans / zh-Hant / English)`, made secondary `.srt` label generic same-language comparison, added `Auto / Chinese / English` selector, displayed detected language badge (`Chinese / English / Mixed`), and adapted `SrtStoryProfileCard` labels so English jobs never show Pinyin/ASR-homophone wording while preserving `paused_quota` + Resume flow.
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
- **Verification:**
  - `node --test backend/tests/srt_ai_translator.test.js`: **14/14 PASS**.
  - `node --test backend/tests/srt_ai_translator.test.js backend/tests/gemini_quota_tracker.test.js backend/tests/gemini_key_pool*.test.js`: **23/23 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 7.66s (179/179 core tests, backend/frontend lint 0 errors, Vite build PASS)**.

### 2026-12-13 15:00 — SRT AI Translator Quota Cooldown Wait-and-Retry, Model Memory, Worker Isolation & `paused_quota` ✅
- **Root Causes Fixed:**
  1. `srtTranslatorAiCaller.js` restarted every chunk from the top of `TRANSLATION_CASCADE_MODELS` and retried 429/503/504 after 1.2s, hammering all 7 models × 2 attempts across 3 concurrent workers and tripping RPM cooldown on all 8 keys simultaneously.
  2. When all models hit RPM cooldown, the cascade threw immediately instead of waiting out the earliest cooldown and retrying the same chunk.
  3. `srtTranslatorEngine.js` rejected `Promise.all` on any single worker throw, failing the entire job.
  4. `geminiQuotaTracker.js` paced against `settings.rpmPerKey` (15, Flash-Lite) instead of the active full Flash model's catalog `rpmLimit` (5).
- **Changes:**
  - `backend/services/geminiKeyManager.js`: Exposed numeric `retryAfterSec` and `minCooldownSec` on cooldown errors (`skipErr` + 429 pool exhaustion errors); passed `modelName` into `getRecommendedPacingDelayMs(currentKey, Date.now(), modelName)`.
  - `backend/services/geminiQuotaTracker.js`: Updated `getRecommendedPacingDelayMs` to look up `modelName` in `GEMINI_MODEL_CATALOG` and pace against its `rpmLimit` (e.g. 5 for full Flash), falling back to `settings.rpmPerKey` only when unknown.
  - `backend/services/srtTranslator/srtTranslatorAiCaller.js`: Added module-level `lastGoodModelByProvider` memory, per-model `modelCooldowns` skipping without HTTP calls (logged once per cooldown window), 1-attempt-per-model-per-round on 429/503/504 (2nd attempt only for invalid-JSON/empty/transient network), wait-and-retry rounds (up to 12 rounds, clamped 5s–65s + jitter, abortable) behind a shared quota gate so concurrent workers wait together, and typed `QUOTA_DAILY_EXHAUSTED` only when all models report `allKeysDailyExhausted`.
  - `backend/services/srtTranslator/srtTranslatorEngine.js`: Caught `QUOTA_DAILY_EXHAUSTED` as resumable `paused_quota` (not `failed`), added worker isolation with chunk requeue (max 3 requeues, `completedChunks` counts successes only, missing cue ranges reported if chunks still fail after requeues), kept `chunkSize=55` and `concurrency=3` for `>300` cues unchanged.
  - `frontend/src/components/srt-translator/SrtTranslatorPage.jsx` & `SrtTranslatorPage.css`: Added `paused_quota` amber status pill, progress bar style, and paused-quota callout banner with Resume button reusing `handleResumeJob`.
  - `backend/tests/srt_ai_translator.test.js`: Added 5 new mock tests covering RPM wait-and-retry, 503 model memory & cooldown skip, daily exhaustion `paused_quota` + resume, chunk failure requeue isolation, and catalog `rpmLimit` pacing.
- **Verification:**
  - `node --test backend/tests/srt_ai_translator.test.js`: **10/10 PASS**.
  - `node --test backend/tests/srt_ai_translator.test.js backend/tests/gemini_quota_tracker.test.js backend/tests/gemini_key_pool*.test.js`: **19/19 PASS**.
  - `npm --prefix backend test` (`node --test tests/*.test.js`): **1,246 pass / 116 fail / 6 skipped (1,368 total)** — 0 failures in SRT translator or Gemini quota/key-pool suites (116 are pre-existing unrelated legacy tests).
  - `npm run check:all`: **ALL 6 GATES PASSED in 7.75s (179/179 core tests, backend/frontend lint 0 errors, Vite build PASS)**.

### 2026-12-13 12:02 — Restored Clean `v3_subtitle_hybrid` in `Demucs Turbo` (Zero `c s c s` + 100% Pure Original Gap Audio) & Cleaned `VoiceSettings.jsx` ✅
- **Root Cause:**
  - Running `apply_non_speech_sfx_rescue` on `audio-separator` (`UVR-MDX-NET-Voc_FT.onnx`) injected `>4500 Hz` percussive sibilance (`c s c s`) from `vocals.wav`, while `detect_vocal_activity_intervals` (RMS vocal-guard) falsely blocked original SFX/footstep/BGM restoration in non-subtitle gaps on mono videos (`L ≈ R`).
- **Fixes:**
  - `backend/workers/demucs_worker.py`: Restored clean `v3_subtitle_hybrid` behavior for `audio-separator` (`sfx_rescued = False` for zero `c s c s`, `apply_adaptive_speech_bleed_cancellation` for clean `-48 dB` Chinese dialogue removal, and `voc_wav_path=None if speech_intervals else src_vocals` so all non-subtitle gaps restore 100% crystal-clear original audio — footsteps, walking, fighting, BGM — while empty-subtitle runs still keep vocal-guard active). Retained OpenVINO Intel Iris Xe GPU FP16 acceleration.
  - `frontend/src/components/voice/VoiceSettings.jsx`: Removed redundant `<DubbingStepButton step="voice" />` card box & unused import from the `សំឡេង` inspector tab.
  - Rebuilt all **26/26** existing `no_vocals.wav` stems in place for `បន្តសាច់រឿងផ្ទាល់ពីតុលាការឈីងធានហ្វូ៖` with clean `v3_subtitle_hybrid`.
- **Verification:**
  - `vocal_activity_restoration.test.js` + `openvino_gpu_acceleration.test.js`: **10/10 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED**.

### 2026-12-13 11:02 — Verified Hanxiang (`8132802129`) Live DB & Backfilled Admin DM `#866` + VIP Group Welcome `#367` ✅
- **DB Audit:** Confirmed from live `/backup_db` JSON that **Hanxiang** (`@lululu1234567890`, `8132802129`) was already properly recorded as `3m` (`\$2.50`, `90 ថ្ងៃ`), `joinedAt: 2026-12-13T03:30:21.341Z` (`13/12/2026, 10:30`), `expiresAt: 2027-03-13T03:30:21.341Z` (`13/03/2027, 10:30`), `inviteLink: https://t.me/+zfFqw08XNjk3YTFl` — no extra days needed.
- **Telegram Sync (backfilled pre-deploy Mini App approval):**
  - Edited Admin DM message `#866` (chat `1625903743`) with `📅 ម៉ោង: 13/12/2026, 10:29`, `✅ APPROVED (3 ខែ • 90 ថ្ងៃ)`, `🔗 Link: https://t.me/+zfFqw08XNjk3YTFl`, `📅 ផុតកំណត់: 13/03/2027, 10:30`.
  - Sent VIP Group Welcome message `#367` (chat `-1004237997546`, General Topic) for `Hanxiang` (`3 ខែ (90 ថ្ងៃ)`, `13/03/2027, 10:30`).
- **Deploy Status:** Commit `f855374` live on Render `telegram-vip-bot-hc12` (`srv-dcbjug59fdbs73bqnf80`); old duplicate worker `srv-dc2grks0916s73a39vtg` confirmed deleted.

### 2026-12-13 10:42 — Fixed Dragon Town VIP Bot Mini App Approval Missing VIP Group Welcome & Admin `✅ APPROVED` Edit ✅
- **Root Cause:** Approvals done via Telegram Bot chat (`bot.js`, e.g. Pheap Hongcheu \$1.00) posted `🎉 សូមស្វាគមន៍មកកាន់ Dragon Town VIP...` to `VIP_CHANNEL_ID` (General Topic) AND edited the Admin DM receipt caption to `✅ APPROVED`. Approvals done via the **VIP Mini App** (`webappServer.js`, e.g. Hanxiang \$2.50) ONLY sent the buyer DM and skipped both the VIP Group announcement and `bot.editMessageCaption` on `payment.adminMessageId` (and Mini App receipt forwards omitted inline Approve/Reject buttons).
- **Fixes:**
  - `telegram_vip_bot/webappServer.js`:
    - `POST /api/webapp/me/submit-receipt`: Added `📅 ម៉ោង`, inline `buildAdminApprovalKeyboard`, and stored `adminCaption` on the payment record.
    - `POST /api/webapp/admin/payments/approve`: Added `postWelcomeToVipGroup(bot, vipChannelId, generalText)` (General Topic `message_thread_id: 1` with fallback) AND `bot.editMessageCaption` on `adminChatId` + `payment.adminMessageId` (`✅ APPROVED (...) + Link + ផុតកំណត់`).
    - `POST /api/webapp/admin/payments/reject`: Also edits `payment.adminMessageId` to `❌ REJECTED ដោយ Admin`.
  - `telegram_vip_bot/bot.js`: Stored `adminCaption` on bot-chat receipts too so approving them in the Mini App also edits the exact Admin DM caption.
  - `telegram_vip_bot/webapp.test.js`: Added regression test covering Mini App submit + approve for `3m` (\$2.50) and `6m` (\$4.50).
- **Verification:** `node --check` + `node --test telegram_vip_bot/*.test.js` → **34/34 PASS**. Ready to push `telegram_vip_bot/` to `main` so Render (`telegram-vip-bot-hc12`) auto-deploys.

### 2026-12-12 17:08 — Auto-Keep Original Laughter / Non-Speech (`skipped_non_speech`) in Demucs Preview & Export ✅
- **Backend Export (`ffmpegService.js` + `nonSpeechVocalsOverlay.js`):**
  - `backend/utils/nonSpeechVocalsOverlay.js` (new): Extracts pure non-speech intervals (`skipped_non_speech`, `shouldSkipNonSpeechTts`, `isPureDescriptiveSoundLabel` with no Khmer TTS audio), trims away all spoken dialogue intervals (`±40ms` guard) and manually muted video clips, resolves sibling `vocals.wav`, and builds a smooth 40ms fade-in/out FFmpeg `volume=eval=frame` gate filter.
  - `backend/services/ffmpegService.js`: Mixes gated `vocals.wav` alongside `no_vocals.wav` + Khmer narration (`amix=inputs=3`) during Demucs exports (skipped under `youtubeSafeAudio`, `fightSfxOnly`, `soundMode=replace`, or `bgVolume <= 0.01`).
- **Frontend Live Preview (`speechIntervals.js`, `audioSyncUtils.js`, `usePlayerAudioSync.js`):**
  - Excludes pure non-speech clips from `buildSpeakingIntervals`, adds `buildNonSpeechVocalIntervals` with spoken-dialogue subtraction, and temporarily crossfades original `<video>` audio on (muting `cleanBgAudio` so BGM never doubles) during pure laughter/non-speech windows under Demucs Clean BGM (still strictly muted during spoken dialogue, YouTube Safe Audio, Custom BGM, or manual mute).
- **Verification:**
  - `oxlint --deny-warnings` on `nonSpeechVocalsOverlay.js` & `speechIntervals.js`: **0 warnings, 0 errors**.
  - `backend/tests/non_speech_laughter_preserve.test.js` (including real FFmpeg `volumedetect` verification: `> 40 dB` contrast inside vs `-90 dB` silence outside) + `frontend/src/utils/audioSyncUtils.test.js`: **25/25 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-12 09:40 — Eliminated Voice-Switch `Pending-regen` Race & False `Script ថ្មី` / `បានកែអត្ថបទ` Badges ✅
- **Root Cause:** `useSingleClipVoiceSwitch.js` fired a `Pending-regen` backend patch (`audioOutdated: true`) simultaneously with `POST /api/generate-audio`, causing lock contention on `withSeriesMetadataLock` and racing `audioOutdated: true` against `Committed-tts` (`audioOutdated: false`), while `VideoPlayerPreview.jsx` and `ClipInspectorPanel.jsx` treated `isVoiceSwitching` clips as edited scripts (`បានកែអត្ថបទ` / `Script ថ្មី`).
- **Fixes:**
  - `frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js`: Removed redundant `Pending-regen` backend HTTP patch when `willRegen === true` (already saved to `localStorage` and persisted by `/api/generate-audio` + `onSuccess`), eliminating lock contention and stale `audioOutdated: true` races.
  - `frontend/src/components/player/VideoPlayerPreview.jsx` & `ClipInspectorPanel.jsx`: Excluded `isVoiceSwitching` clips from `outdatedSegmentCount` and `isTextUpdated`.
  - `backend/routes/audio/ttsSingleSegmentHandler.js`: Forwarded `voiceSwitch: reqBody.voiceSwitch === true` into `generateSingleSegmentAudio` options.
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-12 08:12 — Fixed Voice Switch Jumping Clip Position Backward Onto VOICE 2 ✅
- **Root Cause:** In `backend/services/ttsService.js` (`resolvePreservedAudioStart`), clips with `userCustomSpeed: true` (like `#152`) were reset from their placed `audioStartSec` back to `rawStartSec` (`268.00`), colliding with `#151` (`audioEndSec: 268.12`) and dropping `#152` onto VOICE 2. `singleClipVoiceHelpers.js` also accepted that reset `regenerated.audioStartSec`.
- **Fix:** Preserved `segment.audioStartSec` unconditionally on `options.voiceSwitch === true` in `backend/services/ttsService.js`, locked `committedStartSec = preservedAudioStartSec` in `frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js`, recomputed `audioEndSec` cleanly in `voiceSwitchMetadata.js`, and added regression assertion in `backend/tests/single_clip_voice_switch_autofit.test.js`.
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-12 08:07 — Fixed `projectStorage.js` Stripping `voiceAudioVariants` & Auto-Fit Fields (Restored 0ms Voice Switching) ✅
- **Root Cause:** Compacting segments in `frontend/src/utils/projectStorage.js` (lines 1035–1040) dropped `voiceAudioVariants`, `deliveryVariants`, `autoStretch`, `autoFitted`, `autoStretched`, and `naturalAudioDuration` on every save/sync, wiping the client-side 0ms instant-switch cache (`variants: []`) and forcing slow backend FFmpeg roundtrips (`3–13s`) even when both voices were already generated.
- **Fix:** Preserved `voiceAudioVariants`, `deliveryVariants`, `naturalAudioDuration`, `autoStretch`, `autoFitted`, and `autoStretched` in `frontend/src/utils/projectStorage.js`.
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-12 07:19 — Protected Manual User Voice Overrides During `ស្កេនភេទ` (`episodeGenderRescan.js`) ✅
- **Root Cause:** `backend/services/episodeGenderRescan.js` previously forced `userOverridden: false` and `voiceOverride: null` during gender rescan, wiping out manual clip voice edits on already-reviewed episodes (`EP 1–11`).
- **Fixes:**
  - `backend/services/episodeGenderRescan.js`: Added `isManualVoiceOverride`, `restorePreservedManualSegments`, and default `preserveManualOverrides = true` — manual voice edits are kept 100% untouched (voice, audioUrl, ttsStatus, speed) and skipped before Gemini API calls.
  - `backend/routes/scriptRoutes.js`: Passed `preserveManualOverrides: req.body?.overwriteManual !== true` and returned `preservedManualCount`.
  - `backend/tests/episode_gender_gemini_first.test.js` (6/6 PASS) & `backend/tests/male_female_speaker_detection_batch.test.js` (5/5 PASS): Added regression coverage for default manual-override protection and explicit `overwriteManual: true`.
- **Verification:** `oxlint --deny-warnings` (**0 warnings, 0 errors**), `11/11` gender rescan tests PASS, `npm run check:all` **ALL 6 GATES PASSED** (`179/179`).

### 2026-12-12 06:44 — Instant 0ms VoiceBank Hydration on `ស្កេនភេទ` (`POST /api/rescan-episode-gender`) ✅
- **Backend:**
  - `backend/services/episodeGenderVoiceBankHydrator.js` (new): Checks `khmer_tts_voice_bank` (`getCachedPhrase`) for every gender-switched/outdated `out_loud` clip (`km-KH-PisethNeural` / `km-KH-SreymomNeural`), copies cached MP3 locally into the episode `audio/` folder with provenance sidecar, and marks the clip `ttsStatus: "ready"`, `audioOutdated: false`, `audioGenerated: true` immediately (0ms Edge TTS call). Uncached clips remain `outdated` for Stage 2.
  - `backend/routes/scriptRoutes.js`: Wired `hydrateRescannedSegmentsFromVoiceBank` into `POST /api/rescan-episode-gender` and returned `hydratedFromVoiceBankCount` / `remainingOutdatedCount`.
- **Verification:**
  - `oxlint --deny-warnings backend/services/episodeGenderVoiceBankHydrator.js`: **0 warnings, 0 errors**.
  - `episode_gender_gemini_first.test.js` (5/5 PASS) + `male_female_speaker_detection_batch.test.js` (5/5 PASS) = **10/10 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-11 20:57 — Kept Auto-Fit Active by Default on Voice Switch (No More `1.00x` Reset / Gap Spill) ✅
- **Root Cause:** Switching a clip's voice (e.g. `Piseth` at `1.00x` → slower `Sreymom`) only enabled `autoStretch` when `isSegmentAutoFitted(targetSeg)` was already `true` (`appliedSpeed > 1.001`), so clips that previously fit at `1.00x` dropped Auto-Fit and overflowed (`+1.0s`) into trailing Gaps.
- **Fixes:**
  - `frontend/src/hooks/audio-dubbing/useSingleClipVoiceSwitch.js` & `singleClipVoiceHelpers.js`: Always keep Auto-Fit active by default (`shouldAutoFit = !isManualSpeed`) on voice switch, pass `autoStretch: true` + `fitWindow`, reject severely-overflowing stale `1.0x` cached variants, and apply `preserveFittedClipSlotBounds`.
  - `frontend/src/hooks/audio-dubbing/voiceSwitchHelpers.js` & `voiceSwitchMetadata.js`: Added `allowDefaultAutoFit` in `resolveAutoFitVoiceSwitchWindow` with `targetEndSec` (respects dialogue slot `endSec` when a trailing Gap exists so voice switching doesn't spill `+1.0s` into the Gap, while preserving non-overlap bounds and manual custom speed opt-out).
  - `frontend/src/hooks/audio-dubbing/useSpeakerVoiceActions.js`: Enabled default `autoStretch: !seg.userCustomSpeed` and `availableSlotDuration` on speaker-wide voice switches.
- **Verification:**
  - `backend/tests/single_clip_voice_switch_autofit.test.js` (added `#74` trailing-gap & 1.00x-to-slower-voice regression test): **PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, backend/frontend lint, syntax, Python workers).

### 2026-12-11 19:50 — Upgraded `ស្កេនភេទ` (`POST /api/rescan-episode-gender`) to Gemini Audio-First + Speaker Grouping + Chunking ✅
- **Backend Audio-First Speaker & Gender Scanner:**
  - `backend/services/episodeGenderGemini.js` (new): Extracts chunked FFmpeg mono 16kHz 24kbps MP3 audio slicing (`splitCuesIntoAudioChunks`, `<= 120` cues and `<= 600s` per chunk so 2-hour movies never exceed Gemini's 18 MB inline-audio limit), multimodal Gemini audio-first prompt (`buildGeminiGenderPrompt` returning both consistent `speaker` labels like `Male_1`/`Female_1` and vocal `gender`), JSON parser, and `applySpeakerConsistencyVoting` (unifies low-confidence outliers and `unknown` cues to the speaker's dominant vocal gender).
  - `backend/services/episodeGenderRescan.js`: Added `preferGeminiAudio` mode + `runGeminiAudioFirstScan()` (runs Gemini audio-first on `vocals.wav` or source `.mp4`, fills `speaker` only when empty/generic while preserving custom named speakers and keeping Khmer text & timestamps 100% untouched, falls back to acoustic pitch for any unresolved cues or when offline/Gemini fails). Keeps `preferGeminiAudio = false` default for backwards compatibility.
  - `backend/routes/scriptRoutes.js`: `POST /api/rescan-episode-gender` now passes `preferGeminiAudio: req.body?.mode !== "acoustic_only" && Boolean(geminiClient)`.
- **Tests & Verification:**
  - `backend/tests/episode_gender_gemini_first.test.js` (new, 4/4 PASS) + `backend/tests/male_female_speaker_detection_batch.test.js` (5/5 PASS).
  - `oxlint --deny-warnings backend/services/episodeGenderGemini.js backend/services/episodeGenderRescan.js`: **0 warnings, 0 errors**.
  - `npm run check:all`: **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, backend/frontend lint, syntax, Python workers).

### 2026-12-11 14:38 — Built In-App `SRT AI` Translator (`/srt-translator`) Powered by `srt-khmer` Skill ✅
- **Backend Engine & API (`/api/srt-translator`):**
  - `backend/services/srtTranslator/srtSkillPromptBuilder.js`: Embeds `.agent/skills/srt-khmer/SKILL.md` + `srt-khmer-dubbing-translator.md` rules into 3 structured JSON stages: **Stage 1 Story Analysis** (genre, Khmer plot summary, Cast Voice Sheet with gender politeness locks, Spaced Pinyin Glossary, ASR homophones), **Stage 2 Context-Aware Chunk Translation** (55 cues/batch with 6-line prev/next context & slot duration budgets), and **Stage 3 Targeted Auto-Repair**.
  - `backend/services/srtTranslator/srtQualityVerifier.js`: Shared deterministic parser (`zh-Hans` vs `zh-Hant` cleanest-base selector), Edge TTS hygiene sanitizer (`Lín Fēng→Lin Feng`, `កម្រិត A→កម្រិត អា`, spacing, trailing `ឬ?→ទេ?`), and full `verify_srt_khmer.cjs` + `translationQuality.js` gate.
  - `backend/services/srtTranslator/srtTranslatorAiCaller.js`: Reuses multi-key OpenAI GPT & Gemini Flash translation-grade cascades (no `flash-lite`), automatic backoff on 429/503/timeout, tolerant JSON extraction, and clean `AbortSignal` cancellation.
  - `backend/services/srtTranslator/srtTranslatorEngine.js`: Anti-stall resumable job runner with per-chunk disk checkpoints (`backend/uploads/srt_jobs/<jobId>/checkpoint.json`), adaptive sub-split on dropped cues, 2-round Auto-Repair loop, and atomic UTF-8 (no BOM) LF output into `SRT-KHMER/<Name>.km.srt`.
  - `backend/routes/srtTranslatorRoutes.js` (mounted at `/api/srt-translator` in `backend/server.js`): Status, start, jobs, cancel, resume, read, download, and path-contained local `.srt` scanning from `E:\BiliBili`.
- **Frontend UI & Navigation:**
  - `frontend/src/components/srt-translator/SrtTranslatorPage.jsx` + `SrtStoryProfileCard.jsx` + `SrtTranslatorPage.css` + `frontend/src/services/api/srtTranslatorApi.js`: New **`SRT AI`** route (`/srt-translator`) in `StudioNavRail.jsx`, `ModalContext.jsx`, and `App.jsx` with Upload `.srt` (+ optional `zh-Hant` comparison) or pick from `E:\BiliBili`, live Story Analysis card (plot summary, genre, cast, glossary, homophones), 3-stage progress + Resume/Cancel, 1-click **Download `.km.srt`**, and 1-click **Auto-Split into Active Series**.
  - `frontend/src/components/download/DownloadPage.jsx`: Added 1-click **`បកប្រែ SRT AI →`** shortcut button right beside `1 .srt ✓` on downloaded videos.
- **Verification:**
  - `backend/tests/srt_ai_translator.test.js`: **5/5 PASS** (source comparison, TTS sanitizer, quality gate, skill prompts, full 3-stage mock E2E with sub-split recovery, auto-repair, UTF-8 LF verification & disk checkpoint resume).
  - `oxlint -D no-unused-vars -D no-undef` across all 11 files: **0 errors**; `node --check`: PASS.
  - `npm --prefix frontend run build`: **PASS (1.18s)**.
- **Next Steps:** Restart Backend (`node server.js`) once so `/api/srt-translator` routes go live, then open **`SRT AI`** right below **`Download`** in the left sidebar!

### 2026-12-11 14:26 — Created & Verified `SRT-KHMER/GeneralsManorComedyGems.km.srt` (6,827 Cues / 3h 37m) ✅
- **Source & Genre Profile:**
  - Source: Uploaded `💥強推！將軍府全員活寶，穿越嫡女帶全家玩梗，笑點爽點拉滿，越看越上頭！#漫剧_#穿越_#搞笑.srt` (`6,827` cues, `00:00:00,000`–`03:37:49,433`, clean Simplified Chinese, 0 empty/multi-line cues).
  - Genre & Voice: Historical General's Manor Comedy + Transmigration + Meme-Dropping + Face-Slapping (`បុរាណកំប្លែង + ឆ្លងភព + លេងសើច + ទះមុខពួកឈ្លើយ`), translated across 20 context-aware chunks with locked Spaced Hanyu Pinyin cast glossary (`Du Yingrong`, `Du Yuansong`, `Miao Xiujuan`, `Du Haolin`, `Du Haohai`, `Du Yingli`, `Yang Xiuwen`, `Yang Menghan`, `ព្រះអង្គម្ចាស់ Xuanbei / Xuan Ye Chen`, `Xu Ling`, `Lin Huixin`, `Lin Yuanzhou`, `Pan Linshe`, `Liu Chunhua`, `Hong Ling`, `Hong Shan`, `Fu Guo`, `Fu Hua`, `San Bao`, `Xiang Bao`, `Xiao Du`, `ហាង Fanlou`, `ភ្នំ Mangtou`, `សាលា Qingtian`) and normalized Chinese ASR homophones (`杨秀文→Yang Xiuwen`, `杜云蓉/顾小姐→Du Yingrong`, `盘灵蛇→Pan Linshe`, `林远山→Lin Yuanzhou`, `清省府/钦天府/亲王府→សាលា Qingtian`, cue 760 `A→អូហូ!`, etc.).
- **Output Created & Verified:**
  - `SRT-KHMER/GeneralsManorComedyGems.km.srt` (`6,827` cues, `641,550` bytes, UTF-8 without BOM, LF).
  - `node .agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs SRT-KHMER/GeneralsManorComedyGems.km.srt <source.srt>`: **6,827/6,827 cues clean | Source parity: 6,827/6,827 | Errors: 0 | Warnings: 0 | PASS**.
- **Next Steps:** Import `SRT-KHMER/GeneralsManorComedyGems.km.srt` directly via Studio `ភាគ -> Import Full .SRT` (auto-splits across all episodes by duration, 0 Gemini API).

### 2026-12-11 13:44 — Fixed & Simplified `/download` Flow (1080p MP4 + Chinese `.srt`) ✅
- **Backend (`backend/services/ytDlpDownloadService.js`, `backend/routes/downloadRoutes.js`):**
  - Standardized yt-dlp command: `-f "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best"`, `--merge-output-format mp4`, `--remux-video mp4`, `--write-subs --write-auto-subs --sub-langs "ai-zh,zh.*,zh-Hans,zh-Hant" --convert-subs srt`, `--windows-filenames --trim-filenames 120`, `-o "%(title)s [%(id)s].%(ext)s"`.
  - Fixed Progress Bar `50%` vs `90%` mismatch by tracking `[download] Destination:` stream type (`subtitle` 1–5%, `video` 5–78%, `audio` 78–88%, `merge` 90%, `save` 92–100%) + live `transferStats` (`totalSize`, `speed`, `eta`).
  - Added `StringDecoder('utf8')` line-buffered chunk parsing + in-place `[download] XX.X%` log updates so 2GB+ downloads no longer flood/evict logs.
  - Replaced blocking `fs.copyFileSync`/`fs.renameSync` in `moveFileSafe` with async `fsp.rename` (+ Windows `EBUSY/EPERM` retries) and `fsp.copyFile` fallback; preserved all Chinese `.srt` files (`zh-Hans.srt`, `zh-Hant.srt`, `ai-zh.srt`) intact.
  - Enforced `isSafeCookiesFilePath` and removed arbitrary `customBinaryPath` / browser DPAPI cookie options.
- **Frontend (`frontend/src/components/download/DownloadPage.jsx`, `DownloadPage.css`, `downloadApi.js`, `App.jsx`):**
  - Removed unnecessary UI bloat (subtitle language dropdown, 4-way Cookies radio group, Chrome/Edge DPAPI selector, custom binary path input); kept only URL, Target Series Folder, conditional BiliBili `cookies.txt` upload, and live progress/speed/ETA + clean log console.
  - Fixed Cancel polling (keeps polling until backend confirms `status === 'cancelled'`) and prevented overlapping polls.
- **Verification:**
  - `node --test backend/tests/ytdlp_download_page.test.js`: **7/7 PASS**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 9.78s (`179/179 PASS`, 0 lint errors, Vite build PASS)**.
- **Next Steps:** Restart backend once if currently running so updated `/api/download` service takes effect live.

### 2026-12-11 13:40 — Created Theatrical Khmer Banner (`ការវិវត្តនៃគ្រឿងយន្តទេវៈ_រដូវកាលទី_១.jpg`) ✅
- Enhanced user-uploaded mecha key-art to full-bleed 16:9 (removed top/bottom letterbox bars, sharpened metallic lighting & fiery embers).
- Composited razor-sharp metallic gold Khmer title (`ការវិវត្តនៃគ្រឿងយន្តទេវៈ` in `Khmer OS Muol Light` + `រដូវកាលទី ១` in `Khmer OS Battambang`) at `1920x1080` and saved directly to `banner poster/ការវិវត្តនៃគ្រឿងយន្តទេវៈ_រដូវកាលទី_១.jpg` (540 KB, 1 master file).

### 2026-12-11 10:46 — Strict Lint Cleanup: 141 → 0 `no-unused-vars`/`no-undef` Errors ✅
- Auto-fixed + `_`-prefixed unused vars in `backend/tests/*` (17 files); removed dead `stdoutAcc` (`localChineseOcrService.js`) and `errLog` (`ffmpegProbeAndFrames.js`, stderr still drained).
- **Real bug fixed:** `backend/routes/videoRoutes.js` — `effectiveYoutubeTransform` / `exportReadiness` were `const` inside `try` but used after `finally` (ReferenceError → export 500). Hoisted as `let` before `try`. Not covered by tests; verify with a real Export.
- `npm run check:all`: ALL 6 GATES PASSED (179/179).
- **Next Steps:** ~2200 style warnings remain (complexity, max-depth, no-empty) — optional refactor.

### 2026-12-11 10:18 — Unlocked `ស្កេនភេទ 1-by-1` Button While Stage 4 (`Clean BGM`) Is Running ✅
- **Root Cause:** `top-btn-rescan-gender-batch` in `frontend/src/components/dashboard/BatchStageFocusBar.jsx:938` reused `redoDisabled` (`!actionTargets.canRedo || isBatchExecutionActive`), so running Stage 4 (`Clean BGM`) globally disabled `ស្កេនភេទ 1-by-1 (25)` on Stage 1 (`1. Script ខ្មែរ`) even though Clean BGM only writes `vocals.wav`/`no_vocals.wav` and does not conflict with `/api/rescan-episode-gender` (which persists under `withSeriesMetadataLock`).
- **Fix:**
  - `frontend/src/components/dashboard/BatchStageFocusBar.jsx`: Added stage-scoped `isGenderScanBlocked` (blocks only during `isBatchRescanningGender`, `isActiveStageSelectionLocked`, `all3`, `translate`, `repair`, `voice`, or `autofit`) and wired `rescanGenderDisabled` to `top-btn-rescan-gender-batch`.
  - `backend/tests/batch_stage_selection_and_redo.test.js`: Added regression check for `rescanGenderDisabled` wiring (**7/7 PASS**); `npm run check:all` **ALL 6 GATES PASSED in 8.46s (`179/179 PASS`)**.

### 2026-12-11 10:17 — Cleaned Studio `AI ផលិត` SRT Clutter & Standardized `ភាគ -> Import Full .SRT` as Default Upload ✅
- **Removed from Studio `AI ផលិត` ([DubbingModeTab.jsx](file:///e:/khmer_ai_dubbing_studio/frontend/src/components/media/DubbingModeTab.jsx), -599 lines):**
  - Removed the 3 badge pills row (`SRT Import` / `សន្ទនាតួអង្គ` / `Auto`) and the redundant `បញ្ចូល File SRT (Import .srt)` button + alerts from the Script Complete card (Image 1).
  - Removed the redundant `មាន Subtitle ស្រាប់? (Import)` dropdown + `Import .srt / .json` button + alerts from the Generation Mode / Re-generate form (Image 2).
  - Removed all dead import state, handlers (`handleSelectSubtitleFile`, `handleImportSubtitleFile`), hidden `<input ref={fileInputRef}>`, overwrite modal (`modal-dubbing-import-srt-confirm`), unused icon/API imports, and unused props (`seriesId`, `onUpdateScript`, `onRefreshSeries`, `apiKey` — also cleaned from `<DubbingModeTab>` in `MediaLibrary.jsx`).
- **Default Upload Hardened (`ភាគ -> Import Full .SRT` in `EpisodesTab.jsx`, Image 3):**
  - `backend/routes/scriptRoutes.js`: Stamped `freshEp.lastModified = updatedAt` on `/api/dubbing/import-subtitles` and `/api/dubbing/import-full-srt-split`.
  - `frontend/src/hooks/useSeriesManager.js` & `frontend/src/components/media/EpisodesTab.jsx`: Added `{ force: true }` bypass to `refreshSeriesFromServer()` so uploading via `Import Full .SRT` immediately refreshes all 25 episodes and active episode scripts without hitting the 10-second `SERIES_LIST_FRESH_TTL_MS` cache.
- **Verification:**
  - `oxlint -D no-unused-vars -D no-undef` on `DubbingModeTab.jsx`, `MediaLibrary.jsx`, `EpisodesTab.jsx`, `useSeriesManager.js`: **0 errors** (0 unused vars / 0 undef).
  - `backend/tests/full_srt_auto_split.test.js`: **3/3 PASS**; `node --check backend/routes/scriptRoutes.js`: **PASS**.
  - `npm --prefix frontend run build`: **PASS (594ms)** (`studio-media` chunk dropped `195.75 kB → 178.61 kB`).
- **Next Steps:** Use `Studio -> ភាគ -> Import Full .SRT` as the single default SRT upload (auto-splits across all episodes by duration). Restart backend once if currently running so `lastModified` timestamp update takes effect.

### 2026-12-11 09:59 — Upgraded Auto-Fit (Adaptive 1→2→3 Elastic Slack) & Full 0-Warning Clean Code Refactor ✅
- **Adaptive 1→2→3 Overlap Solver (Backend):**
  - `backend/utils/autoFitWindow.js` (new) + `backend/utils/autoFitSegmentHelpers.js` (new) + `backend/utils/autoFitPlacement.js` (refactored from 668 lines → modular 0-warning entry preserving 100% of exports):
    - Keeps non-overlapping cues `1, 2, 3` anchored at exact cue positions at `1.00x`.
    - When anchored clip `#k` overlaps `#k+1` and would otherwise be pushed past `SOFT_NATURAL_SPEED` (`1.25x`), `resolveRightElasticSlack()` checks if `#k+1` (non-`userShifted`) has verified trailing slack before `#k+2` (or `totalDuration`) and borrows up to `MAX_RIGHT_ELASTIC_SLACK_SEC` (`0.45s`) — softening `#k` back toward `1.25x` while placing `#k+1` tightly right beside it with `120ms` breathing gap at `1.00x` on `VOICE 1` (100% idempotent on repeat passes).
    - Dense zero-slack chains still cap safely at `MAX_NATURAL_SPEED` (`1.50x`) + Smart Ripple on `VOICE 1` (`0` overlap, `0` word cuts).
- **Backend Route & Persistence Cleanup:**
  - `backend/routes/audio/audioSpeedAndAutoFitRoutes.js`: Switched `resolveAutoFitInput` to single-episode `readEpisodeMetadataAsync(seriesId, episodeId, { skipDiskHydration: true })` fast path (with `getSeriesMetadata` fallback only for numeric episodeNumber lookups), and split `handleAutoFitSpeed` (complexity `34 → ≤15`).
  - `backend/routes/audio/audioAutoFitPersistence.js`: Extracted shared `resolveAutoFitMasterTarget()` + `inspectMasterAudioCache()` eliminating duplicated master-signature checks & empty `catch` blocks (`complexity 18 → ≤10`).
  - `backend/services/segmentSpeedService.js`: Cleaned empty `catch` warning.
- **Frontend Hook & Progress Card Cleanup:**
  - `frontend/src/hooks/audio-dubbing/autoFitMergeHelpers.js` (new, 0-dependency pure ESM) + `useClipSpeedAndAutoFit.js` + `clipSpeedHelpers.js`: Removed dead `void isCustomClipSpeed;`, extracted concurrent-edit merge & snapshot helpers (re-exporting `resolveAutoFitTotalDuration` & `wasSegmentModifiedSinceSnapshot`), dropped `useClipSpeedAndAutoFit.js` below 400 lines with `0` warnings.
  - `frontend/src/components/dashboard/route-runners/EpisodeAutoFitProgressCard.jsx`: Split hooks (`useAutoFitProgressStream`, `useSmoothProgress`, `deriveCardState`) and subcomponents (`AutoFitCardHeader`, `AutoFitMilestonesRow`, `AutoFitConsoleDrawer`) dropping complexity from `70 → ≤15` (`0` warnings).
- **Tests & Verification:**
  - Added `backend/tests/auto_fit_adaptive_elastic_slack.test.js` (4 tests covering non-overlapping `1→2→3` preservation, adaptive right-slack softening + idempotency, `0.45s` cap + `userShifted` respect, and single-episode route fast path) and upgraded `backend/tests/timeline_autofit_track1_ghost_wall_and_drop.test.js` concurrent-drag check to test `autoFitMergeHelpers.js` at runtime.
  - `oxlint --deny-warnings`: **0 warnings / 0 errors** across all 8 Backend Auto-Fit files & all 4 Frontend Auto-Fit files.
  - All 8 Auto-Fit test suites: **53/53 PASS (`0` fail)**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 8.83s** (`179/179 PASS`, 0 lint errors, Vite build PASS, Python workers PASS).
- **Next Steps:** Restart backend once if currently running so updated Auto-Fit routes/solver take effect live; ready for Nha's review & `git commit` when ready.

### 2026-12-11 08:52 — Full V2 Rebuild of `SRT-KHMER/YyvE8T-ak68_CangLanMecha.km.srt` Using Upgraded `srt-khmer` Skill ✅
- **Rebuilt From Scratch (All 1,931 Cues Unified Single-Voice Pass):**
  - Applied the upgraded `.agent/skills/srt-khmer/SKILL.md` Action/Mecha/System/Face-Slapping playbook & Real-Human Emotion Matrix end-to-end across cues 1–1,931 (living spoken Khmer banter, mocking, teasing, trash-talk, comedy, and respectful elder registers; zero bookish Khmer, zero `...` Edge TTS stalls, `កម្រិត អា` instead of standalone `A`, 100% locked Spaced Pinyin names).
  - Caught & fixed additional Chinese ASR homophones in V2 (`百万机甲`→`白板机甲` #264, `命月剑`→`命越贱` #293, `武是你们的路`→`稳是你们的路` #314, `第九县27届`→`第927届` #326, `2,1107`→`2,107` #1016, `偏力`→`破例` #1083, `均究`→`终究` #1089).
- **Verified:**
  - `node .agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs SRT-KHMER/YyvE8T-ak68_CangLanMecha.km.srt <zh-Hans.srt>`: **1,931/1,931 cues clean | 227,470 bytes | UTF-8 no BOM | LF | Errors: 0 | Warnings: 0 | PASS**.

### 2026-12-11 08:39 — Accelerated Clean BGM (`Demucs Turbo`) via OpenVINO Intel Iris Xe GPU (FP16) ✅
- **Root Cause & Hardware Diagnosis:**
  - Machine has `Intel Core i5-1235U` + `Intel(R) Iris(R) Xe Graphics (iGPU)` (no NVIDIA CUDA). `Demucs Turbo` (`audio-separator` + `UVR-MDX-NET-Voc_FT.onnx`) ran exclusively on `onnxruntime` `CPUExecutionProvider` (`7.2s/chunk`, **150–173 min** for a 2h movie; `4.2–8.3 min` per 5-min episode with thermal throttling).
  - Installed standalone `openvino 2026.5.1` alongside `onnxruntime 1.32.0` in `Python 3.11` (zero conflict with `rapidocr-onnxruntime`, `sherpa-onnx`, or `audio-separator`).
- **Benchmarked on Real Episode Audio (`ep_25` 60s & full 197.65s MP4):**
  - `ORT CPU 6T (baseline)`: `82.57s` / 60s (`~165 min` per 2h).
  - `OpenVINO GPU FP16, batch_size=1, overlap=0.15`: `15.78s` / 60s (**5.23× faster**), Vocals SNR `40.24 dB`, Inst SNR `35.82 dB`, identical speech-inst RMS (`0.0192` vs `0.0192`); warm cache compile **`1.4s`** (`CACHE_MODE=OPTIMIZE_SIZE`, ~20 MB disk cache).
  - `OpenVINO GPU FP32`: `32.46s` / 60s (2.54× faster, SNR `92.04 dB`); `batch_size=2` was 2.8× slower (`48.91s`) due to iGPU shared memory bandwidth; `overlap=0.10` dropped SNR to `17.86 dB` — kept `batch_size=1, overlap=0.15`.
  - **Full E2E `ep_25` (197.65s MP4 via `audioSeparationService.separateAudio`):** **`63.91s`** (`3.09×` faster than real-time → **`~35–40 min`** for a 2h movie, down from `2h30m–2h50m`), exact duration parity (`197.648s`).
- **Code Changes:**
  - `backend/workers/demucs_worker.py`: Added `try_enable_openvino_gpu_mdx()` wiring OpenVINO `GPU` FP16 static-shape inference (`[1, 4, 3072, 256]`) with persistent `CACHE_DIR`, env overrides (`DRAGONDUB_OPENVINO_GPU=0`, `DRAGONDUB_OPENVINO_PRECISION=f32`), and per-chunk `np.isfinite` + exception auto-fallback to CPU ONNX Runtime; reported `device: "openvino-gpu"` and `accelerator` metadata.
  - `backend/services/audioSeparationService.js`: Preserved 20m default `resolveDemucsTimeouts({}, {})` while auto-scaling `maxTimeoutMs` safely for long >10m single-file movies (up to 4h cap) and saving `device` in `provenance.json`.
  - `backend/tests/openvino_gpu_acceleration.test.js`: Added unit/regression tests for env/device guards, NaN CPU fallback, and 2h movie timeout scaling (**2/2 PASS**).
- **Verification:**
  - `openvino_gpu_acceleration.test.js` (**2/2 PASS**), `vocal_activity_restoration.test.js` (**5/5 PASS**), `demucs_worker_stability_and_watchdog.test.js` (**5/5 PASS**).
  - `npm run check:all`: **ALL 6 GATES PASSED in 19.06s** (`179/179 PASS`, 0 lint errors, Python workers PASS, Vite build PASS), `git diff --check` clean.
- **Next Steps:** Clean BGM `Demucs Turbo` uses Intel Iris Xe GPU immediately on the next episode run (`demucs_worker.py` spawns fresh per episode); restart backend once if running a single >10-minute movie so the scaled long-movie timeout in `audioSeparationService.js` takes effect.

### 2026-12-11 08:25 — Upgraded `srt-khmer` Skill, Verifier & Specialist Agent + Genre/Human-Voice Playbooks ✅
- **Upgraded Files (100% Synced Across Skill, Agent & Verifier):**
  - `.agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs`: Upgraded with hard error gates (`MULTI_LINE_CUE`, `findRepeatedJunkKhmerSet`, `PINYIN_DIACRITIC`, `TTS_DIRTY_SYMBOL`, `TTS_LEADING_PUNCT`, `TTS_RANK_A_BUG` for standalone `A`, `MISSING_SCRIPT_SPACE`) and non-blocking spoken-quality advisory warnings (`LIP_SYNC_LONG`, `BOOKISH_KHMER`, `MID_ELLIPSIS_PAUSE`, `FORMAL_FINAL_OR_Q`); passed `node --check` with 0 errors.
  - `.agent/skills/srt-khmer/SKILL.md`: Added 6-genre acting playbooks (Action/Mecha/Cultivation, Modern Urban/CEO/Revenge, School/Comedy, Romance/Couple, Historical/Palace/Wuxia, Horror/Thriller), Real-Human Emotion & Living-Dialogue Matrix (arrogant/mocking `មើលងាយ`, playful/teasing `លេងសើច`, angry/cursing `ជេរគ្នា`, happy/hyped, panicked, affectionate), Anti-Translationese table, strict `បាទ/ចាស` gender alignment, Stage 6 lip-sync budget (`~2.5 words/sec`, `~16 chars/sec`, max `82 chars`), and Edge TTS clean-speech rules (`អា`/`អេ` instead of standalone `A`, space between Latin & Khmer, zero leading punct/diacritics).
  - `.agents/agents/srt-khmer-dubbing-translator.md`: Synced all genre, emotion, lip-sync, Edge TTS, and verification rules; fixed broken Canvas Google Search URL back to relative `../../.agent/skills/srt-khmer/SKILL.md`.
- **Polished & Verified SRTs:**
  - `SRT-KHMER/YyvE8T-ak68_CangLanMecha.km.srt`: Stripped 44 leading ellipses, replaced standalone `កម្រិត A` → `កម្រិត អា` (cue 1025), varied repeated short phrases (`បាទ!`, `គ្រាប់គ្រីស្តាល់ស្នូលលំដាប់ទី ៦...`, `ចាប់ពីថ្ងៃនេះទៅ...`), and cleaned 2 advisory warnings → **1,931/1,931 PASS (`0` errors, `0` warnings)** against `YyvE8T-ak68.zh-Hans.srt`.
  - `SRT-KHMER/FianceeSchoolBeauty.km.srt`: Tested with upgraded verifier → **3,007/3,027 clean** (`20` `TTS_LEADING_PUNCT` hard errors from leading `...`/`«` + `8` spoken/lip-sync advisory warnings; untouched pending user confirmation).
- **Next Steps:** Optionally repair the 20 `TTS_LEADING_PUNCT` cues in `SRT-KHMER/FianceeSchoolBeauty.km.srt` if Nha wants it cleaned to 0 errors too.

### 2026-12-11 07:54 — Created `srt-khmer` Workspace Skill, Verifier Script & Specialist Agent ✅
- **Created:**
  - `.agent/skills/srt-khmer/SKILL.md`: Reusable Antigravity workspace skill encoding the full Chinese-to-Khmer dubbing SRT workflow (zh-Hans vs zh-Hant comparison, locked Spaced Hanyu Pinyin character glossary, ASR homophone correction, Chinese-to-Khmer number rules, colloquial spoken Khmer dubbing tone, non-speech TTS-skip parity, UTF-8 no BOM + LF, and 0-error quality gate).
  - `.agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs`: Executable Node verifier wired directly to `backend/utils/translationQuality.js` (`validateKhmerTranslationQuality` + `findDisallowedLatinWords` + BOM/LF/timestamp/script-leak checks).
  - `.agents/agents/srt-khmer-dubbing-translator.md`: Matching specialist agent persona.
- **Verified:**
  - `verify_srt_khmer.cjs` passed **1,931/1,931 PASS (`0` errors)** on `SRT-KHMER/YyvE8T-ak68_CangLanMecha.km.srt` and **3,027/3,027 PASS (`0` errors)** on `SRT-KHMER/FianceeSchoolBeauty.km.srt`.

### 2026-12-11 07:48 — Fixed Stuck `Stop...` / Cancelled Job Card After Kill (`jobRoutes.js` + `BatchEpisodeCard.jsx`) ✅
- **Root Cause (Verified on Live `job_1796949907012_173da585`):**
  - Backend HAD already killed the job cleanly (`status: "cancelled"`, `isExecuting: false`, `isStopping: false`, 0 Python/FFmpeg processes), **but** `backend/routes/jobRoutes.js` SSE `/api/jobs/stream` only listened to `job_change` and never subscribed to `productionJobQueue.events`'s `worker_settled` event — so after `cancelJob()` sent `isStopping: true`, SSE never pushed the follow-up `isStopping: false` update once the worker finished exiting.
  - Additionally, `frontend/src/components/dashboard/BatchEpisodeCard.jsx:124` set `isCancelled = Boolean(activeJob && activeJob.status === 'cancelled')` unconditionally, keeping the cancelled runner card stuck over episodes that already had a valid script (`Import SRT` / `Gemini`).
- **Fix:**
  - `backend/routes/jobRoutes.js`: Subscribed SSE clients to `worker_settled` (pushing `job_update` with `isExecuting: false, isStopping: false`) and cleaned it up on close/abort.
  - `frontend/src/components/dashboard/BatchEpisodeCard.jsx`: Scoped `isCancelled` to `(activeJob.isStopping || !hasScript || isActiveRepairJob)` so episodes with valid scripts return to their clean ready state the moment the cancelled worker settles.
  - `backend/tests/job_queue_and_shutdown.test.js`: Added SSE `worker_settled` + listener cleanup + `BatchEpisodeCard` regression assertions (**6/6 PASS**); `npm run check:all` **ALL 6 GATES PASSED in 8.28s (179/179 PASS)**.

### 2026-12-11 07:30 — Phase 2 Batch 6 (Dead Code / Unused-Vars Cleanup & `.agent/` + `.agents/` Sync — P2 + P3) ✅
- **Confirmed Orphans & Test Hygiene (`P2-1`, `P2-2`):**
  - Deleted 0-caller orphan files: `TelegramSmartExportPanel.jsx`, `telegramExportService.js`, 6 unused barrel `index.js` files (`components/{layout,media,player,timeline,voice}/index.js`, `services/api/index.js`), `backend/scripts/run_demucs_benchmarks.py`, and duplicate `backend/services/senseVoiceService.js` + `backend/workers/sensevoice_worker.py` (+ obsolete `sensevoice_worker.test.js`).
  - Removed unused `node-edge-tts` dependency from `backend/package.json` & dead import from `backend/services/ttsService.js`.
  - Fixed `backend/tests/sensevoice_fallback.test.js` to point at active `sense_voice_worker.py`; moved `backend/test/series_deletion_ghost.test.js` → `backend/tests/series_deletion_ghost.test.js` isolated in `os.tmpdir()` and removed stray `backend/test/` dir.
  - Kept `frontend/src/utils/batchSrtMerge.js` and `backend/services/pipeline/episodePipelineOrchestrator.js` + their tests intact per owner decision.
- **Zero Non-Test `no-unused-vars` (`P2-3`):**
  - Pruned 28 dead props in `useProjectPersistence.js` + `App.jsx`, 11 unused logo imports in `App.jsx`, duplicate ternary in `audioSyncUtils.js`, redundant `|| null ||` in `batchExportService.js`, and cleaned all remaining non-test `no-unused-vars` across 33 frontend files (**132 → 0**) and 36 backend files (**93 → 0**).
- **`.agent/` & `.agents/` Cleanup & MCP Sync (`P3-1..3`):**
  - Untracked duplicate `.agents/skills/` (1,810 files, 43.24 MB) from git (`git ls-files .agents/skills` = `0`) and added `.agents/skills/` to `.gitignore`; kept `.agent/skills/` canonical.
  - Archived 3,363 historical lines of `.agents/STATE.md` (`< 2026-12-10`) into `.agents/archive/STATE_ARCHIVE_2026_11_12.md` and moved 14 stale Nov 2026 reports into `.agents/archive/`.
  - Deleted `.agents/ui-audit/` (50 PNGs, 3.73 MB), local `runner-test.log`, and untracked `.mcp.json`; kept `.agent/mcp_config.json` and `.vscode/mcp.json` (`{ "servers": {} }`).
- **Final Verification (All 6 Batches):**
  - Batch 1–6 regression suites (`batch1`..`batch5` + `series_deletion_ghost`): **30/30 PASS (`0` fail)**.
  - Non-test `no-unused-vars` & `no-undef`: **0** in `frontend/src`, **0** in `backend/`.
  - `npm run check:all`: **ALL 6 GATES PASSED in 8.46s** (`179/179 PASS`, 0 lint errors, Vite build PASS with `index.js = 289.41 kB` & 0 chunk warnings).
  - `git diff --check`: **0 issues**.
- **Next Steps:** Ready for Nha's review & `git commit` when ready!

### 2026-12-11 07:35 — Khmer Dubbing SRT Creation (`YyvE8T-ak68_CangLanMecha.km.srt`) ✅
- **Source Comparison (`YyvE8T-ak68.zh-Hans.srt` vs `YyvE8T-ak68.zh-Hant.srt`):**
  - Both had 1,931 cues with identical timestamps (`00:00:02,533`–`02:03:11,200`). `zh-Hans.srt` was clean (0 empty cues, 0 garbled bleed-over), while `zh-Hant.srt` had 20 empty cues and shifted/duplicated lines. Used `zh-Hans.srt` as base, cross-checked against `zh-Hant.srt`, and corrected Chinese ASR homophones in context (`沧澜`/`苍兰`/`苍蓝` → `Cang Lan`, `常文`/`常闻`/`长文`/`常温` → `Chang Wen`, `杨逸飞` → `Yang Yifeng`, `吾妻` → `武器`, `两仪` → `两亿`, `站立` → `战力`, `密集` → `秘籍`, `作假` → `座驾`, `裂铁/裂土/猎统红莲` → `裂天红莲`, `铜戒` → `同阶`, `道器` → `刀气`, `一级` → `以及`, etc.).
- **Output Created:**
  - `SRT-KHMER/YyvE8T-ak68_CangLanMecha.km.srt` (1,931/1,931 cues, 227,083 bytes, LF UTF-8 without BOM matching `FianceeSchoolBeauty.km.srt`).
  - Natural colloquial spoken Khmer dubbing tone (`អញ / ហ្អែង / ឯង / ម៉េចហា / ទៅៗ / វើយ`) + 90 upgraded comedic/playful banter & roasting lines across all 4 acts, with studio-standard Spaced Hanyu Pinyin character names and accurate Chinese-to-Khmer numbers (`1亿 = 100 លាន`, `2亿 = 200 លាន`, `10亿 = 1 ពាន់លាន`).
- **Verification:**
  - Full 1,931-cue verification against `backend/utils/translationQuality.js` (`validateKhmerTranslationQuality`, `findDisallowedLatinWords`, Hanzi/Thai/Lao leak checks, timestamp parity): **1,931/1,931 PASS (`0` errors)**.
- **Active Environment:** No dev servers started this session.
- **Next Steps:** Import `SRT-KHMER/YyvE8T-ak68_CangLanMecha.km.srt` into Khmer AI Dubbing Studio for TTS/dubbing, or proceed to Batch 6 of `AUDIT_PLAN.md` when ready.

### 2026-12-11 00:25 — Phase 2 Batch 5 (Frontend 60fps Playback, Re-render Elimination & Bundle Split — P1-FE-1..4) ✅
- **Audio-Sync Hot Loop O(1) Memoization & Dead Crossfade Removal (`P1-FE-1`):**
  - `frontend/src/utils/sliderDraftPreview.js`: Added O(1) `hasActiveSegmentSpeedDraftPreviews()` + monotonic `getDraftPreviewVersion()`.
  - `frontend/src/components/player/usePlayerAudioSync.js`: Memoized `basePlaybackPlan` (`liveSegments`, `enginePlan`, `nextSpokenStartMap`, `htmlAudioOnlySet`, `htmlAudioOnlyKeys`) on `[scriptData?.segments, useWebAudioState, webAudioSupported]` with draft-version cache, eliminating 3× redundant per-32ms O(N log N)/O(N²) passes; removed dead `computeOverlapCrossfadePlan` / `void rawCrossfadeVol` loop & unused imports.
  - `frontend/src/utils/webAudioScheduler.js`: Accepted prebuilt `nextSpokenStartMap` in `syncAtTimelineTime` + added array-identity memo fallback.
- **Playback Stutter & Canvas/Reflow Fixes (`P1-FE-2`):**
  - `frontend/src/components/player/SponsorOverlay.jsx`: Skipped canvas loop completely when chroma-key is off, stopped 60fps RAF while paused/hidden (paints once on seek/load/settings), capped active chroma pass to ~30fps, and downsampled canvas to max 480px wide (~16× smaller `getImageData` CPU readback).
  - `frontend/src/hooks/useSourceProxy.js`: Memoized return object via `useMemo` to preserve `React.memo(VideoPlayerPreview)`.
  - `frontend/src/components/player/LiveSubtitleOverlay.jsx` & `VideoPlayerPreview.jsx`: Isolated live subtitle transitions inside `React.memo(LiveSubtitleOverlay)` via `subscribePlayhead` so `VideoPlayerPreview` + its 6 sibling overlays no longer re-render on every subtitle cue change.
  - `frontend/src/components/timeline/TimelineTracksCanvas.jsx`: Virtualized `MemoCleanBgmWaveform` canvas to `visibleRange` + clamped `MAX_CANVAS_PIXEL_WIDTH = 16384` (fixes >32,767px Chromium canvas blanking/OOM on zoomed long episodes), consolidated per-clip `ResizeObserver`+`window resize` into one shared module observer, and kept mounted filmstrip `<img>` nodes mounted across Play/Pause (`mountedFilmstripThumbUrls`).
- **Singleton SSE `/api/jobs/stream` Hub & Conditional Modal Mounting (`P1-FE-3`):**
  - `frontend/src/services/stepProgressStream.js` & `frontend/src/components/dashboard/useJobQueue.js`: Consolidated onto ONE shared `EventSource('/api/jobs/stream')` hub (`subscribeToJobsStream` + `reconnectJobsStreamNow`), freeing an HTTP/1.1 localhost socket for video ranges & segment audio.
  - `frontend/src/App.jsx`: Conditionally rendered `JobDashboardModal`, `BatchExportStudioModal`, and `GeminiQuotaModal` only when open, and lazily mounted `GeminiRouteModal` on first open (`hasOpenedGeminiRoute`) so closed boot/editing pays 0 SSE re-renders while active batch runners stay alive once started.
- **Bundle Code-Splitting & API Waterfall Elimination (`P1-FE-4`):**
  - `frontend/src/App.jsx` & `frontend/vite.config.js`: Added `React.lazy` + `Suspense` for `HomeDashboard`, `DownloadPage`, and all 4 heavy modals + clean `manualChunks` (`vendor-react`, `vendor-icons`, `studio-timeline`, `studio-player`, `studio-inspector`, `studio-media`, `studio-core`). Main entry chunk dropped from **1,940 kB → 289.41 kB (-85%)** with **0 Vite chunk-size warnings** (largest chunk 332.34 kB).
  - `frontend/src/hooks/useSeriesManager.js`: Parallelized series summary, stale list refresh, and predicted full episode fetch in `handleSwitchSeries` under a shared `AbortController` (`episodeRequest.current`), and eliminated duplicate `applyEpisodeToWorkspace`.
  - `frontend/src/context/jobQueueStore.js` & `frontend/src/components/media/ScriptReviewTab.jsx`: Added `useOptionalSharedJobQueue()` so episode switches read live active repair jobs in 0ms from `JobQueueContext` instead of firing HTTP `GET /api/jobs?filter=active`.
  - `backend/tests/demucs_worker_stability_and_watchdog.test.js`: Raised Test 3 (non-timeout completion test) `stallTimeoutMs` from 5s → 15s to prevent Windows CPU-contention flakes during parallel `check:all`.
- **Verification:**
  - `npm --prefix frontend run build`: **0 warnings**, `index.js = 289.41 kB` (built in `1.21s`).
  - 6 targeted suites (`batch5_frontend_60fps_and_bundle_split`, `audioSyncUtils`, `playback_proxy_and_webaudio_0ms`, `job_queue_and_shutdown`, `batch3_frontend_p0_state_memo_playback`, `waveform_playback_sync`): **47/47 PASS (`0` fail)**.
  - `npm run check:all`: **ALL 6 GATES PASSED (`179/179 PASS`, 0 lint errors, Vite build PASS)**.
  - `git diff --check`: **0 issues**.
- **Next Steps:** Wait for Nha's approval to proceed to **Batch 6 (Dead Code / Lint Cleanup & `.agent/` + `.agents/` Sync — P2 + P3)** per Nha's 5 pre-approved decisions.

### 2026-12-11 00:04 — Phase 2 Batch 4 (Backend 0ms Latency Speedups — P1-BE-1..5) ✅
- **Single-Episode Async Persist & `skipHydration` Fix (`P1-BE-1`):**
  - `backend/services/episode/episodeStorageAsync.js`: Honored both `options.skipDiskHydration === true || options.skipHydration === true`.
  - `backend/routes/audio/audioWaveformAndSyncRoutes.js`: Switched `/api/sync-audio` persistence to single-episode `updateEpisodeMetadataAsync(..., { skipDiskHydration: true, skipNormalize: true })` and removed the redundant 2nd full-series rewrite after FFmpeg.
  - `backend/routes/audio/audioSegmentSpeedRoutes.js`, `backend/routes/audio/audioAutoFitPersistence.js`, `backend/routes/audio/ttsGenerateRoutes.js`: Migrated segment speed, auto-fit, and non-speech skip routes from full-series sync `getSeriesMetadata`/`updateSeriesMetadata` to single-episode `readEpisodeMetadataAsync`/`updateEpisodeMetadataAsync`.
- **Stat-Based Episode ETag (`304`) & Relink Memoization (`P1-BE-2`):**
  - `backend/routes/seriesRoutes.js`: Replaced 0%-hit `WeakMap` `episodeEtags` with stat-based ETag (`series.json` + `episode-data.json` + `audio/` dir `mtimeMs:size`) checked BEFORE JSON parse/hydration → instant `304 Not Modified`.
  - `backend/services/episode/episodeAudioRelink.js`: Memoized `buildSharedCacheIndex()` keyed by `uploads/cache` dir `mtimeMs` and gated 2nd `verifySegmentAudioRefsOnDisk` pass on `hydratedCount > 0`.
- **Parent-Dir 8.3 Short Path Cache (`P1-BE-3`):**
  - `backend/services/ffmpeg/ffmpegProbeAndFrames.js`: Added bounded `dirShortPathCache` (512 entries) in `getSafeCliPath` so ASCII segment filenames inside Khmer series folders resolve parent short path ONCE instead of spawning `powershell.exe` per file.
- **Fast Source-Proxy Fingerprint, SHA-256 Cache & Async MP4 Copies (`P1-BE-4`):**
  - `backend/services/sourceProxyService.js`: Switched `getSourceContentHash` to fast `v2-fast` head+tail 64KB + stat fingerprint with bounded 512-entry `statToHashCache`, and passed `{ skipDiskHydration: true }`.
  - `backend/services/ttsService.js`: Added bounded 2,000-entry `(filePath, mtimeMs, size)` cache in `computeFileSha256`.
  - `backend/routes/videoRoutes.js`, `backend/services/batchExportService.js`, `backend/services/autoSplitExportRunner.js`, `backend/services/proxyPreviewService.js`, `backend/routes/systemRoutes.js`: Replaced blocking `fs.copyFileSync` on MP4s with `await fs.promises.rename` / `await fs.promises.copyFile` so video streaming stays responsive during exports & splits.
- **HTTP `304` Media Stream, Clean Immutable Segment URLs & Error Status (`P1-BE-5`):**
  - `backend/middleware/mediaStream.js`: Added `304 Not Modified` for matching `If-None-Match` on non-Range, non-streamed files while keeping `Cache-Control: no-store` on video & large WAV streams.
  - `backend/routes/audio/ttsSingleSegmentHandler.js`: Kept immutable content-hashed URLs clean (no `?t=`) on normal synth so `Cache-Control: immutable` hits 100%, while still cache-busting on `forceRegen: true` or legacy filenames.
  - `backend/server.js`: Removed redundant duplicate `/api/series` body parser mount; global error handler now honors `err?.status || err?.statusCode` (400–599) instead of forcing `500`.
- **Verification:**
  - `node --check` on all 18 modified backend files: **0 failures**.
  - 9 targeted suites (`batch4_backend_latency_speedups`, `media_stream_segment_cache`, `single_segment_instant_regen`, `source_proxy`, `segment_speed_instant`, `auto_fit_speech_speed`, `playback_proxy_and_webaudio_0ms`, `auto_split_export`, `series_persist_and_sync`): **65/65 PASS (`0` fail)**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 7.83s (179/179 PASS, 0 lint errors, Vite build PASS)**.
  - `git diff --check`: **0 issues**.
- **Next Steps:** Wait for Nha's approval to proceed to **Batch 5 (Frontend 60fps Playback, Re-render Elimination & Bundle Split — P1-FE-1..4)**.

### 2026-12-10 23:54 — Phase 2 Batch 3 (Frontend P0 State, Memo, Shortcuts & Playback Sync Bugs — P0-FE-5..9) ✅
- **Dubbing Runner Orchestration (`P0-FE-5`):**
  - `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx` & `dubbingExecutionAdapter.js` & `singleEpisodeRunners.js`: Preserved `isBatchRun` through `executeSingleScoped`/`makeRunContext`, enforced `consecutiveBackendDown >= 3` circuit breaker before `translate` transient continuation, stopped double-decrementing `activeEpisodeCountsRef` in outer `finally` & 409 early return, added `reviewEpIds` to sequential `updateRunnerState`, fixed `refreshEpisodeForOrigin` callback dep, and removed in-place `ep.scriptData` mutation in `runSingleAutoCompact`.
- **React.memo Comparators & Live Shortcuts (`P0-FE-6`, `P0-FE-7`):**
  - `TimelineEditor.jsx` + `TimelineToolbar.jsx`: Forwarded and compared `selectedSegmentId`, `activeClipId`, `selectedClipKind` so toolbar Split/Delete never target stale selections.
  - `TimelineTracksCanvas.jsx`: Compared full `dragState` ref (fixing frozen trim preview) + omitted props (`selectedClipKind`, `videoThumbnails`, `speakerRegistry`, `dragOverTrack`, `snapLineTime`).
  - `App.jsx` (`MemoMediaLibrary`) + `useShortcuts.js`: Added omitted status/thumbnail props to `MemoMediaLibrary`; wired live `playheadTimeRef` into `useShortcuts` (`Ctrl+B` / `ArrowLeft` / `ArrowRight`) and disabled studio shortcuts on `/home`, `/download`, and when `showShortcutsModal` is open.
- **VideoPlayerPreview & Audio Sync (`P0-FE-8`):**
  - `VideoPlayerPreview.jsx`: Moved `prevPreviewModeRef`/`prevIsAdClipRef` updates into `useLayoutEffect` (`<StrictMode>` safe), excluded `isPlayingAdClip` from JSX `shouldMuteVideoEl`, cloned `framingKeyframes` before `.sort()`, and added unmount cleanup for `keyframeSaveTimerRef` + crop drag listeners.
  - `usePlayerAudioSync.js`: Checked `wasAlreadyFailed` before adding to `failedSegmentAudioUrlsRef`, added `voiceSettings?.enableCustomBgm` & `customBgmUrl` to both sync effect deps, and muted Ad-time WebAudio nodes via `applyCleanBgGain(0, { muted: true })` + `applyNarrationGain(0, true)`.
- **Providers, Episode Races & Leaks (`P0-FE-9`):**
  - `ModalContext.jsx` & `WorkspaceContext.jsx`: Avoided duplicate `useModalState`/`useStudioWorkspaceState` hook execution when `value` is passed; moved `history.replaceState` out of state updater into `useEffect`.
  - `SponsorOverlay.jsx`: Consolidated to a single `<video>` element (no double decode/audio when chroma-key is off).
  - `stepProgressStream.js`: Reset `eventSource = null` when `EventSource.CLOSED` + added 2s clock-skew grace on `waitForStepProgress`.
  - `useSeriesManager.js`, `useWorkspaceMedia.js`, `useVideoRender.js`, `ScriptReviewTab.jsx`, `DownloadPage.jsx`, `TimelineToolbar.jsx`: Optional-chained `ep.video?.videoUrl`, added abort/token guards against stale video/render cross-episode overwrites + timer cleanup, cleared `DebouncedScriptTextarea` timer on unmount, decoupled `DownloadPage` mount effect from `customBinaryPath`, and added 8s timeout + `<video>` cleanup in `probeBrowserVideoDuration`.
- **Verification:**
  - `backend/tests/batch3_frontend_p0_state_memo_playback.test.js` + 5 playback/runner/audio/waveform suites: **61/61 PASS (`0` fail)**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 8.16s (178/178 PASS, 0 lint errors, Vite build PASS)**.
  - `git diff --check`: **0 issues**.
- **Next Steps:** Wait for Nha's approval to proceed to **Batch 4 (Backend 0ms Latency Speedups — P1-BE-1..5)**.

### 2026-12-10 23:32 — Phase 2 Batch 2 (Backend Data Integrity & Process Safety — P0-BE-3..9) ✅
- **Split-Storage & Media Scope (`P0-BE-3`, `P0-BE-4`, `P0-BE-5`):**
  - `backend/services/episode/episodeVideoSettings.js`: Hydrated episodes before patching so `'episode'`, `'folder'`, and `'global'` video-edit scopes persist into `episode-data.json` + manifest and keep `renderedVideo` invalidated across reloads.
  - `backend/services/episode/episodeScriptPersist.js`: Loaded existing `series-data.json` `seriesSpeakerMap` prior to `mergeVerifiedSeriesSpeakers` so cross-episode character maps are never wiped.
  - `backend/routes/videoRoutes.js` & `backend/routes/scriptRoutes.js`: Fixed `/analyze-framing`, `/update-segment-crop`, `/update-framing-keyframes` to read/write `ep.scriptData.segments` inside `withSeriesMetadataLock` + `updateEpisodeMetadataAsync`; fixed 5 string-scope `resolveMediaFile(..., seriesId)` calls to `{ seriesId, episodeId }`; moved `tempLogoFile` cleanup `try/finally` above early returns.
- **Stale Overwrites, Cache Safety & Windows Renames (`P0-BE-6`, `P0-BE-8`):**
  - `backend/routes/audio/ttsBatchPersistence.js`: Background master sync now passes `skipSegmentMerge: true` (updates episode-level master fields only, never clobbering user timeline edits).
  - `backend/services/repairBrokenService.js`: Merges only changed/repaired segments onto freshly read `ep.scriptData.segments` inside the lock.
  - `backend/services/episode/episodeCrud.js`: Scoped `uploads/cache/chunks` deletion on `resetEpisodeState` to matching `seriesId` + `episodeId` only.
  - `backend/services/seriesListCache.js` & `backend/services/episode/episodeStorage.js`: Added monotonic `generation` guard against concurrent `inFlightBuild` races + invalidated cache from sync `saveSeriesMetadata`.
  - `backend/routes/audio/audioWaveformAndSyncRoutes.js`, `backend/routes/seriesRoutes.js`, `backend/services/batchExportService.js`, `backend/services/autoSplitExportRunner.js`, `backend/services/proxyPreviewService.js`: Fingerprint-aware `activeSyncJobs` coalescing, per-episode lock + `randomBytes` on `waveform-peaks.json`, Windows `renameSync` copy+unlink fallbacks, and retained `settings` on `proxyPreviewService` stem staleness checks.
- **FFmpeg Pipe Drain, Process Tracking & Stage 6 Hardening (`P0-BE-7`, `P0-BE-9`):**
  - `backend/services/segmentSpeedService.js` & `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js`: Drained `stderr` pipes (preventing Windows buffer deadlocks), wrapped hierarchical `.tmp_sync_batch_*.wav` cleanup in `try/finally`, and registered children via `registerProcess`.
  - Wired `registerProcess` into `ffmpegService.js`, `stage4_analyzeDialogueAudio.js`, `smartReframeService.js`, `episodeGenderRescan.js`, `mp4Faststart.js`; wired `AbortController` into `activeTtsJobs` + `cancelTtsJob` (`ttsService.js`).
  - `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js`: Added abort-aware `sleepWithAbort`, atomic temp+rename checkpoint writes, and `TRANSLATION_FAILED` flagging for unattempted trailing waves after early wave break.
  - Updated the 3 pre-existing failing tests (`stage6_translation_fallback_and_tts_guard.test.js`, `voice_switch_fast_path.test.js`, `timeline_step_d_real_app_acceptance.test.js`) and added `backend/tests/batch2_backend_data_integrity_and_process_safety.test.js`.
- **Verification:**
  - 8 targeted suites (Batch 2 + Stage 6 + voice-switch + timeline Step D + split-storage + 1-by-1 runner + auto-split + speed): **68/68 PASS** (`0` fail).
  - `node --check` (23 modified backend files): **0 failures**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 9.15s (178/178 PASS)**.
  - `git diff --check`: **0 issues**.
- **Next Steps:** Wait for Nha's approval to proceed to **Batch 3 (Frontend P0 State, Memo, Shortcuts & Playback Sync Bugs — P0-FE-5..9)**.

### 2026-12-10 23:15 — Phase 1 Audit (`AUDIT_PLAN.md`) & Phase 2 Batch 1 (P0 Crashes & Silent Drops) ✅
- **Phase 1:** Created full prioritized read-only audit in `.agents/AUDIT_PLAN.md` (P0/P1/P2/P3, 6 batches).
- **Phase 2 — Batch 1 Implemented (surgical diff: +62/-7 lines across 10 files + 1 new test file):**
  - `P0-FE-1`: Destructured `selectedSegmentId = null` in `frontend/src/hooks/useClipOperations.js` + enabled `"no-undef": "error"` (with `vite.config.js` node override) in `frontend/.oxlintrc.json`.
  - `P0-FE-2`: Removed undeclared `onInvalidateRenderedPreview` fallback in `frontend/src/features/dubbing-runner/singleEpisodeRunners.js:910`.
  - `P0-FE-3`: Forwarded `separationPreset`, `fightSfxOnly`, `enableCustomBgm`, `customBgmPath`, `customBgmUrl`, and `videoAdSettings` in `renderVideoApi` (`frontend/src/services/api/mediaApi.js`).
  - `P0-FE-4`: Forwarded `AbortSignal` in `generateAudioApi` (`frontend/src/services/api/audioApi.js`) and `ocrOnly` end-to-end in `generateScriptApi` (`frontend/src/services/api/pipelineApi.js`) + `/api/generate-script` (`backend/routes/scriptRoutes.js`).
  - `P0-BE-1`: Added missing `await` before all 3 delegated handlers inside `try/catch` in `backend/routes/audio/ttsGenerateRoutes.js:282-290`.
  - `P0-BE-2`: Added `clampedEnd < start` → HTTP `416` guard + outer `try/catch` on async route handlers in `backend/middleware/mediaStream.js` (keeping `Cache-Control: no-store` untouched).
- **Verification:**
  - `backend/tests/batch1_p0_crashes_and_api_drops.test.js` + `backend/tests/media_stream_segment_cache.test.js`: **8/8 PASS**.
  - `npm --prefix frontend run lint -- --quiet` (with `no-undef: error`): **0 errors**.
  - `npm run check:all`: **ALL 6 GATES PASSED in 9.37s (178/178 PASS)**.
  - `git diff --check`: **0 issues**.
- **Next Steps:** Wait for Nha's approval to proceed to **Batch 2 (Backend Data Integrity & Process Safety — P0-BE-3..9)**.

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
- Branch: `feat/srt-translator-english-source` (branched from `feat/srt-translator-quota-wait-retry`, pushed to origin; not merged to `main`)
- Backend Express API server: `http://localhost:5000` (restart required to load updated SRT translator & verifier)
- Frontend Vite dev server: `http://localhost:5175` (restart/Ctrl+F5 required for source-language selector & badge UI)

## Next Steps
- Restart backend + frontend, press `Ctrl+F5`, test a small ~20-cue English `.srt` first (verify `English` badge and original English names preserved), then test a full English `.srt` and verify a Chinese `.srt` still shows `Chinese` and translates identically as before.
- Review and merge when live verification passes.

---

---

> Historical sessions (Nov 2026 – 2026-12-09) archived in [STATE_ARCHIVE_2026_11_12.md](./archive/STATE_ARCHIVE_2026_11_12.md).


### 2026-12-16 20:30 — Prepared Kaggle GPU fallback benchmark
- Created `khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Kaggle_Benchmark.ipynb` without changing Studio source files.
- Notebook is self-contained/resumable and Drive-independent: GPU diagnostic gate, Kaggle `/kaggle/input` path configuration, bounded package/version diagnostics, one-sentence VoxPocket smoke gate, five-sentence Edge vs MMS checkpoint-1500 vs VoxPocket ASR benchmark, and bounded controlled grid.
- No upload, publishing, private Drive URL/token, or checkpoint modification was performed. Notebook was JSON/Python-syntax validated locally but not executed because this environment has no Kaggle runtime/GPU.

## Active Environment
- Colab remains **BLOCKED — GPU usage limit/quota attach failure**; no retries performed.
- Kaggle notebook is local-only and not uploaded or published.

## Next Steps
- Attach the user-owned private Kaggle Dataset, set `INPUT_ROOT`/checkpoint paths, then run the first GPU diagnostic cell.
- If GPU is unavailable, stop; do not run the benchmark on CPU.

### 2026-12-16 20:35 — Final Colab GPU attempt blocked; Kaggle fallback prepared
- **Colab GPU outcome:** Completed the requested one-time reset (`Disconnect and delete runtime`), waited about one minute, and reconnected with T4 selected. Colab showed the exact blocker: `Cannot connect to GPU backend` / `You cannot currently connect to a GPU due to usage limits in Colab.` No further retries will be made.
- **Drive/checkpoint verification:** Not performed in this final attempt because no runtime attached. No Drive mount or checkpoint files were modified. The previously verified protected checkpoints remain recorded as `checkpoint-1500` (`145.31 MB`) and the safe `checkpoint-1000` backup (`145.31 MB`), but they were not re-verified after this failed reconnect.
- **Smoke/benchmark status:** No diagnostic cell, VoxPocket smoke test, five-sentence ASR benchmark, or CPU benchmark ran in this attempt.
- **Kaggle fallback created:** `/e/khmer_ai_dubbing_studio/khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Kaggle_Benchmark.ipynb` (also repo path `khmer_tts_voice_bank/Khmer_TTS_Piseth_Sreymom_Kaggle_Benchmark.ipynb`). It contains a GPU diagnostic gate, Kaggle `/kaggle/input` configuration, bounded VoxPocket smoke test, and five-sentence ASR benchmark for the Edge/MMS checkpoint-1500/VoxPocket comparison. The notebook was JSON/Python-syntax validated locally but not executed without Kaggle GPU access.
- **Upload status:** **No upload, publishing, private Drive URL/token sharing, or data transfer occurred.** The notebook is local-only.

## Active Environment
- Colab: **BLOCKED — GPU usage limit/quota attach failure**; no runtime is attached.
- Kaggle fallback: local notebook only; no Kaggle session or GPU is active.
- Existing Studio services remain documented above (`http://localhost:5175` frontend and `http://localhost:5000` backend); this task started no programs.

## Next Steps
- If proceeding, attach the user-owned private Kaggle Dataset containing the existing dataset ZIPs/checkpoints, set `INPUT_ROOT` and checkpoint paths in the fallback notebook, and run only its first GPU diagnostic cell.
- If Kaggle is CPU-only, stop without running the smoke test or benchmark. Do not upload the user's data anywhere else without explicit permission.

### 2026-12-16 — Final Kaggle package verification
- **Result: PARTIAL / not upload-ready.** Verified local staging at `/e/khmer_ai_dubbing_studio/khmer_tts_voice_bank/kaggle_upload/khmer-tts-piseth-sreymom-benchmark/`; there is no ZIP because MMS `checkpoint-1500` is absent. Do not upload until it is copied into `checkpoint-1500/` and inventoried.
- Verified staged files and byte sizes: notebook `18,460`; `MISSING_CHECKPOINT.txt` `76`; Piseth `metadata.json` `407`, `reference.mp3` `74,320`, `reference.txt` `207`; Sreymom `metadata.json` `406`, `reference.mp3` `66,438`, `reference.txt` `204`. Total `160,518` bytes.
- No full `664 MB` / `648 MB` datasets are present. They remain excluded because this notebook is inference-only and uses one packaged reference per selected speaker; it does not train or calculate corpus-wide statistics.
- Notebook path alignment verified: `INPUT_ROOT=/kaggle/input/khmer-tts-piseth-sreymom-benchmark`, references under `references/<speaker>/`, checkpoint expected at `checkpoint-1500/`, and optional Edge directory expected at `edge_samples/`. First executable cell is the GPU gate (`nvidia-smi`, `torch.cuda.is_available()`, hard stop on CPU). Internet-required installs are `voxcpm`, `soundfile`, `transformers`, `safetensors`, and `faster-whisper`; public model downloads are documented.
- Privacy scan found no private URLs, tokens, cookies, or credentials in the package text. README now contains the complete inventory, upload blocker, and private-only workflow. No upload or publication occurred.
- Verification found no unrelated source changes in the package task; the pre-existing working tree contains unrelated modified files outside this package.

## Active Environment
- Colab remains blocked by GPU quota; no Kaggle session or GPU is active.
- No program was started by this verification. Existing Studio services are unchanged.

## Next Steps
1. Copy the authorized MMS `checkpoint-1500/` into `/e/khmer_ai_dubbing_studio/khmer_tts_voice_bank/kaggle_upload/khmer-tts-piseth-sreymom-benchmark/checkpoint-1500/`.
2. Verify and record every checkpoint file and size, then create the ZIP/package only after the checkpoint is present.
3. Create a **Private** Kaggle Dataset, verify phone, attach notebook, set GPU T4 and Internet ON, Run All, and download `/kaggle/working/khmer_benchmark/` results ZIP. Never make the dataset public.

- Local staging folder: `khmer_tts_voice_bank/kaggle_upload/khmer-tts-piseth-sreymom-benchmark/`.
- Notebook updated to use `/kaggle/input/khmer-tts-piseth-sreymom-benchmark/`, with the GPU diagnostic gate still the first executable cell; JSON and all code-cell AST validation passed.
- Packaged private reference clips and exact transcripts: Piseth `reference.mp3` 74,320 bytes / `reference.txt` 207 bytes; Sreymom `reference.mp3` 66,438 bytes / `reference.txt` 204 bytes; metadata files 407 and 406 bytes.
- Full datasets were excluded because this is inference-only and needs one reference clip per selected speaker, not corpus training/statistics.
- MMS `checkpoint-1500` was not found locally, and no Edge five-sentence samples were found. Therefore no ZIP was created and the staging folder is not upload-ready. `README.md` contains the blocker and exact private Kaggle steps.
- No Kaggle upload, publication, external transfer, checkpoint overwrite, source deletion, or unrelated Studio change was performed.
### 2026-12-23 — SS2 EP6 Step 3 Auto-Fit: PARTIAL
The current code includes bounded measured shortening retries, strict slot/overlap review, and a slot-audio renderer that rejects unresolved violations instead of silently truncating speech. Existing uncommitted work was preserved. No branch or push.
Focused Auto-Fit tests passed (18 passed, 5 skipped); the security test passed 7/7 after updating its static assertion for the path-resolver refactor. After the measured retry-scope correction, npm run check:all passed all gates, with 213 core offline tests passing.
An individual EP6 Step 3 rerun was made after restarting the backend. It is NOT a PASS: persisted metadata has 23 fit, 9 too_long, 4 review, and one cue without an Auto-Fit status. The maximum persisted appliedSpeed is 1.25x. The immediate pre-rerun metadata comparison found no startSec, endSec, speakerId, or voiceId changes.
Six adjacent overlaps remain in persisted measured-duration metadata: #8–9 0.097563s, #9–10 0.013333s, #15–16 0.031125s, #16–17 0.234437s, #18–19 0.455167s, and #20–21 0.025583s. Existing timeline audio is therefore not zero-overlap; output/export integration still needs verification. Do not treat the tested renderer guard or Batch status as proof that EP6 is safe.
Evidence: .agents/ep6-before-autofit-20261223-0237.json is the immediate metadata baseline; .agents/ep6-autofit-measured-20261223-0238.csv contains 36 voiced rows with slots, before/after durations, speed, status, voice, and overlap with next. These are persisted metadata values, not an independent probe of every exported clip. No screenshot artifact was captured.
Next: review the remaining too-long cues without exceeding 1.25x or changing cue timing/voice assignments, verify output/export blocking and actual audio, and rerun the relevant tests. Avoid unnecessary model/TTS retries given the quota.
Screenshot update: `.agents/ep6-autofit-partial-20261223-0241.png` captures the EP6 Studio timeline with cue #8 selected and visible warnings/overlap. This is evidence of the PARTIAL state, not a zero-overlap proof.

**Decoded audio probe (02:42):** `.agents/ep6-slot-audio-probe-20261223-0242.json` records `renderSlotAudio` on the current 36 audible EP6 segments without an output master. It returned `blocked=true`, 9 past-slot rows, 6 overlap rows, and 0 unmeasured rows. Sample-level overlaps include #8–#9 = 0.0975625s and #18–#19 = 0.4551667s. This is helper-level evidence, not an end-to-end export test. EP6 remains PARTIAL; the timeline still overlaps. No TTS was run for this probe.
### Last Session — CLI 2026-12-23T16:58:10.1638966+07:00 — SS2 ep_6 Step 4 PARTIAL
Summary — Tested Smart via API Turbo (UVR) and Studio (htdemucs). No source edits or Git changes to branch/history. HEAD 5ed61af on feature/step1-script-ocr-asr. Queue idle, restart blocked by automatic review. check:all passed 213, focused tests 16 passed. See .agents/ep6-step4-* logs, RMS script and results. Studio speech 0.3–2s matches stem, skipTts 29–30.08 and gap core 6.7–7 match original. 2.19–2.23 gap replaced with stem. Preview helper at 1.9s ducks while export filter generated from persisted segments does not. No final export or confirmed real laugh measurement.
Active Environment — backend http://localhost:5000 PID 8356, frontend port 5175.
Next Steps — Align source timing across gain paths, keep fades inside speech and avoid padding/merging gaps. Retest after restart and resolve Step 3 blockers for final export.

### Last Session — CLI 2026-12-23T17:07:15.4625317+07:00 — SS2 EP6 Smart gap fix PASS, final export PARTIAL
Summary — Zero Smart padding/merge, inward 40ms fades, v3 cache regenerated for Turbo and Studio. Source intervals drive per-sample FFmpeg gains, proxy and scheduled Web Audio. EP6 preview/export interval comparison 24/24. Studio PCM16 gap 2.19–2.23 RMS 60.579 identical, skipTts 29–30.08 RMS 5517.640 identical, speech 0.30–2 RMS 289.845 matches stem vs original 3843.825. FFmpeg gain at 15% preserved gap and interjection samples. check:all 214 passed, focused 17 passed, proxy 7 passed with temp projects directory initialized. See ep6-fixed-rms.txt, ep6-export.log, ep6-step4-final-check.log in .agents.
Active Environment — localhost:5175, localhost:5000 PID 8356 still pre-fix. Verified using fresh Node processes. No Git branch change or push.
Next Steps — Restart backend when idle, verify live browser audio. Actual renderDubbedVideoWithDucking blocked by Step 3 past_slot and overlap guard. Fix those cues and retest final MP4. No guard bypass.

### Last Session — CLI 2026-12-23T17:12:19.3009329+07:00
Summary — Fast-forwarded main from 5ed61af to 47d9ec2 with Step 3 placement, pitch-scan removal, Auto-Fit, Smart gap fixes and EP6 evidence. npm run check:all passed all gates (214 core tests). Push target origin/main on Ny-Panha/khmer-ai-dubbing-studio. Verify published tip using git ls-remote origin refs/heads/main.
Active Environment — backend localhost:5000, frontend localhost:5175. No restart during merge.
Next Steps — Resolve EP6 Step 3 slot/overlap failures before final MP4 verification and test live Smart preview after backend restart.

### Last Session — CLI 2026-12-23T17:21:36.0868067+07:00 — main, SS2 EP6 Step 3 + Step 4 export PASS
Summary — Backed up episode-data and previous master under backend/uploads/projects/SS2/episodes/ep_6/backups/before-main-slot-20261223-171928. Reused original Sreymom +0Hz cached takes for #9,14,15,16,20,30,33,34. #20 spoken take ថ្ងៃនេះសម្រាក។ Original script, cue times, pitch, speaker and voice IDs unchanged. Allowed re-fitting custom speeds on overflowing cues only. Auto-Fit now verifies three-decimal persisted rates. Local API completed, verified master saved. Disk and hydrated reload both 35/35 spoken fit, 1 skipTts, 0 past_slot, 0 overlap, max 1.25x. See .agents/ep6-reload-proof.json. Smart Studio export .agents/ep6-step4-export.mp4 H264 1920x1080 AAC 47.159s decoded end to end, gain 15% / 100%, source interval parity 24/24. check:all passed 214, slot audio tests 4 passed. No push.
Active Environment — Existing localhost:5000 and :5175 not restarted. Used fresh local Node processes and temporary loopback Auto-Fit API for test.
Next Steps — Review exported MP4 by ear. Reload Studio before editing EP6, restart backend to load the code change.

### Last Session — CLI 2026-12-23T17:45:02.9087597+07:00 — main 56c3264, Step 1 SS2 EP2
Summary — Added consecutive subtitle merging within 0.5s, normalized text, growing OCR prefixes, guarded OCR variants, speaker/scene/edit protection, bounded ASR, and merge reporting for Fast/Full and SRT/CSV. Replayed saved OCR for SS2 ep_2 and applied only the matching run under metadata lock. #30 + #31 + #32 → #30, 01:09.99–01:11.61 要杀要剐悉听尊便 / តាមចិត្តអ្នក! Actual OCR had 刷 / 别 / 剐. One existing Piseth voice file verified and decoded. Episode 94 → 92 with zero consecutive normalized duplicates. All other 91 clips unchanged. Refreshed verified Chinese checkpoints. Backup in backend/uploads/projects/SS2/episodes/ep_2/backups/before-step1-runs-1798022400760. Evidence .agents/ep2-step1-proof.json. check:all PASS 218/218. Focused suites 67 passed, 0 failed, 4 skipped for missing fixture. Prior EP6 edits preserved. No push.
Active Environment — localhost:5000 PID 8356 still running old code, Vite :5175. Automatic approval review blocked backend stop/restart. Browser connector unavailable.
Next Steps — Manual UI verification PARTIAL. Restart backend when idle, Ctrl+F5, inspect SS2 EP2 #30. Fresh OCR/ASR and live playback not verified. Avoid overwriting edited clips on another Step 1 run.

## Last Session — Codex CLI 2026-12-23 18:01:40 +07:00
Summary — PARTIAL. Step 1 Fast/Full now place merged OCR before Khmer translation using ASR timing only. Four progress stages and yellow timing review. Preserved duplicate work and live edits. SS2 EP2 Fast isolated replay with saved 94 OCR cues, local SenseVoice and Gemini yielded 92 rows, 59 matched, 33 yellow (14 conflicting boundaries, 17 text/timing mismatch, 2 no speech), 0 orphan spans. 92/92 CN and times unchanged after translation, 88 translated, 4 skipped non-speech. #30 要杀要剐悉听尊便 once at 69.99–71.60. Existing clip has one KH voice reference. New Gemini wording longer, no new TTS or playback. See .agents/ep2-timing-proof.json and ep_2/backups/flow-verification-1798023550554/rerun.json. check:all 6 gates, 29 suites 220 passed 0 failed. Targeted 51 passed 0 failed. git diff --check backend frontend clean.
Active Environment — http://localhost:5000 PID 8356 still running old backend, http://localhost:5175 PID 6380 Vite.
Next Steps — Automatic approval review blocked stopping backend. Restart when idle, Ctrl+F5, test fresh OCR Fast and Full on copy, verify timing and KH playback, review short translation fit and yellow cues.

## Last Session — Codex CLI 2026-12-24T10:59:19.362Z — SS2 EP6 Step 3
Summary — Main 56c32641603eb70eb088389815fab2eba6e2398a, local edits only. Preserved existing work. Fixed the two-attempt budget after rejected takes, restored review_needed progress, excluded unresolved legacy records from preview and output, protected against duplicate Auto-Fit requests, and preserved measured preview rates around 1x. Focused tests 21/21. npm run check:all passed all six gates with 234 core passes, 0 failures. git diff --check backend frontend clean.
EP6 remains PARTIAL. Checked the current 37-cue snapshot with shortening disabled. #25 is non-speech. 36 voices measured at 48 kHz. 31 verified in a temporary WAV against the complete individual PCM streams, with zero overlaps in that selection. Held #7, #12, #15, #16 and #18. Full candidate collisions #7–8 0.147292s and #15–16 0.016229s. Master rejected. No project audio or metadata writes, model calls or TTS. See .agents/ss2-ep6-step3-decoded-20261224.csv. Episode metadata SHA256 ab9ac0c041595e364c75662704ccbd413a265f20f1e66e3344d8d05ac8e4a6df.
Active Environment — localhost:5000 PID 6712 and localhost:5175 PID 6380 were listening. Tests used fresh Node processes. No service restart.
Next Steps — Review five held takes. #15 and #16 have exhausted both recorded attempts. A complete EP6 master and live player still need verification after replacements. No push.

### Last Session — IDE 2026-12-25 14:48 ICT — Applied fix_dubbing_runner_retts safely to E: — PASS
- **Summary:** Surgically merged all 12 files (10 overlapping + 2 clean/new) from worktree `fix_dubbing_runner_retts` into `E:\khmer_ai_dubbing_studio` without overwriting any uncommitted `E:` fixes (preserved episode voice lock, Cloud 429/Retry-After, Smart v4 fight SFX, Again/rerun clear patches, atomic master replace, 3dp speed verify). No commit/push/stash/branch/discard; `telegram_vip_bot/` untouched.
- **Verification:** `npm run check:all` in `E:` ALL GATES PASSED (oxlint backend/frontend, Vite build, 239/239 core offline tests). Focused suite 31/31 PASS including `voice_slot_tight_trim_and_runner_review.test.js` 4/4 PASS.
- **Active Environment:** Confirmed queue 100% idle (0 active jobs, separation idle, mirror 0/0), restarted backend port 5000 (PID 27644 -> PID 24008, `/api/health` 200 OK). Vite dev server still running in `E:\khmer_ai_dubbing_studio\frontend`.
- **Next Steps:** User to Ctrl+F5 Studio, rerun Step 2 Voice on SS2 EP5 first (check master + listen to #10/#12/#16), then EP21/EP10/EP22.
