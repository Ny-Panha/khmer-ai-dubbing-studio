# Khmer AI Dubbing Studio — Read-Only Research, Code Quality & 0ms-Performance Audit Plan

> **Audit Date:** 2026-12-10  
> **Mode:** Phase 1 — **Read-Only Audit & Plan Only** (zero application files modified)  
> **Skills Applied:** `superpowers` (investigate → plan → test → verify) + `karpathy-guidelines` (minimal surgical diffs, zero speculative refactors)  
> **Repo Root:** `E:\khmer_ai_dubbing_studio` (`HEAD` = `66cf90f`)

---

## 0. Baseline Health Snapshot (Measured)

| Gate / Check | Result | Measured Details |
| :--- | :---: | :--- |
| `npm run check:all` | **PASS** | All 6 gates passed in `10.03s` (178/178 core offline tests, 6/6 Python workers `py_compile`) |
| `npm --prefix frontend run build` | **PASS** | Built in `1.09s`, **WARNING**: single monolithic chunk `dist/assets/index-DeZKhxuZ.js` = **1,941.55 kB** (`504.58 kB` gzip) |
| `npm --prefix frontend run lint` (`oxlint`) | **0 err / 1,276 warn** | 439 `complexity`, 180 `max-depth`, 161 `no-empty`, **131 `no-unused-vars`**, 124 `react(refs)`, **66 `exhaustive-deps`**, 51 `max-lines`, 40 `react(purity)`, **30 `set-state-in-effect`**, **22 `react(immutability)`** |
| Extra strict `oxlint -W no-undef` (`frontend`) | **5 REAL CRASHES** | 4× `selectedSegmentId` in `useClipOperations.js`, 1× `onInvalidateRenderedPreview` in `singleEpisodeRunners.js` (+ `process` in `vite.config.js`) |
| `node --check` (`backend/**/*.js`) | **PASS** | **352/352** JS files passed (0 syntax errors) |
| `npm --prefix backend run lint` (`oxlint`) | **0 err / 1,357 warn** | **95 non-test `no-unused-vars`**, 0 `no-undef` |
| Targeted non-core tests run | **36/43 PASS (7 FAIL)** | Failures: `stage6_translation_fallback_and_tts_guard.test.js:611` (1), `voice_switch_fast_path.test.js:118` (1), `timeline_step_d_real_app_acceptance.test.js` (5 — stale unsplit `series.json` fixture) |
| `git status --short` (pre-existing local diff) | **6 M + 1 ??** | Modified: `.vscode/mcp.json`, `stage6_generateModeSpecificScript.js`, `reusable_1by1_dubbing_feature.test.js`, `stage6_translation_fallback_and_tts_guard.test.js`, `DubbingRunnerContext.jsx`, `dubbingExecutionAdapter.js`; Untracked: `.mcp.json` |

---

## P0 — Crashes, Data Loss & Broken Flows (Fix First)

### Frontend P0

#### P0-FE-1. Guaranteed `ReferenceError: selectedSegmentId is not defined` in 4 Timeline Handlers
- **Location:** `frontend/src/hooks/useClipOperations.js:148-178, 318, 836, 1221, 1306` (caller `frontend/src/App.jsx:856`)
- **Verified Root Cause:** `App.jsx:856` passes `selectedSegmentId: media.selectedSegmentId`, but `useClipOperations({...})` never destructures `selectedSegmentId`. Calling `handleSplitClip`, `handleDeleteSegment`, `handleToggleMuteSegment`, or `handleAutoSplitSegment` with default `null` target (e.g. `Ctrl+B` / `Delete` / toolbar buttons) throws `ReferenceError`.
- **Proposed Minimal Fix:** Add `selectedSegmentId = null,` to `useClipOperations` parameter destructuring at line `165` and add `"no-undef": "error"` to `frontend/.oxlintrc.json` (with `vite.config.js` override for `node` env).
- **How to Verify:** Run `npx --prefix frontend oxlint -D no-undef`; add/run unit check verifying `handleSplitClip`/`handleDeleteSegment`/`handleToggleMuteSegment`/`handleAutoSplitSegment` with `null` arg resolves `selectedSegmentId`.

#### P0-FE-2. `ReferenceError: onInvalidateRenderedPreview is not defined` on Voice Completion
- **Location:** `frontend/src/features/dubbing-runner/singleEpisodeRunners.js:661-673, 910`
- **Verified Root Cause:** `runSingleVoice` destructures `onInvalidateRenderedPreviewRef`, not `onInvalidateRenderedPreview`. Line `910` evaluates `const invFn = onInvalidateRenderedPreviewRef.current || onInvalidateRenderedPreview;`. Whenever the ref is null (e.g., running Batch TTS from Dashboard without Studio mounted), TTS completion throws `ReferenceError` and flips a succeeded episode to `FAILED`.
- **Proposed Minimal Fix:** Replace line `910` with `const invFn = onInvalidateRenderedPreviewRef?.current;`.
- **How to Verify:** `npx --prefix frontend oxlint -D no-undef` returns 0 hits; test `runSingleVoice` with `{ onInvalidateRenderedPreviewRef: { current: null } }`.

#### P0-FE-3. Single-Episode Export Silently Drops 6 Audio/Ad Settings
- **Location:** `frontend/src/services/api/mediaApi.js:309-388` vs `frontend/src/hooks/useVideoRender.js:635-668`
- **Verified Root Cause:** `useVideoRender.js:647-666` passes `separationPreset`, `fightSfxOnly`, `enableCustomBgm`, `customBgmPath`, `customBgmUrl`, and `videoAdSettings` to `renderVideoApi`, which omits all 6 from its parameter list and `JSON.stringify({...})` payload.
- **Proposed Minimal Fix:** Destructure and forward those 6 fields in `renderVideoApi` (`mediaApi.js:309-384`), matching `startBatchRenderApi`.
- **How to Verify:** Unit test mocking `global.fetch` on `renderVideoApi` asserting all 6 fields appear in serialized request body.

#### P0-FE-4. `generateAudioApi` Drops `AbortSignal` & `generateScriptApi` Drops `ocrOnly`
- **Location:** `frontend/src/services/api/audioApi.js:111-143` (called at `singleEpisodeRunners.js:845-856`); `frontend/src/services/api/pipelineApi.js:12-54` (called at `useScriptWorkflow.js:309-326`)
- **Verified Root Cause:** `generateAudioApi` never passes `signal: isObject ? params.signal : undefined` to `fetch('/api/generate-audio', ...)`, so Stop leaves the HTTP request open. `generateScriptApi` never extracts or forwards `ocrOnly` to the backend.
- **Proposed Minimal Fix:** Forward `signal` in `generateAudioApi` and `ocrOnly: Boolean(ocrOnly)` in `generateScriptApi`.
- **How to Verify:** Unit tests asserting `fetch` receives `signal` and `ocrOnly: true` respectively.

#### P0-FE-5. Uncommitted & Existing Dubbing Runner Orchestration Bugs
- **Location:**
  - `frontend/src/features/dubbing-runner/DubbingRunnerContext.jsx:326, 871, 1034, 1061, 1215-1263, 1327-1329`
  - `frontend/src/features/dubbing-runner/dubbingExecutionAdapter.js:193, 235-241`
  - `frontend/src/features/dubbing-runner/singleEpisodeRunners.js:112, 326, 1880-1885`
- **Verified Root Cause:**
  1. `executeSingleScoped` (`line 326`) rebuilds `ctx` via `makeRunContext`, stripping `isBatchRun: true` from `stepExecCtx` (`line 871`), causing single-episode `finally` blocks to flash batch status to `'idle'` between episodes.
  2. Uncommitted `dubbingExecutionAdapter.js:235-237` returns `'continue_failed'` for `translate` **before** the `consecutiveBackendDown >= 3` circuit breaker (`lines 239-241`), so a dead backend retries every episode in a 60-episode queue instead of halting after 3 failures.
  3. `runSequentialStep`'s outer `finally` (`line 1327`) calls `markEpisodeInactiveForSeries` for the entire `queue` even after episodes were already decremented in the loop (and never-started episodes), corrupting `activeEpisodeCountsRef` locks of concurrent steps (same double-decrement on 409 at `singleEpisodeRunners.js:112` + `326`).
  4. Uncommitted `DubbingRunnerContext.jsx:1216, 1235` omit `reviewEpIds: [...reviewEpIds]` in `updateRunnerState`; `singleEpisodeRunners.js:1880-1885` mutates `ep.scriptData` in-place.
- **Proposed Minimal Fix:** Forward `isBatchRun` in `makeRunContext`; check `consecutiveBackendDown >= 3` before returning `'continue_failed'` for `translate`; track activated episode IDs in a local `Set` and only decrement un-released IDs in `finally`; include `reviewEpIds` at lines `1216`/`1235`.
- **How to Verify:** Run `node --test backend/tests/reusable_1by1_dubbing_feature.test.js` + add test asserting `translate` halts at `consecutiveBackendDown >= 3` and `activeEpisodeCountsRef` never goes negative/double-decrements.

#### P0-FE-6. Broken `React.memo` Comparators Causing Wrong-Segment Delete/Split & Frozen Trim UI
- **Location:** `frontend/src/components/timeline/TimelineToolbar.jsx:570-582` (+ `TimelineEditor.jsx:2456-2468`); `frontend/src/components/timeline/TimelineTracksCanvas.jsx:2235-2272`; `frontend/src/App.jsx:58-81`
- **Verified Root Cause:**
  - `TimelineToolbar` memo skips `onSplitClip`, `handleDeleteSelected`, and `selectedSegmentId` — switching selection from Segment #1 → #2 leaves toolbar buttons closing over Segment #1 (deletes/splits wrong segment!).
  - `TimelineTracksCanvas` memo only checks `Boolean(dragState)` and `dragState.id`, skipping `dragState.currentStart`/`currentEnd` updates (freezes trim preview) and omits `videoThumbnails`, `speakerRegistry`, `selectedClipKind`, `dragOverTrack`, `snapLineTime`.
  - `MemoMediaLibrary` (`App.jsx:58-81`) omits `isRescanningCharacters`, `rescanCharactersFeedback`, `scriptLogs`, `generatingEpisodeId`, `generatingAudioEpisodeId`, `seriesGlossary`, `videoThumbnails`.
- **Proposed Minimal Fix:** Compare `selectedSegmentId`/`activeClipId` (or ref-backed handlers) in `TimelineToolbar`; compare full `dragState` reference + omitted props in `TimelineTracksCanvas`; add omitted props to `MemoMediaLibrary`.
- **How to Verify:** Frontend build + Playwright check: select Seg #1 → Seg #2 → click toolbar Delete/Split and verify Seg #2 (not #1) is targeted; drag-trim clip edge and confirm live width updates.

#### P0-FE-7. Keyboard Shortcuts Read Stale `currentTime` During Playback & Fire on `/home` / `/download`
- **Location:** `frontend/src/hooks/useShortcuts.js:52-59, 113-125`; `frontend/src/App.jsx:349, 1251-1266`
- **Verified Root Cause:** `App.jsx:1255` passes frozen React state `playback.currentTime` instead of `playback.playheadTimeRef`, so `ArrowLeft`/`ArrowRight`/`Ctrl+B` while playing jump/split at play-start time. `useShortcuts` also ignores `isHomeRoute`, `isDownloadRoute`, and local `showShortcutsModal`.
- **Proposed Minimal Fix:** Pass `playheadTimeRef` to `useShortcuts` (`playheadTimeRef?.current ?? currentTime`) and gate shortcuts with `disabled: isHomeRoute || isDownloadRoute || showShortcutsModal || modalState.isAnyModalOpen`.
- **How to Verify:** Playwright check: press Play → wait 3s → press `ArrowRight` → verify seek moves from `t+3s` (not `0s`); navigate to `/home` → press `Space`/`Delete` → verify no studio action fires.

#### P0-FE-8. `VideoPlayerPreview` & `usePlayerAudioSync` Audio Bleed, StrictMode Ref Bugs & Missing Custom BGM Deps
- **Location:**
  - `frontend/src/components/player/VideoPlayerPreview.jsx:378-381, 1006-1145, 1210-1211, 1532-1554`
  - `frontend/src/components/player/usePlayerAudioSync.js:1520-1534, 1830-1835, 1963, 2007-2009, 2060, 2373-2379, 2416-2423`
- **Verified Root Cause:**
  1. `VideoPlayerPreview.jsx:378-381` mutates `prevPreviewModeRef`/`prevIsAdClipRef` during render (breaks under React `<StrictMode>` double-render).
  2. `VideoPlayerPreview.jsx:1532-1554` binds JSX `muted={shouldMuteVideoEl}` on `<video>` even during Ad clips, overriding imperative audio sync on every subtitle render tick.
  3. `usePlayerAudioSync.js:2416-2423` sets `.muted`/`.volume` directly on WebAudio-captured `<audio>` elements during Ad clips instead of `applyCleanBgGain(0, { muted: true })` / `applyNarrationGain(0, true)` → Khmer narration bleeds over Ads.
  4. `usePlayerAudioSync.js:1963, 2060` omit `voiceSettings?.enableCustomBgm` and `voiceSettings?.customBgmUrl` from effect deps → enabling Custom BGM without segments never starts sync loop.
  5. `usePlayerAudioSync.js:1520` adds `rawUrl` to `failedSegmentAudioUrlsRef` *before* lines `1527`/`1532` check `.has(rawUrl)` (suppressing error logs).
  6. `VideoPlayerPreview.jsx:1006-1145` mutates `scriptData.framingKeyframes`/`framingOverrides` in-place via `.sort()`.
- **Proposed Minimal Fix:** Move ref writes into `useEffect`; exclude `isPlayingAdClip` from `shouldMuteVideoEl`; use `applyCleanBgGain`/`applyNarrationGain` during Ads; add Custom BGM deps; capture `wasFailed` before `.add(rawUrl)`; clone arrays before sorting.
- **How to Verify:** Run `node --test frontend/src/utils/audioSyncUtils.test.js backend/tests/playback_proxy_and_webaudio_0ms.test.js backend/tests/video_clip_mute_no_leak.test.js` + Playwright playback test with Ad clip & Custom BGM.

#### P0-FE-9. Cross-Episode Overwrite Races, Duplicate Context Providers & Resource Leaks
- **Location:**
  - `frontend/src/context/ModalContext.jsx:233-237`, `frontend/src/context/WorkspaceContext.jsx:72-84, 145-149`
  - `frontend/src/hooks/useSeriesManager.js:550, 1673, 1804, 1836, 1898`
  - `frontend/src/hooks/useScriptWorkflow.js:333, 428`, `frontend/src/hooks/useWorkspaceMedia.js:232-256`, `frontend/src/hooks/useVideoRender.js:208, 570, 675`
  - `frontend/src/services/stepProgressStream.js:101-103, 189`
  - `frontend/src/components/media/ScriptReviewTab.jsx:27-74`, `frontend/src/components/player/SponsorOverlay.jsx:345-395`, `frontend/src/components/download/DownloadPage.jsx:142, 171-195`, `frontend/src/components/timeline/TimelineToolbar.jsx:79-90`
- **Verified Root Cause:**
  - `ModalProvider`/`WorkspaceProvider` always execute `useModalState()`/`useStudioWorkspaceState()` even when `value` is provided → duplicate `popstate` listeners & double `localStorage` parse.
  - `useSeriesManager.js:550` reads `ep.video.videoUrl` without optional chaining when `ep.video` can be `null`; lines `1673/1836/1898` call `saveSeriesList` inside state updaters.
  - `useScriptWorkflow`, `useWorkspaceMedia`, and `useVideoRender` lack active-episode guards/abort signals on async completion → switching episodes mid-operation overwrites the new episode's state (`useVideoRender.js:570` also leaks `progressTimer` on unmount).
  - `stepProgressStream.js:101-103` never clears `eventSource` when `CLOSED`, permanently blocking SSE reconnects; `SponsorOverlay.jsx:345-395` mounts **two** `<video>` tags simultaneously when chroma-key is off; `DebouncedScriptTextarea` (`ScriptReviewTab.jsx:27-74`) does not clear its 350ms timer on unmount; `DownloadPage.jsx:171-195` re-runs 3 API calls on every keystroke in `customBinaryPath`.
- **Proposed Minimal Fix:** Guard fallback provider hook invocation; add `ep.video?.videoUrl`; track `activeEpisodeKeyRef` before applying async script/media/render results + cleanup timers/listeners on unmount; null closed `EventSource`; render single `<video>` in `SponsorOverlay`; decouple `DownloadPage` mount effect from `customBinaryPath`.
- **How to Verify:** `npm --prefix frontend run build` + `npm run check:all` + manual/Playwright episode-switch during active fetch.

---

### Backend P0

#### P0-BE-1. Missing `await` in `POST /api/generate-audio` → Unhandled Promise Rejection & Hung Socket
- **Location:** `backend/routes/audio/ttsGenerateRoutes.js:282-295`
- **Verified Root Cause:** Express 4 (`^4.21.2`) does not catch rejected promises returned from async route handlers. Lines `283`, `286`, and `289` return `handleSkippedNonSpeechSegment(...)`, `handleSingleSegmentTts(...)`, and `handleBatchSegmentsTts(...)` **without `await`** inside `try/catch`, so any thrown error bypasses `handleTtsRouteError`, triggers `process.on("unhandledRejection")`, and leaves the client socket hanging forever (`socket.setTimeout(0)`).
- **Proposed Minimal Fix:** Add `await` before all three delegated `return await handle...(...)` calls.
- **How to Verify:** Unit test triggering an error inside `handleSingleSegmentTts`/`handleBatchSegmentsTts` asserting HTTP error JSON returns promptly with 0 `unhandledRejection` events.

#### P0-BE-2. Malformed `Range: bytes=500-100` (`end < start`) Crashes `mediaStream` Handler
- **Location:** `backend/middleware/mediaStream.js:62, 197-230`
- **Verified Root Cause:** Async route handler lacks outer `try/catch` and never checks `clampedEnd < start`. When `end < start`, `chunksize <= 0` and `fs.createReadStream(filePath, { start, end: clampedEnd })` synchronously throws `ERR_OUT_OF_RANGE` after writing `206` headers → unhandled rejection & hung socket.
- **Proposed Minimal Fix:** Guard `if (clampedEnd < start) { res.setHeader("Content-Range", \`bytes */${fileSize}\`); return res.status(416).end(); }` before `writeHead`, and wrap handler in `try/catch (err) { next(err); }`.
- **How to Verify:** Add test in `backend/tests/media_stream_segment_cache.test.js` sending `Range: bytes=500-100` and asserting HTTP `416` with zero unhandled rejections.

#### P0-BE-3. `applyScopedVideoEditSettings` Writes Only Manifest Stubs (`isSummary: true`) → Edits Silently Revert
- **Location:** `backend/services/episode/episodeVideoSettings.js:87, 203-217`, `backend/services/episode/episodeStorageAsync.js:73, 186`, `backend/services/episode/episodeLocking.js:29-31`
- **Verified Root Cause:** `readSeriesManifestAsync` returns summary stubs (`isSummary: true`). `saveSeriesMetadataAsync` skips writing `episode-data.json` whenever `ep.isSummary === true`. Next read merges stale `episode-data.json` (`EPISODE_SIDECAR_OVERRIDE_KEYS` includes `videoEditSettings` & `renderedVideo`) over the manifest, reverting edits and resurrecting invalidated renders.
- **Proposed Minimal Fix:** Load full target episode(s) via `readEpisodeFromManifestAsync` (with `skipDiskHydration: true`) and write via `saveEpisodeDataAndManifestAsync` (for `'episode'` scope) or patch each affected `episode-data.json` (for `'folder'`/`'global'` scope).
- **How to Verify:** Add test in `backend/tests/phase3_split_storage.test.js` updating `videoEditSettings` (episode & folder scope), then calling `readEpisodeMetadataAsync` and asserting updated settings persist and `renderedVideo` stays invalidated.

#### P0-BE-4. `persistEpisodeScriptData` Wipes Other Episodes' Speakers From `series-data.json`
- **Location:** `backend/services/episode/episodeScriptPersist.js:390, 424-426`, `backend/services/episode/episodeStorageAsync.js:150-156`
- **Verified Root Cause:** `readSeriesManifestAsync` omits `series-data.json`, so `freshSeries.seriesSpeakerMap` is `undefined`. `mergeVerifiedSeriesSpeakers` builds a fresh `{}` with only the current episode's speakers, and `ensureSplitStorageAsync` (`151`) overwrites `series-data.json` wiping all prior episodes' speaker identities.
- **Proposed Minimal Fix:** Read existing `series-data.json` (`seriesSpeakerMap`) before calling `mergeVerifiedSeriesSpeakers`.
- **How to Verify:** Regression test saving EP1 speakers → persisting EP2 script → asserting `series-data.json` retains BOTH EP1 and EP2 speakers.

#### P0-BE-5. Broken Framing Endpoints (`ep.segments`), Wrong `resolveMediaFile` Scope Type & Unlocked RMW
- **Location:** `backend/routes/videoRoutes.js:1036-1190`, `backend/routes/scriptRoutes.js:957, 1329, 1339, 1342`, `backend/utils/pathUtils.js:250`
- **Verified Root Cause:**
  1. `videoRoutes.js:1052, 1086` read `ep.segments` instead of `ep.scriptData?.segments` → `/api/analyze-framing` always returns 0 segments and `/api/update-segment-crop` returns HTTP 404.
  2. `videoRoutes.js:1047` & `scriptRoutes.js:957, 1329, 1339, 1342` pass string `seriesId` instead of `{ seriesId, episodeId }` to `resolveMediaFile` (`pathUtils.js:250` checks `scope?.seriesId`), disabling cross-series isolation.
  3. `videoRoutes.js:1036-1190` calls sync `getSeriesMetadata` + `saveSeriesMetadata` without `withSeriesMetadataLock` across an async Python call.
- **Proposed Minimal Fix:** Read/write `ep.scriptData.segments` via `withSeriesMetadataLock` + `updateEpisodeMetadataAsync`; pass `{ seriesId, episodeId }` to every `resolveMediaFile` call.
- **How to Verify:** Unit test against split episode fixture exercising `/api/update-segment-crop`, `/api/update-framing-keyframes`, and verifying `resolveMediaFile(..., { seriesId })` isolation.

#### P0-BE-6. Stale-Snapshot Overwrites During Background Master Sync & Repair Broken
- **Location:** `backend/routes/audio/ttsBatchPersistence.js:144-158, 223-231`; `backend/services/repairBrokenService.js:497, 522, 1124, 1387`
- **Verified Root Cause:** Both capture a segment array snapshot before long async work (10–120s FFmpeg/Gemini), then write the entire snapshot back over `ep.scriptData.segments`, clobbering concurrent user edits (`audioStartSec`, `muted`, `khmerText`, `speed`).
- **Proposed Minimal Fix:** In background master sync (`ttsBatchPersistence.js`), persist ONLY episode-level master fields (`fullAudioUrl`, `fullAudioPath`, `hasAudio`, `masterAudioSignature`). In `repairBrokenService.js`, merge only the specific repaired segment IDs/fields onto freshly read `ep.scriptData.segments` inside the lock.
- **How to Verify:** Regression test simulating a user edit to seg #5 while repair/master-sync is running on seg #1 → assert seg #5's edit survives.

#### P0-BE-7. FFmpeg `stderr` Pipe Deadlock on Windows & Intermediate `.tmp_sync_batch_*.wav` Leak
- **Location:** `backend/services/segmentSpeedService.js:55-61`; `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js:533, 605, 679, 1918-1926, 1990-1996`
- **Verified Root Cause:** All 4 `spawn(FFMPEG_PATH, ...)` sites use default piped `stdout`/`stderr` without draining them — on Windows, once FFmpeg fills the pipe buffer (4–64 KB), FFmpeg deadlocks permanently. Also `createSynchronizedNarrationAudio` fails to unlink intermediate `.tmp_sync_batch_*.wav` files when a subsequent batch fails.
- **Proposed Minimal Fix:** Pass `stdio: ['ignore', 'ignore', 'pipe']`, attach a bounded tail `stderr.on('data', ...)` consumer (and call `registerProcess`), and wrap multi-batch sync in `try/finally` to unlink intermediate chunk files.
- **How to Verify:** Run `backend/tests/segment_speed_instant.test.js` and `backend/tests/auto_fit_two_stage_voice1.test.js` + test verifying stderr draining & temp cleanup on failure.

#### P0-BE-8. Global Chunk Cache Wipe on Single-Episode Reset, Stale `seriesListCache` & Race Conditions
- **Location:**
  - `backend/services/episode/episodeCrud.js:371-374` (`resetEpisodeState` deletes ALL `uploads/cache/chunks/chunk_*.json` globally across all series!)
  - `backend/services/seriesListCache.js:48, 116-197` + `backend/services/episode/episodeStorage.js:174-199` (sync `saveSeriesMetadata` never invalidates `seriesListCache` + `inFlightBuild` race without generation counter)
  - `backend/routes/audio/audioWaveformAndSyncRoutes.js:281-286` (`activeSyncJobs` keyed by path only, returning stale master audio for new fingerprint)
  - `backend/routes/seriesRoutes.js:603-659` (unlocked `waveform-peaks.json` RMW + deterministic temp path collision)
  - `backend/services/batchExportService.js:949`, `autoSplitExportRunner.js:236`, `proxyPreviewService.js:161-163` (Windows `renameSync` without `EPERM`/`EBUSY` copy+unlink fallback; `proxyPreviewService.js:96-98, 167, 322` drops `settings` on stem check)
- **Proposed Minimal Fix:** Filter chunk cache deletion by `seriesId`/`episodeId`; call `invalidateSeriesListCache` from `saveSeriesMetadata` + add monotonic `generation` guard; track fingerprint in `activeSyncJobs`; add lock + random temp suffix on `waveform-peaks.json`; add shared `safeRenameOrCopy` helper.
- **How to Verify:** Add focused offline unit tests for each invariant + run `npm run check:all`.

#### P0-BE-9. Process/Temp Leaks & Uncommitted `stage6_generateModeSpecificScript.js` Hardening + Failing Tests
- **Location:**
  - `backend/services/ttsService.js:2821-2840` (`POST /api/tts/kill` sets flag only; no `AbortController`)
  - `backend/routes/videoRoutes.js:349, 424-438, 472` (temp logo file leaked on early `EXPORT_REVIEW_NEEDED` return)
  - Unregistered spawns missing `registerProcess()`: `ffmpegService.js:1083, 1382`, `stage4_analyzeDialogueAudio.js:78, 659, 819`, `segmentSpeedService.js:55`, `smartReframeService.js:176`, `episodeGenderRescan.js:224`, `mp4Faststart.js:48`
  - Uncommitted `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js:621, 1155, 1180, 1228-1239, 1664` (non-abortable 2–10s sleeps ignoring `signal`; non-atomic `writeFileSync` checkpoint under concurrency=4; unflagged trailing waves after early break)
  - Pre-existing/uncommitted test failures: `stage6_translation_fallback_and_tts_guard.test.js:611` (`actual: 'កុំបារម្ភអី ខ្ញុំដឹងហើយ!'` vs `expected: 'ខ្ញុំដឹងហើយ!'`), `voice_switch_fast_path.test.js:118`, `timeline_step_d_real_app_acceptance.test.js`
- **Proposed Minimal Fix:** Wire `AbortController` into `activeTtsJobs`; move `tempLogoFile` cleanup `try/finally` above line `349`; call `registerProcess` on child spawns; use abort-aware `sleepWithAbort` + atomic checkpoint write in Stage 6; align the 3 failing test suites cleanly.
- **How to Verify:** Run `node --test backend/tests/stage6_translation_fallback_and_tts_guard.test.js backend/tests/voice_switch_fast_path.test.js backend/tests/timeline_step_d_real_app_acceptance.test.js`.

---

## P1 — 0ms / Smooth Playback, API Speedups & UI Responsiveness

### Backend P1 (API & Disk Latency)

#### P1-BE-1. Fix `{ skipHydration: true }` Option-Name Bug + Eliminate Full-Series Rewrites on Hot Single-Episode Endpoints
- **Location:**
  - `backend/services/episode/episodeStorageAsync.js:79` (checks `options.skipDiskHydration !== true`, silently ignoring `{ skipHydration: true }`!)
  - `backend/services/sourceProxyService.js:63` (passes `{ skipHydration: true }` → runs full sync hydration on every playback proxy check)
  - `backend/routes/audio/audioWaveformAndSyncRoutes.js:173, 188, 289, 318` (passes `{ skipHydration: true }` AND calls full-series `updateSeriesMetadataAsync` **twice** per `/api/sync-audio` — 9–11s lock hold on 28-ep series!)
  - `backend/routes/audio/audioSegmentSpeedRoutes.js:151, 307, 389`, `audioAutoFitPersistence.js:95, 226`, `ttsGenerateRoutes.js:45, 162` (`GET /api/tts/progress` sync-reads full `series.json`!), `proxyPreviewService.js:96, 209, 211` (sync `getSeriesMetadata` for 1 episode)
- **Measured Impact:** Same migration in `episodeTimelineOps.js` cut latency from **~9–11s → 43–109ms** (~100× speedup).
- **Proposed Minimal Fix:** Accept `options.skipDiskHydration === true || options.skipHydration === true` in `episodeStorageAsync.js:79`; migrate `audioWaveformAndSyncRoutes.js`, `audioSegmentSpeedRoutes.js`, `ttsGenerateRoutes.js`, and `proxyPreviewService.js` to single-episode `readEpisodeMetadataAsync`/`updateEpisodeMetadataAsync` (`skipDiskHydration: true`) and deduplicate the double persist in `/api/sync-audio`.
- **How to Verify:** Benchmark `POST /api/sync-audio`, `GET /api/tts/progress`, `GET /source-proxy`, and segment speed change on a 28-episode series (target `< 120ms`).

#### P1-BE-2. Fix 0%-Hit Episode ETag Cache & Double Sync Audio Verification on `GET /api/series/:seriesId/episodes/:episodeId`
- **Location:** `backend/routes/seriesRoutes.js:566-581`, `backend/services/episode/episodeAudioRelink.js:102-129, 444-479, 532-601`
- **Verified Root Cause:** `episodeEtags` (`WeakMap`) gets a fresh parsed object every request → **0% hit rate** → double `JSON.stringify(episode)` on every episode load. Every load also runs synchronous `readdirSync` + `readFileSync`/`JSON.parse` on all segment sidecars, calls `verifySegmentAudioRefsOnDisk` (`statSync`) **twice** (`566` & `591`), and if any segment relinks, `buildSharedCacheIndex()` synchronously reads/parses **every `tts_*.json` in global `uploads/cache`**.
- **Proposed Minimal Fix:** Compute ETag directly from `stat(episode-data.json)` + `stat(series.json)` before JSON parsing (returning `304` on match); skip second `verifySegmentAudioRefsOnDisk` when `hydratedCount === 0`; memoize/debounce `buildSharedCacheIndex` by cache dir `mtimeMs`.
- **How to Verify:** Repeat `GET /api/series/:id/episodes/:epId` with `If-None-Match` → assert `304 Not Modified` in `< 10ms` and cold load drops >50%.

#### P1-BE-3. Cache Parent Directory 8.3 Short Path in `getSafeCliPath` (Eliminate 300–800ms `powershell.exe` Spawns)
- **Location:** `backend/services/ffmpeg/ffmpegProbeAndFrames.js:133-184`
- **Verified Root Cause:** For series with Khmer folder names, every distinct ASCII filename (`seg_1_xxxx.mp3`) misses `safeCliPathCache` and spawns synchronous `execFileSync("powershell.exe", ...)` (~300–800ms each × 200 segments = 60–160s freeze!).
- **Proposed Minimal Fix:** Add `dirShortPathCache` keyed by `path.dirname(targetPath)`; when `path.basename(targetPath)` is ASCII, resolve/cache directory short path once and `path.join(shortDir, basename)`.
- **How to Verify:** Benchmark 200 Khmer-folder segment paths: 1 PowerShell call total instead of 200 (`< 1s` vs `60s+`).

#### P1-BE-4. Replace Event-Loop-Blocking `fs.copyFileSync` & Runtime `spawnSync`/`execSync` + Fast Source-Proxy Hash
- **Location:**
  - `fs.copyFileSync` on multi-hundred-MB MP4s: `videoRoutes.js:517, 881`, `batchExportService.js:1010, 1200`, `autoSplitExportRunner.js:120`, `systemRoutes.js:556, 699, 765`
  - Runtime sync subprocesses / thread sleep: `ffmpegProbeAndFrames.js:78, 100, 947`, `audioClassifierService.js:266`, `ttsService.js:904`, `episodeSeriesRename.js:109` (`Atomics.wait`)
  - Full-file SHA-256 on first proxy check: `sourceProxyService.js:92-106`
  - Redundant sync SHA-256 reads in TTS provenance: `ttsService.js:400-403, 556`
- **Proposed Minimal Fix:** Convert `copyFileSync` → `await fs.promises.copyFile`; convert runtime `spawnSync`/`execSync` → async; replace `sourceProxyService` full-file hash with `size + mtimeMs + first/last 64KB` fingerprint; add bounded `(path, mtimeMs, size) → sha256` cache in `ttsService.js`.
- **How to Verify:** Run `npm run check:all` + verify video streaming responds `< 50ms` concurrently while an export copies to Downloads.

#### P1-BE-5. HTTP `304 Not Modified` in `mediaStream.js`, Stop Cache-Busting Immutable Segment URLs & Fix Body Parser Scope
- **Location:** `backend/middleware/mediaStream.js:122-146, 186-195`; `backend/routes/audio/ttsSingleSegmentHandler.js:200`; `backend/server.js:65-68, 84`
- **Verified Root Cause:** `mediaStream.js` sends `ETag` without handling `If-None-Match` (`304`); `ttsSingleSegmentHandler.js:200` appends `?t=${Date.now()}` to content-hashed immutable segment MP3 URLs; `server.js:66` mounts 50MB parser on ALL `/api` routes and `server.js:84` forces HTTP 500 on 400/413 errors.
- **Proposed Minimal Fix:** Return `304` on matching `If-None-Match` (non-Range requests) in `mediaStream.js` (**KEEP `Cache-Control: no-store` on video/large WAV!**); drop `?t=` on content-hashed immutable filenames; narrow 50MB parser scope and honor `err.status || 500`.
- **How to Verify:** Run `backend/tests/media_stream_segment_cache.test.js` + new `304` assertion.

---

### Frontend P1 (Smooth 60fps Playback, Re-render Elimination & Bundle Split)

#### P1-FE-1. Eliminate Per-32ms `O(N log N)` / `O(N²)` Audio-Sync Recomputation & Dead Crossfade Loop
- **Location:** `frontend/src/components/player/usePlayerAudioSync.js:1208-1228, 1298-1428, 1750-1751, 1848, 1883-1884`; `frontend/src/utils/audioSyncUtils.js:701-729`; `frontend/src/utils/webAudioScheduler.js:1443`
- **Verified Root Cause:** Every 32ms during playback, `syncLoop` runs `getLiveSpeedPreviewSegments(N)` + `getSegmentPlaybackEnginePlan(N)` **twice**, rebuilds `buildNextSpokenSegmentStartMap(allSegments)` (`O(N log N)` sort + `O(N²)` nested scan + `new Map()`) **twice**, and computes `computeOverlapCrossfadePlan` only to discard it (`void rawCrossfadeVol;` at line `1428`). On 300–500+ segment episodes, this causes GC pauses & audio jitter.
- **Proposed Minimal Fix:** Memoize `liveSpeedSegments`, `playbackPlan`, and `nextSpokenStartMap` via `useMemo` keyed on `[scriptData?.segments, voiceSettings]`; pass the prebuilt map into `webAudioScheduler`; delete the discarded crossfade calculation at lines `1298-1428`.
- **How to Verify:** `node --test frontend/src/utils/audioSyncUtils.test.js backend/tests/playback_proxy_and_webaudio_0ms.test.js` + Chrome DevTools Performance trace verifying `< 1ms` per audio sync tick on a 300-segment episode.

#### P1-FE-2. Eliminate Playback Stutter Sources: `SponsorOverlay` 60fps CPU Readback, Unclamped Clean BGM Canvas & Forced Reflows
- **Location:**
  - `frontend/src/components/player/SponsorOverlay.jsx:116-196` (runs permanent 60fps RAF **even while paused** + `ctx.getImageData` ~8 MB/frame CPU readback!)
  - `frontend/src/components/timeline/TimelineTracksCanvas.jsx:124-137, 273, 1044-1051, 2207, 2219` (unclamped `totalDuration * pps` Clean BGM `<canvas>` exceeds Chromium's 32,767px texture limit; per-clip `getBoundingClientRect()` + `new ResizeObserver` + `window resize` listener on every virtualized clip mount; `setVideoSeeking`/`setSeekVersion` 2× full-timeline re-renders per cut jump; filmstrip `<img>` unmount/remount on Play/Pause)
  - `frontend/src/components/player/VideoPlayerPreview.jsx:723-768` + `frontend/src/hooks/useSourceProxy.js:77` (re-renders entire player + 7 overlays on every subtitle tick; fresh object from `useSourceProxy` breaks `React.memo(VideoPlayerPreview)`)
- **Proposed Minimal Fix:**
  1. Only run `SponsorOverlay` RAF while `isPlaying && isTimeVisible` (draw once on seek/pause), and downsample chroma-key canvas (e.g., max 480px wide) or skip `getImageData` when chroma key is off.
  2. Virtualize `MemoCleanBgmWaveform` to viewport width (`visibleRange` window only) and replace per-clip `ResizeObserver`+`resize` listeners with one shared container observer.
  3. Memoize `useSourceProxy.js:77` return object with `useMemo`; isolate `LiveSubtitleOverlay` via `subscribePlayhead` so `VideoPlayerPreview` does not re-render on subtitle transitions; keep filmstrip `<img>` mounted across Play/Pause.
- **How to Verify:** Playwright 60fps playback benchmark (`droppedVideoFrames`, frame time, 0 waiting/stalls) on long episode with Clean BGM zoomed to 3× and Sponsor overlay enabled.

#### P1-FE-3. Share Single SSE `/api/jobs/stream` Connection & Stop Mounting Closed Heavy Modals
- **Location:** `frontend/src/App.jsx:1280, 1736-1795`; `frontend/src/services/stepProgressStream.js:54`; `frontend/src/components/dashboard/JobDashboardModal.jsx:25`; `frontend/src/components/dashboard/gemini-route/useGeminiRouteController.js:57`
- **Verified Root Cause:** Two simultaneous permanent `EventSource('/api/jobs/stream')` connections consume 2 of Chromium's 6 HTTP/1.1 localhost sockets (starving video range & TTS audio fetches). Also all 4 heavy modals stay mounted while closed, and `React.memo` does not stop `useSharedJobQueue()` Context re-renders from running inside closed `GeminiRouteModal` and `JobDashboardModal` on every SSE job event.
- **Proposed Minimal Fix:** Share one singleton `EventSource('/api/jobs/stream')` subscriber hub between `useJobQueue` and `stepProgressStream`; conditionally render closed modals (`showJobDashboard && ...`, `showBatchExportStudioModal && ...`, `showGeminiQuotaModal && ...`; extract only lightweight sync hook if `GeminiRouteModal` needs background state).
- **How to Verify:** Chrome DevTools Network panel confirms max 1 `/api/jobs/stream` socket; React DevTools confirms 0 renders of closed modals on SSE updates.

#### P1-FE-4. Code-Split the 1.94 MB Monolithic Frontend Bundle & Eliminate Mount/Switch API Waterfalls
- **Location:** `frontend/vite.config.js:84-135`, `frontend/src/App.jsx:5-16, 118, 460, 488, 516`, `frontend/src/hooks/useSeriesManager.js:620-628, 1103, 1115-1196`, `frontend/src/components/media/ScriptReviewTab.jsx:480-499`
- **Verified Root Cause:** Single `1.94 MB` chunk loads all modals & routes synchronously on startup. Mount & series switch run 3-step sequential blocking waterfalls + duplicate `GET /api/series?summary=1` + duplicate `applyEpisodeToWorkspace` calls; every episode switch re-fetches `/api/jobs?filter=active` despite `JobQueueContext` already having live jobs.
- **Proposed Minimal Fix:** `React.lazy` + `Suspense` for `HomeDashboard`, `DownloadPage`, and the 4 heavy modals + `manualChunks` (`vendor-react`, `vendor-icons`) in `vite.config.js`; parallelize independent mount/switch fetches, add `AbortSignal` to `fetchEpisode` on series-switch, and read active jobs from `useSharedJobQueue()` in `ScriptReviewTab`.
- **How to Verify:** `npm --prefix frontend run build` shows main entry chunk `< 600 kB` (0 chunk-size warnings) + DevTools Network shows parallel boot/switch with zero duplicate `/api/series?summary=1` or `/api/jobs` calls.

---

## P2 — Unused Variables, Dead Code & Lint Cleanup

> **Karpathy Rule Reminder:** Clean ONLY verified zero-caller dead files/code and unused imports/vars — do NOT refactor complex working functions just to satisfy `complexity` / `max-lines` warnings.

### P2-1. Delete Verified 0-Caller Orphan Files (Safe Immediate Prune)
- `frontend/src/components/dashboard/TelegramSmartExportPanel.jsx` (0 bytes, 0 references)
- `backend/services/telegramExportService.js` (0 bytes, 0 references)
- `frontend/src/components/{layout,media,player,timeline,voice}/index.js` & `frontend/src/services/api/index.js` (6 unused barrel files — 0 importers; `services/api/index.js` is shadowed by `services/api.js`)
- `backend/scripts/run_demucs_benchmarks.py` (0 references anywhere)
- **Verify:** `git grep` confirms 0 hits; `npm run check:all` passes.

### P2-2. Consolidate or Resolve Test-Only / Stray Files (Needs Quick User Decision)
- **`backend/test/series_deletion_ghost.test.js`** (singular `backend/test/` — skipped by `npm test`, hardcodes real `uploads/projects/ss1`/`ss2`): either rewrite to use `os.tmpdir()` and move to `backend/tests/`, or delete if superseded by existing deletion tests.
- **`backend/services/senseVoiceService.js` (182 lines) + `backend/workers/sensevoice_worker.py`** (0 production callers; Stage 4 runs duplicate `runSenseVoiceWorker` → `sense_voice_worker.py`): either delete the duplicate or wire Stage 4 to use `senseVoiceService.js` (which already includes `registerProcess()`).
- **`frontend/src/utils/batchSrtMerge.js` (454 lines)** & **`backend/services/pipeline/episodePipelineOrchestrator.js` (397 lines)**: 0 production callers (only referenced by 1 test each). Keep or remove alongside their respective legacy tests.
- **`backend/package.json:23` (`node-edge-tts`)** & `backend/services/ttsService.js:785, 917`: imported only for truthiness check, never invoked — safe to remove unused package.

### P2-3. Clean Unused Props, Dead Helpers & Non-Test `no-unused-vars` Warnings
- **Frontend (`131` non-test `no-unused-vars`):**
  - `frontend/src/hooks/useProjectPersistence.js:8-38` + `App.jsx:879-915`: prune 29 dead props (only `voiceSettings` is used).
  - `frontend/src/App.jsx:139-159` (11 unused logo imports) + `App.jsx:621` (`audioProgressTimerRef` always undefined) + `App.jsx:870-875` (5 unused props passed to `useClipOperations`).
  - `frontend/src/utils/audioSyncUtils.js:782-784` (identical ternary branches); `jobsApi.js:23` duplicate `getJobStatus`; remaining unused imports/params across components/hooks.
- **Backend (`95` non-test `no-unused-vars`):**
  - Unused imports/vars in `services/geminiService.js` (9), `services/pipeline/stages/stage6PromptAndConsistency.js` (10), `services/pipeline/stages/stage3_extractChineseSubtitles.js` (7), `routes/systemRoutes.js` (5), `routes/scriptRoutes.js` (3), `services/pipeline/stages/stage4_analyzeDialogueAudio.js` (4), `services/batchExportService.js` (2 + redundant `|| null ||` at line `719`), etc.
- **Verify:** `npm --prefix frontend run lint` & `npm --prefix backend run lint` report **0 `no-unused-vars` warnings** in non-test code + `npm run check:all` passes.

---

## P3 — `.agent/` & `.agents/` Cleanup, Deduplication & Sync

### P3-1. Deduplicate 43.24 MB (1,810 Files) Identical Tracked Skills
- **Location:** `.agent/skills/` (1,810 files, `43,244,615 B`, git-tracked) vs `.agents/skills/` (1,810 files, `43,244,615 B`, git-tracked) — **0 byte differences**.
- **Verified Root Cause:** All 8 skills (`animated-component-libraries`, `frontend-design`, `impeccable`, `karpathy-guidelines`, `motion-framer`, `superpowers`, `taste-skill`, `ui-ux-pro-max`) are committed twice, doubling repo metadata & search/grep overhead.
- **Proposed Minimal Fix:** Keep `.agent/skills/` as canonical (Antigravity loads workspace skills from `.agent/skills/`). Remove `.agents/skills/` from git (or if Copilot/Codex CLI requires `.agents/skills/`, keep one copy untracked via `.gitignore` or NTFS junction instead of double-tracking 1,810 files in git).
- **How to Verify:** `git ls-files .agents/skills` = 0; Antigravity skill discovery still resolves all 8 workspace skills.

### P3-2. Compact Bloated `.agents/STATE.md` (528 KB / 3,404 Lines) & Archive Old Nov 2026 Reports
- **Location:**
  - `.agents/STATE.md` (**540,725 B / 3,404 lines**, with duplicate `## Active Environment` & `## Next Steps` sections at bottom)
  - 14 stale Nov 2026 audit/report `.md` files in `.agents/` (~140 KB total: `BC1-FIX-FINAL-REPORT.md`, `BENCHMARK-RESULTS.md`, `BUG-ROOT-CAUSE.md`, `CURRENT-TASK-STATUS.md`, `DEAD-CODE-MANIFEST.md`, `FIX-LOG.md`, `FULL-AUDIT.md`, `FULL-FIX-PLAN.md`, `IMPLEMENTATION-STATUS.md`, `KHMER-TRANSLATION-REGRESSION-AUDIT.md`, `REGRESSION-REPORT.md`, `STAGE3-OCR-DEEP-AUDIT.md`, `TIMELINE-DESIGN.md`, `UI-AUDIT.md`)
  - `.agents/ui-audit/` (**50 git-tracked PNG screenshots = 3.73 MB** from 2026-11-18)
  - Stray untracked root log `runner-test.log` (56 KB)
- **Proposed Minimal Fix:**
  1. Move historical entries (`< 2026-12-08`) out of `.agents/STATE.md` into `.agents/archive/STATE_ARCHIVE_2026_11_12.md`, keeping `.agents/STATE.md` lean (< 150 lines / ~6 KB, latest 3–5 sessions, single `Active Environment` & `Next Steps`).
  2. Move the 14 historical `.md` reports into `.agents/archive/` (or delete if no longer needed); untrack/remove `.agents/ui-audit/` screenshots (`3.73 MB`) and delete local `runner-test.log`.
  3. Keep `.agents/agents/*.md` (10 custom specialist agent definitions — actively used!).
- **How to Verify:** `.agents/STATE.md` < 10 KB; `.agents/` root contains only `STATE.md`, `AUDIT_PLAN.md`, `agents/`, and `archive/`.

### P3-3. Reconcile 3 Conflicting MCP Configuration Files
- **Location:** `.agent/mcp_config.json` (tracked: `context7` + `playwright`), `.mcp.json` (untracked root duplicate), `.vscode/mcp.json` (tracked, locally emptied to `{"servers": {}}`)
- **Verified Root Cause:** Three separate MCP configs drifted out of sync.
- **Proposed Minimal Fix:** Restore `.vscode/mcp.json` (or confirm whether Nha intentionally cleared it for VS Code/Copilot), remove untracked duplicate `.mcp.json` (or add to `.gitignore` if Claude Code needs it locally), and keep `.agent/mcp_config.json` clean.
- **How to Verify:** `git status --short` has no accidental untracked/emptied MCP config drift.

---

## Recommended Phase 2 Execution Order (Safe Small Batches — Wait for Approval)

1. **Batch 1 — Critical P0 Crashes & Silent Drops (Zero Architecture Risk):**
   - `P0-FE-1` (`useClipOperations.js` `selectedSegmentId`), `P0-FE-2` (`singleEpisodeRunners.js:910`), `P0-FE-3` (`renderVideoApi` 6 dropped fields), `P0-FE-4` (`generateAudioApi` signal + `generateScriptApi` `ocrOnly`), `P0-BE-1` (`ttsGenerateRoutes.js` missing `await`), `P0-BE-2` (`mediaStream.js` `end < start` 416 guard), plus enable `no-undef: "error"` in `frontend/.oxlintrc.json`.
   - *Test:* `npm run check:all` + new unit tests.
2. **Batch 2 — Backend Data Integrity & Process Safety (P0-BE-3..9):**
   - Split-storage fixes (`episodeVideoSettings.js`, `episodeScriptPersist.js`), framing endpoints + `resolveMediaFile` scope (`videoRoutes.js`, `scriptRoutes.js`), stale-snapshot overwrite guards, FFmpeg stderr pipe drain (`segmentSpeedService.js`, `ffmpegAudioMixAndDucking.js`), `seriesListCache` invalidation, Stage 6 uncommitted hardening & 3 failing test fixes.
   - *Test:* `npm run check:all` + all Stage 6 / voice-switch / split-storage tests.
3. **Batch 3 — Frontend P0 State, Memo, Shortcuts & Playback Sync Bugs (P0-FE-5..9):**
   - `DubbingRunnerContext` / `dubbingExecutionAdapter` fixes, `TimelineToolbar`/`TimelineTracksCanvas`/`MemoMediaLibrary` memo fixes, `useShortcuts` live playhead + route guard, `VideoPlayerPreview`/`usePlayerAudioSync` StrictMode/Ad-mute/Custom-BGM fixes, duplicate Context providers & episode-switch race guards.
   - *Test:* `npm run check:all` + `npm --prefix frontend run build` + Playwright Studio smoke test.
4. **Batch 4 — Backend 0ms Latency Speedups (P1-BE-1..5):**
   - `skipHydration`/`skipDiskHydration` + single-episode `updateEpisodeMetadataAsync` migration, `GET /episodes/:epId` stat-based `304` ETag, `getSafeCliPath` directory cache, async `copyFile` / subprocesses, fast source-proxy hash, `mediaStream.js` `304` & immutable URL fix.
   - *Test:* `npm run check:all` + real-series API timing benchmark.
5. **Batch 5 — Frontend 60fps Playback & Bundle Split (P1-FE-1..4):**
   - Memoize audio-sync maps + remove dead crossfade loop, fix `SponsorOverlay` RAF/CPU readback & virtualize Clean BGM canvas + single `ResizeObserver`, share single SSE `/api/jobs/stream` + unmount closed modals, `React.lazy` + `manualChunks` bundle split, parallelize mount/series-switch fetches.
   - *Test:* `npm --prefix frontend run build` (check chunk size) + Playwright 60fps playback + Network waterfall verification.
6. **Batch 6 — Dead Code / Lint Cleanup & `.agent/`+`.agents/` Sync (P2 + P3):**
   - Delete confirmed 0-caller orphan files, clean non-test `no-unused-vars`, deduplicate `.agents/skills/`, compact `.agents/STATE.md`, archive Nov 2026 reports, reconcile MCP configs.
   - *Test:* `npm run check:all` + `git diff --check`.

### Guardrails (DO NOT TOUCH Without Explicit Confirmation)
- **Keep `Cache-Control: no-store`** on video/large WAV streams in `backend/middleware/mediaStream.js:126-131` (prevents Chromium range cache-lock stalls).
- **Keep `useVideoPlayback.js` Zero-React `requestVideoFrameCallback` + `subscribePlayhead`** architecture (already prevents 5Hz root `App` re-renders).
- **Do NOT refactor large working functions** solely for `complexity` / `max-lines` lint warnings (risk of breaking subtle timeline/pipeline invariants).
- **Do NOT delete `frontend/src/utils/batchSrtMerge.js`, `senseVoiceService.js`, or `episodePipelineOrchestrator.js`** until Nha confirms whether to keep or retire them along with their tests.
