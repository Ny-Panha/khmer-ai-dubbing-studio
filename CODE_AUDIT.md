# White-Box Code Audit Report — `khmer-ai-dubbing-studio`

> **Phase 1 Audit Baseline (Read-Only Analysis — Zero Runtime Logic Altered)**
> - **Audit Date:** 2026-12-06
> - **Scope:** `backend/` (92 production JS/PY source files, excl. `tests/`, `uploads/`, `node_modules/`) and `frontend/src/` (117 production JS/JSX source files, excl. `*.test.*`)
> - **Tooling Configured:** [`sonar-project.properties`](sonar-project.properties), [`frontend/.oxlintrc.json`](frontend/.oxlintrc.json), [`backend/.oxlintrc.json`](backend/.oxlintrc.json), `npm run lint` / `lint:backend` / `lint:frontend`

---

## 1. Executive Summary & Static Analysis Baseline

### Codebase Health Snapshot
| Metric | Backend | Frontend (`src/`) | Total | Target (Quality Gate) |
|---|---:|---:|---:|---:|
| Production source files (`.js`/`.jsx`/`.py`) | 92 | 117 | **209** | Modular (`<= 300` lines/file) |
| Files exceeding **400 lines** (raw) | 43 | 51 | **94** (45%) | 0 |
| Files exceeding **1,000 lines** (raw) | 22 | 27 | **49** (23%) | 0 |
| Oxlint **Hard Errors** (`error`) | **4** | **0** | **4** | **0** |
| Oxlint **Warnings** (incl. tests) | 1,421 | 1,269 | **2,690** | Trending to 0 |
| Functions with Cyclomatic Complexity **`> 15`** (prod) | 348 | 394 | **742** | `<= 15` |
| Deep nesting violations (`max-depth > 4`, prod) | 380 | 159 | **539** | `<= 4` |
| Silent `catch` / `except: pass` blocks (prod) | 378 | 169 | **547** | 0 silent swallows |
| Silent `.catch(() => {})` / `.catch(() => null)` (prod) | 19 | 49 | **68** | Log or handle explicitly |
| Sync blocking calls (`fs.*Sync`/`execSync`/`spawnSync`) in request/service paths | 442 | — | **442** | Async I/O in hot paths |
| Security Hotspots (`CRITICAL` / `HIGH` / `MEDIUM` / `LOW`) | — | — | **4 / 7 / 6 / 4** | 0 Critical/High |

> **Note on Complexity Metrics:** Oxlint's `complexity` rule enforces **Cyclomatic Complexity `<= 15`** alongside `max-depth <= 4` (fast local feedback in `< 2.5s`). **SonarQube / SonarLint** (`sonar-project.properties`) additionally computes **Cognitive Complexity `<= 15`** (`javascript:S3776`), which penalizes nested control flow even more heavily. Functions scoring 140–684 cyclomatic complexity below will score similarly high under Sonar S3776.

### Oxlint Rule Breakdown (Baseline)
| Rule | Severity | Frontend (prod) | Backend (prod / test) | Notes |
|---|---|---:|---:|---|
| `eslint(no-dupe-keys)` | `error` | 0 | **1** / 0 | Real duplicate key `'duration'` in `geminiService.js:954,986` |
| `eslint(no-async-promise-executor)` | `error` | 0 | **3** / 0 | Real Promise-hang / unhandled rejection bugs |
| `react/rules-of-hooks` | `error` | 0 | — | Clean |
| `eslint(complexity)` (`max: 15`) | `warn` | 394 | 348 / 10 | Peak: `684` (BE), `418` (FE) |
| `eslint(max-depth)` (`max: 4`) | `warn` | 159 | 380 / 0 | Deeply nested `if`/`for`/`try` blocks |
| `eslint(max-lines)` (`max: 400`, code only) | `warn` | 44 | 35 / 0 | Excludes blank lines, comments & tests |
| `eslint(no-empty)` (`allowEmptyCatch: false`) | `warn` | 159 | 328 / 62 | Empty `catch` & `if` blocks |
| `eslint(no-unused-vars)` | `warn` | 193 | 93 / 140 | Dead locals, imports & unused catch vars |
| `react(refs)` | `warn` | 126 | — | Ref read/write during render (React 19 hazard) |
| `react-hooks(exhaustive-deps)` | `warn` | 73 | — | Stale closure risk (15 in `usePlayerAudioSync.js`) |
| `react(purity)` / `set-state-in-effect` / `immutability` | `warn` | 38 / 28 / 23 | — | Cascading renders & direct state mutation risks |
| `eslint(no-unsafe-optional-chaining)` | `warn` | 0 | **1** / 0 | `speakerIdentificationService.js:2208` |

### Top 10 Most Complex Functions (Measured via Oxlint `complexity`, Max = 15)
| Rank | File & Line | Function | Complexity | Over Limit |
|---:|---|---|---:|---:|
| 1 | `backend/services/pipeline/stages/stage3_extractChineseSubtitles.js:118` | `extractChineseSubtitles` | **684** | 45.6x |
| 2 | `backend/services/ttsService.js:1184` | `generateSingleSegmentAudio` | **448** | 29.9x |
| 3 | `frontend/src/components/dashboard/BatchEpisodeCard.jsx:42` | `BatchEpisodeCard` | **418** | 27.9x |
| 4 | `backend/routes/audioRoutes.js:856` | `POST /generate-audio` handler | **391** | 26.1x |
| 5 | `backend/services/pipeline/stages/stage6_generateModeSpecificScript.js:275` | `generateModeSpecificScript` | **379** | 25.3x |
| 6 | `frontend/src/components/voice/ExportSettingsPanel.jsx:10` | `ExportSettingsPanel` | **343** | 22.9x |
| 7 | `backend/services/pipeline/speakerIdentificationService.js:1574` | anonymous speaker resolution fn | **323** | 21.5x |
| 8 | `frontend/src/components/dashboard/route-runners/EpisodeTranslateProgressCard.jsx:10` | `EpisodeTranslateProgressCard` | **305** | 20.3x |
| 9 | `backend/services/ffmpegService.js:234` | `renderDubbedVideoWithDucking` executor | **305** | 20.3x |
| 10 | `backend/services/pipeline/stages/stage5_reconcileTimelineEvidence.js:155` | `reconcileTimelineEvidence` | **299** | 19.9x |

---

## 2. Section A — Top 10 Largest "God Files" & Proposed Module Splits

Every split below maps directly to actual functions/sections present in each file, targeting **`<= 250–300 lines/file`** with a backward-compatible facade/re-export so Phase 3 refactoring stays zero-regression.

| # | File | Total Lines | Non-Empty | Peak Complexity | Primary Responsibilities Currently Tangled |
|---:|---|---:|---:|---:|---|
| 1 | `frontend/src/components/dashboard/GeminiRouteModal.jsx` | **3,586** | 3,355 | 152 | Batch queue UI, series-scoped state, SRT import, Translate/TTS/Demucs/Repair/Run-All runners, kill handlers, export toolbar |
| 2 | `backend/services/episodeService.js` | **3,427** | 3,173 | 214 | Atomic JSON I/O, split-storage migration, disk hydration & sidecar relinking, sync locks, CRUD (rename/delete/reset), video-edit scoping, summary builders |
| 3 | `frontend/src/hooks/useAudioDubbing.js` | **3,382** | 3,117 | 143 | Voice catalog loading, speaker-wide voice/identity edits, clip speed/voice/delivery/text edits, split clip, batch TTS, single-clip regen, voice settings |
| 4 | `backend/routes/audioRoutes.js` | **3,093** | 2,904 | 391 | 15 HTTP routes spanning voice catalog, segment speed, TTS preview/progress/kill, 1,041-line `/generate-audio`, Demucs separation, master narration sync, Auto-Fit |
| 5 | `backend/services/ttsService.js` | **2,737** | 2,570 | 448 | Provenance/SHA-256 cache validation, Khmer phonetic cleaning, speed/rate math, Edge WS + Python + Google TTS providers, 1,048-line `generateSingleSegmentAudio`, batch orchestrator |
| 6 | `frontend/src/components/timeline/TimelineEditor.jsx` | **2,546** | 2,328 | 145 | Effective clip range math, drag/resize/scrub pointer engine, video-clip track moves, keyboard shortcuts, playhead/zoom/scroll persistence, JSX shell |
| 7 | `backend/services/pipeline/speakerIdentificationService.js` | **2,427** | 2,272 | 323 | FFmpeg/Python visual probe & montage builder, series cast registry matching, Gemini verification & focused recheck prompts, speaker cache I/O, series rescan |
| 8 | `frontend/src/components/media/DubbingModeTab.jsx` | **2,392** | 2,306 | 267 | Mode/genre selector, SRT/JSON import + overwrite modal, Demucs separation trigger/polling, Auto-Fit + 4-step controls, script prompt editor |
| 9 | `backend/services/pipeline/stages/stage3_extractChineseSubtitles.js` | **2,282** | 2,149 | 684 | SRT formatting/save, adaptive frame sampling scheduler, hybrid RapidOCR + Gemini Vision batching, text similarity/dedup, boundary binary search, gender vote resolver |
| 10 | `frontend/src/components/voice/ExportSettingsPanel.jsx` | **2,243** | 2,163 | 343 | Aspect ratio, subtitle styling, logo watermark, corner mask, green-screen sponsor overlay, CapCut-style video ads, anti-theft marquee, YouTube Safe Edit, export progress card |

*(Next 5 largest files — also Phase 3 candidates: **#11** `frontend/src/utils/projectStorage.js` **2,233** lines; **#12** `frontend/src/components/timeline/TimelineTracksCanvas.jsx` **2,185** lines; **#13** `frontend/src/components/player/usePlayerAudioSync.js` **1,973** lines; **#14** `backend/services/geminiService.js` **1,966** lines; **#15** `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js` **1,965** lines. Largest CSS files: `TimelineEditor.css` 1,567 lines, `HomeDashboard.css` 1,338 lines.)*

### Proposed Clean Module Splits (Top 10 + `usePlayerAudioSync.js`)

1. **`frontend/src/components/dashboard/GeminiRouteModal.jsx` (3,586 lines)**
   - `features/batch-queue/hooks/useSeriesScopedBatchState.js` — per-series selection, stage filters, notifications (L117–411)
   - `features/batch-queue/hooks/useBatchStageRunners.js` — `handleStartBatchTranslate`, `handleBatchGenerateTTS`, `handleBatchDemucsSeparation`, `handleRepairBrokenSegments`, `handleRunAll3Steps` (L1528–2516)
   - `features/batch-queue/hooks/useBatchKillAndImport.js` — kill handlers, episode retry, SRT/JSON batch import (L467–708, L1048–1155)
   - `features/batch-queue/components/BatchControlSidebar.jsx` — quick-select pills, master CTA, kill controls, aspect/export toolbar (L2665–3190)
   - `features/batch-queue/components/BatchQueueListPane.jsx` — queue header, active repair banner, episode cards list (L3195–3586)
   - `GeminiRouteModal.jsx` — thin modal shell & layout coordinator (~180 lines)

2. **`backend/services/episodeService.js` (3,427 lines)**
   - `services/episode/episodeStorageIO.js` — `atomicWriteJsonAsync/Sync`, `ensurePhase3Backup*`, split-storage read/write (`readSeriesManifestAsync`, `readEpisodeFromManifestAsync`, `saveEpisodeDataAndManifestAsync`) (L48–560)
   - `services/episode/episodeDiskHydration.js` — `applySafeDiskHydration`, `preserveSegmentAudioFromDisk`, sidecar hash lookup & shared TTS cache index (L201–306, L630–1151)
   - `services/episode/episodeSyncAndLocks.js` — `withSeriesMetadataLock`, `getSeriesMetadata`, `saveSeriesMetadata`, `persistEpisodeScriptData`, `syncSeriesMetadataSafely`, `persistEpisodeTimelineOperation` (L1152–2243)
   - `services/episode/episodeLifecycleService.js` — `createNewEpisode`, `renameSeries`, `deleteSeries`, `deleteEpisode`, `resetEpisodeState`, safe folder rename/remove helpers (L2255–2937)
   - `services/episode/episodeSettingsAndSummary.js` — `getInheritedVideoEditSettings`, `applyScopedVideoEditSettings`, `buildEpisodeSummary`, `buildSeriesSummary` (L2938–3392)
   - `episodeService.js` — thin barrel re-export preserving 100% existing imports (~60 lines)

3. **`frontend/src/hooks/useAudioDubbing.js` (3,382 lines)**
   - `features/dubbing/hooks/useSpeakerVoiceActions.js` — `loadVoices`, `handleUpdateSpeakerVoice`, `handleUpdateSpeakerIdentity`, `handleRescanCharacters` (L232–1028)
   - `features/dubbing/hooks/useSegmentSpeedAndVoice.js` — `handleUpdateSegmentSpeed`, `handleUpdateSegmentVoice`, `handleToggleDeliveryType`, `retryEditedClipTts` (L40–82, L1029–2304)
   - `features/dubbing/hooks/useSegmentTextAndSplit.js` — `handleUpdateSegmentText`, `handleSplitSegment`, `handleTranslateSingleSegment` (L2305–2651, L3248–3345)
   - `features/dubbing/hooks/useEpisodeTtsRunner.js` — `handleGenerateAudio`, `handleRegenerateSingleSegment`, `handleUpdateVoiceSettings` (L2652–3247)
   - `useAudioDubbing.js` — thin composition hook (~120 lines)

4. **`backend/routes/audioRoutes.js` (3,093 lines)**
   - `routes/audio/segmentSpeedRoutes.js` + `services/audio/segmentSpeedController.js` — `/voices`, `/tts/voices`, `POST /audio/segment-speed` (L325–701)
   - `routes/audio/ttsControlRoutes.js` — `/preview-voice`, `/tts/progress`, `/tts/kill` (L702–855)
   - `routes/audio/generateAudioRoutes.js` + `services/audio/generateAudioCoordinator.js` — `POST /generate-audio` split into single-segment interactive lane vs batch episode lane (L856–1897)
   - `routes/audio/separationRoutes.js` — `/audio/separation-status`, `/audio/separate`, `/audio/separation-progress`, `/audio/separate-kill` (L1898–2241)
   - `routes/audio/syncAudioRoutes.js` — `POST /sync-audio` (L2242–2495)
   - `routes/audio/autofitRoutes.js` + `services/audio/autofitService.js` — `/audio/autofit-speed`, `/audio/autofit-progress`, `/audio/autofit-kill` (L2496–3093)
   - `audioRoutes.js` — router mount aggregator (~40 lines)

5. **`backend/services/ttsService.js` (2,737 lines)**
   - `services/tts/ttsProvenanceCache.js` — SHA-256 signatures, sidecar read/write/verify, contaminated cache invalidation, `hasProvenanceVerifiedSegmentCache` (L94–355, L2639–2691)
   - `services/tts/khmerTextNormalizer.js` — `normalizePhoneticsForTts`, `cleanTextForTts`, `segmentKhmerGraphemes`, `splitTextForGoogleTts`, `speedToEdgeRate`, `resolveSegmentSpeed` (L394–608, L979–1066)
   - `services/tts/ttsProviders.js` — Edge WS interactive (`synthesizeInteractiveEdge`), Python Edge worker (`synthesizeEditedTextWithPython`), Edge neural, Google fallback + rate-limit cooldown tracker (L609–1145)
   - `services/tts/segmentTtsSynthesizer.js` — break up 1,048-line `generateSingleSegmentAudio` into cache-check, synthesize, post-process/effect, commit steps (L1146–2232)
   - `services/tts/batchTtsOrchestrator.js` — progress state, cancel, `generateBatchSegmentsAudio`, `generateVoicePreview` (L2233–2638)

6. **`frontend/src/components/timeline/TimelineEditor.jsx` (2,546 lines)**
   - `features/timeline/utils/timelineRangeMath.js` — `getSegEffectiveRange`, track row computation, effective duration math (L160–263, L878–912)
   - `features/timeline/hooks/useTimelinePointerDrag.js` — `handleAudioMouseDown`, `handleSubMouseDown`, `handleVideoMouseDown`, `processMouseMove`, voice drag scrub (L539–685, L973–1470)
   - `features/timeline/hooks/useTimelineKeyboardAndView.js` — keyboard shortcuts, inspector blur guard, playhead/zoom/scroll persistence (L686–877, L2106–2300)
   - `features/timeline/hooks/useTimelineTrackDrop.js` — `handleMoveVideoToTrack`, cross-track drop & snap calculations (L264–538)
   - `TimelineEditor.jsx` — declarative layout shell connecting ruler, headers, canvas, toolbar (~260 lines)

7. **`backend/services/pipeline/speakerIdentificationService.js` (2,427 lines)**
   - `services/pipeline/speaker/cueVisualProbeRunner.js` — `spawnAsync`, `runCueVisualProbe`, `buildBatchMontageAndAudio` (L91–342)
   - `services/pipeline/speaker/castRegistryMatcher.js` — alias/gender normalization, `buildKnownCastIndex`, `findCastMatch`, `buildStableUnnamedIds` (L58–90, L343–495)
   - `services/pipeline/speaker/speakerVerificationPrompts.js` — `buildVerificationPrompt`, `buildFocusedRecheckPrompt`, `findSuspectCuesForFocusedRecheck`, `buildCueGroupsForVerification` (L496–918)
   - `services/pipeline/speaker/speakerIdCache.js` — cache key, load/save (L919–997)
   - `speakerIdentificationService.js` — Pass 1 / Pass 2 coordinator + series rescan (~300 lines)

8. **`frontend/src/components/media/DubbingModeTab.jsx` (2,392 lines)**
   - `features/dubbing-setup/hooks/useSubtitleImport.js` — `handleSelectSubtitleFile`, `handleImportSubtitleFile`, overwrite confirmation state (L130–273)
   - `features/dubbing-setup/hooks/useDemucsControls.js` — `handleStartDemucsSeparation`, progress polling/SSE hookup (L274–542)
   - `features/dubbing-setup/components/PipelineStepControlsCard.jsx` — Steps 1–4 controls (Script, TTS, Auto-Fit, Demucs) (L947–1264)
   - `features/dubbing-setup/components/SubtitleImportPanel.jsx` — import button, mode selector, feedback banner, overwrite modal (L1265–1380, L2247–2392)
   - `DubbingModeTab.jsx` — slim tab container (~250 lines)

9. **`backend/services/pipeline/stages/stage3_extractChineseSubtitles.js` (2,282 lines)**
   - `services/pipeline/stages/stage3/subtitleDiffScheduler.js` — `getMaxSubtitleDiffBetween`, `trySchedule`, adaptive frame sampling schedule (L238–472)
   - `services/pipeline/stages/stage3/observationTimelineBuilder.js` — `getObservation`, text similarity (`computeNormalizedTextSimilarity`), boundary refinement & tie-breaking (L63–90, L1252–1681)
   - `services/pipeline/stages/stage3/subtitleSrtWriter.js` — `formatSrtTimestamp`, `saveVerifiedChineseSrt`, `resolveGenderFromVotes` (L90–117, L1682–1760)
   - `stage3_extractChineseSubtitles.js` — lean stage orchestrator invoking `stage3VisionBatchRunner` & sub-modules (~280 lines)

10. **`frontend/src/components/voice/ExportSettingsPanel.jsx` (2,243 lines)**
    - `features/export/components/FormatAndSubtitleSection.jsx` — aspect ratio, 9:16 vertical style, subtitle burn & style (L227–344)
    - `features/export/components/LogoAndCornerMaskSection.jsx` — logo watermark + corner disclaimer mask controls (L345–759)
    - `features/export/components/SponsorAndVideoAdsSection.jsx` — green-screen sponsor overlay + full-screen CapCut-style video ads (L40–130, L760–1374)
    - `features/export/components/AntiTheftMarqueeSection.jsx` — watermark name, marquee ticker presets, speed, ribbon sliders, blur (L1375–1804)
    - `features/export/components/YoutubeSafeAndScopeSection.jsx` — Mirror/Zoom/Color/Mute OST + 3-scope selector + export progress monitor (L1805–2243)
    - `ExportSettingsPanel.jsx` — collapsible accordion container (~180 lines)

11. **Phase 3 Target Highlight — `frontend/src/components/player/usePlayerAudioSync.js` (1,973 lines, #13 largest)**
    - `features/audio-player/hooks/useAudioGainNodes.js` — `applyElementGainWithLimiter`, `applyCleanBgGain`, `applyNarrationGain`, `applyVideoOriginalGain`, `unlockAudioContext` (L100–232, L475–487)
    - `features/audio-player/hooks/useSegmentAudioPool.js` — `getSegmentAudio`, `evictDistantSegmentAudios`, `preloadSegmentsAroundTime`, `probeUrlLeadingSilence`, `abortPendingSegmentLoads` (L289–580)
    - `features/audio-player/engine/syncSegmentPlayback.js` — pure timing/overlap/playback-rate planner extracted from `syncSegmentAudiosAtTime` (L783–1025)
    - `usePlayerAudioSync.js` — RAF sync loop + `<video>` event lifecycle coordinator (~280 lines)

---

## 3. Section B — Variable & Schema Drift Inventory

Multiple competing field names exist for the same concept across `Segment`, `Episode`, and `VoiceSettings`, forcing defensive fallback chains (`seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.khmer_dialogue`) across 30+ files and causing silent desyncs whenever one layer writes Alias A while another reads Alias B.

### B.1 `Segment` Schema Drift
| Concept | Duplicate / Conflicting Field Names (Exact Repo Hits) | Key Drift Locations | Root Cause & Bug Risk | Proposed Canonical Field (Phase 2) |
|---|---|---|---|---|
| **Identity** | `id` vs `segmentId` (246 hits / 41 files) vs `_uid` (136 hits / 17 files) | `backend/models/segmentModel.js:138-139`, `episodeModel.js:146-154`, `TimelineEditor.jsx`, `useAudioDubbing.js` | Tombstone deletion (`episodeModel.js:146`) checks `_uid` first, while routes match `segmentId` or `id` | `id: string` (single canonical UUID/stable ID) |
| **Slot Timing** | `startSec` (1,030) / `endSec` (716) vs `start` / `end` (formatted strings) vs `startTime` (72) / `endTime` (47) vs `startSeconds` (27) / `endSeconds` (20) vs `sourceStartSec` (114) / `sourceEndSec` (114) | `segmentModel.js:142-147`, `geminiService.js:952-953`, `audioRoutes.js`, `useProxyPreview.js`, `speechIntervals.js` | Mixing numeric seconds (`startSec`) with `"MM:SS"` strings (`start`) and legacy `startSeconds` causes off-by-1 parsing fallbacks | `startSec: number`, `endSec: number` (+ optional `sourceStartSec`, `sourceEndSec`) |
| **Audio Timing** | `audioStartSec` (344) / `audioEndSec` (285) vs `audioStart` (39) / `audioEnd` (39) | `segmentModel.js:186-189`, `TimelineEditor.jsx:212`, `usePlayerAudioSync.js:829`, `timelineOps.js` | `audioStart`/`audioEnd` carry `"MM:SS"` strings in `segmentModel` while some timeline helpers treat them as numbers | `audioStartSec: number`, `audioEndSec: number` |
| **Audio Duration** | `audioDurationSec` (306) vs `audioDuration` (131) vs `finalAudioDuration` (115) vs `rawAudioDurationSec` (25) vs `actualDuration` (15) vs `duration` (slot duration — **duplicated key** in `geminiService.js:954 & 986`) | `segmentModel.js:185,198`, `geminiService.js:954,986`, `useAudioDubbing.js:1094`, `ffmpegAudioMixAndDucking.js` | Speed edits & overrun warnings (`⚠`) broke previously because `finalAudioDuration`, `audioDurationSec`, and `rawAudioDurationSec` diverged | `audioDurationSec: number` (current), `rawAudioDurationSec: number` (1.0x base) |
| **Audio File Ref** | `audioPath` (379) vs `audioUrl` (285) vs `audioFile` (215) vs `rawAudioPath` (60) vs `rawAudioFile` (33) | `segmentModel.js:180-184`, `episodeService.js`, `audioRoutes.js:2662`, `audioSyncUtils.js` | Mixing absolute OS disk paths (`audioPath`/`rawAudioPath`) with web URLs (`audioUrl`) caused both cross-episode link loss and Security Finding 1.1 | `audioUrl: string \| null`, `rawAudioUrl: string \| null` (server resolves disk paths internally) |
| **Original Chinese Text** | `chineseText` (287) vs `originalChineseText` (275) vs `original` (110) vs `originalText` (96) vs `sourceText` (52) | `segmentModel.js:148-151` writes **all 4 simultaneously**; `scriptRoutes.js` & `BatchEpisodeCard.jsx` add `sourceText` | Bloats `series.json` by ~3–4x per segment; editing one alias leaves stale copies in the others | `sourceText: string` |
| **Khmer Text** | `khmerText` (376) vs `khmerTranslatedText` (246) vs `khmer` (240) vs `khmer_dialogue` (10) | `segmentModel.js:152-154`, `geminiService.js:978-981` writes **all 4** (`khmer_dialogue` snake_case!) | Editing Khmer text requires updating 3–4 keys everywhere or TTS/subtitles read stale text | `khmerText: string` |
| **Speaker Name** | `speaker` (400) vs `speakerName` (253) (+ `speakerId` 309) | `segmentModel.js:155-157`, `geminiService.js:955-956`, `useAudioDubbing.js:324` | Speaker rename updates can drift between `speaker` and `speakerName` | `speakerId: string`, `speakerName: string` |
| **Gender** | `gender` (455, lowercase) vs `voiceGender` (310, lowercase) vs `speakerGender` (256, UPPERCASE `'MALE'`/`'FEMALE'`) vs `acousticGender` (72) | `segmentModel.js:158-160`, `geminiService.js:958-960` | Mixed casing (`'MALE'` vs `'male'`) forces repeated `.toLowerCase()` normalization and caused voice-gender mismatches | `gender: 'male' \| 'female' \| 'unknown'` (+ optional `acousticGender`) |
| **Voice ID** | `voiceId` (593) vs `voice` (505) vs `khmerVoiceId` (223) vs `voiceOverride` (84) | `segmentModel.js:168-170`, `geminiService.js:963-964`, `audioRoutes.js`, `ClipInspectorPanel.jsx` | 4 aliases for the same Edge neural voice string (`km-KH-PisethNeural`) | `voiceId: string` (+ `isManualVoice: boolean`) |
| **Mute & Skip Flags** | `muted` (115) vs `isMuted` (105); **`skipTts` (45) vs `skipTTS` (13)** | `audioRoutes.js`, `ffmpegAudioMixAndDucking.js`, `usePlayerAudioSync.js`, `repairBrokenService.js` (`skipTts`) vs `episodeService.js` & `audioSyncUtils.js` (`skipTTS`) | **Active silent-bug hazard:** casing mismatch `skipTts` vs `skipTTS` and `muted` vs `isMuted` causes playback/export/repair to disagree on skipped clips | `isMuted: boolean`, `shouldSkipTts: boolean` |
| **Playback Speed** | `speed` (369, mixed `'normal'`\|`1.36`) vs `rate` (170, `'+20%'`) vs `appliedSpeed` (142) vs `audioFileSpeed` (38) | `ttsService.js:569`, `useAudioDubbing.js:1060`, `usePlayerAudioSync.js:799`, `useProxyPreview.js` | Mixed string/number types on `speed` and drift vs `appliedSpeed`/`audioFileSpeed` directly caused the EP35 quiet/slowed clip bug | `speed: number` (always numeric `0.5–2.0`), `bakedAudioSpeed: number` |

### B.2 `Episode` Schema Drift
| Concept | Duplicate / Conflicting Field Names (Exact Repo Hits) | Key Drift Locations | Proposed Canonical Field (Phase 2) |
|---|---|---|---|
| **Episode Segments Container** | `ep.scriptData.segments` vs `ep.scriptSegments` | `episodeModel.js:127,241` vs `speakerIdentificationService.js:2208` | `ep.segments: Segment[]` (or strictly `ep.scriptData.segments`) |
| **Episode Title** | `title` vs `displayTitle` (113 hits / 16 files) | `episodeModel.js:122-123`, `episodeService.js`, `HomeDashboard.jsx` | `title: string` |
| **Video Source** | `ep.video` (object) vs `videoPath` (314) vs `videoUrl` (181) vs `sourceVideoPath` (56) | `episodeModel.js:125`, `episodeService.js`, `projectStorage.js`, `videoRoutes.js` | `video: { url, filename, durationSec, width, height }` |
| **Master Narration Audio** | `fullAudioUrl` (163) vs `fullAudioPath` (153) vs `masterAudioPath` (12) | `episodeModel.js:131-132`, `ffmpegService.js`, `batchExportService.js`, `videoRoutes.js` | `masterNarrationUrl: string \| null` |
| **Clean BGM (Demucs) Stem** | `noVocalsPath` (54) vs `cleanBgAudioUrl` (18) vs `vocalsPath` (14) vs `bgmPath` (2) vs `hasCleanBgm` (1) | `audioSeparationService.js`, `audioRoutes.js`, `usePlayerAudioSync.js`, `VideoPlayerPreview.jsx`, `VoiceSettings.jsx` | `cleanBgmUrl: string \| null`, `hasCleanBgm: boolean` |

### B.3 `VoiceSettings` Schema Drift (5-Domain God-Object)
`frontend/src/utils/projectStorage.js:30-75` (`DEFAULT_VOICE_SETTINGS`) mixes **5 unrelated domains** into one 45-key object (`voiceSettings`), while backend services use different key names for the same controls:

| Setting | Frontend / Storage Key | Backend / FFmpeg Key(s) | Drift Risk |
|---|---|---|---|
| **Background / Ducking Volume** | `duckingVolume` (47 hits) | `bgVolume` (32 hits, `ffmpegService.js`, `videoRoutes.js`), `bgDuckVolume` (5 hits, `ffmpegAudioMixAndDucking.js`) | Default volume changes had to be patched across 3 different key names |
| **Zoom Scale** | `zoomScale` (`projectStorage.js:67`) | `zoom` fallback (`projectStorage.js:96`) | Legacy vs canonical mismatch in video transform comparison |
| **Clean BGM Toggle** | `enableDemucs` (25 hits) | `cleanBgm` (24 hits, timeline components) | Recent regressions toggling Demucs on/off across storage vs timeline |
| **Custom BGM Reference** | `customBgmUrl` (36) + `customBgmPath` (31) | `bgmPath` (`systemRoutes.js`), `customBgmPath` (`videoRoutes.js`) | Redundant URL + OS path keys synced across client & server |
| **Voice Default** | `voiceId` (`DEFAULT_VOICE_SETTINGS`) | `defaultVoice` (`ttsService.js`, `pipelineTypes.js`, `useAudioDubbing.js`) | Inconsistent default key across pipeline vs UI |

**Phase 2 Schema Split Recommendation:** Decompose `voiceSettings` into 4 typed Zod schemas inside `shared/schemas/`:
1. `TtsVoiceSettingsSchema` (`voiceId`, `speed`, `pitch`)
2. `AudioMixSettingsSchema` (`khmerVolume`, `duckingVolume`, `isDemucsEnabled`, `customBgm`)
3. `ExportOverlaySettingsSchema` (`aspectRatio`, `verticalStyle`, `subtitles`, `watermark`, `cornerMask`, `antiTheft`)
4. `VideoEditSettingsSchema` (`isMirrorFlipEnabled`, `zoomScale`, `isColorGradeEnabled`, `isYoutubeSafeAudio`)

---

## 4. Section C — Logic Flaws, Silent Error Swallows & Blocking Request Paths

### C.1 Confirmed Runtime Logic Bugs (Immediate P0 Fixes for Phase 2)
| # | Severity | Location | Defect & Runtime Impact |
|---:|---|---|---|
| 1 | **CRITICAL** | `backend/services/batchExportService.js:592` | **Temporal Dead Zone `ReferenceError`:** `const applyAdToMerged = Boolean(rawVideoAd?.enabled && isMergeMode && videoAdApplyTo === "merged")` accesses `isMergeMode` **15 lines before** `const isMergeMode = job.mode === "merge"` on line 607. Crashes Batch Merge export whenever full-screen video ads are enabled with `applyTo: "merged"`. |
| 2 | **HIGH** | `backend/routes/scriptRoutes.js:192-198` | **Node 18+ Premature Request Abort Bug:** Attaches `req.on('close', onClientClose)` where `onClientClose` aborts `directController` if `!res.writableEnded`. On Node 18/20/24, `req`'s `'close'` fires immediately after `express.json()` finishes consuming the POST body, self-aborting direct `POST /api/generate-script` calls. (`audioRoutes.js:1159-1160` already uses `req.once('aborted')` + `res.once('close')`.) |
| 3 | **HIGH** | `backend/services/audioSeparationService.js:697`, `backend/services/ffmpegService.js:234`, `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js:1412` | **`eslint(no-async-promise-executor)` Promise Hang / Unhandled Rejection:** All 3 functions wrap `async` work inside `new Promise(async (resolve, reject) => { ... })` without an outer `try/catch`. Any synchronous or awaited throw before inner handlers triggers `unhandledRejection` while the returned Promise **hangs forever** (never settles). |
| 4 | **MEDIUM** | `backend/services/geminiService.js:954` & `:986` | **`eslint(no-dupe-keys)`:** Object literal defines `duration` twice (`Number(...)` on L954 overwritten by `parseFloat(...)` on L986). |
| 5 | **MEDIUM** | `backend/services/pipeline/speakerIdentificationService.js:2208` | **`eslint(no-unsafe-optional-chaining)`:** `(e?.scriptData?.segments || e?.scriptSegments).length > 0` throws `TypeError` if `Array.isArray(...)` short-circuit logic is refactored or non-array truthy value appears. |
| 6 | **MEDIUM** | `backend/server.js:12-28` | **Post-Startup `uncaughtException` Suppression:** Swallowing fatal uncaught exceptions without graceful restart can leave mutexes (`withSeriesMetadataLock`), episode locks (`productionJobQueue`), and file descriptors permanently deadlocked. |
| 7 | **LOW** | `backend/utils/translationQuality.js:179`, `backend/services/pipeline/speakerIdentificationService.js:77`, `frontend/src/utils/speakerUtils.js:138` | **`eslint(no-misleading-character-class)`:** Combined Unicode/Khmer/emoji codepoint sequences inside regex `[...]` character classes match individual code units instead of full graphemes. |

### C.2 Silent Error Swallows (`547` Empty/Silent Catches + `68` Empty `.catch()`)
While some empty catches guard benign temp-file `fs.unlinkSync` cleanup, dozens swallow **critical state, storage, audio, or network errors** without logging:

| Top Offending Files | Silent `catch` Count | High-Risk Non-Cleanup Examples |
|---|---:|---|
| `backend/services/ffmpegService.js` | 52 | Process kill & temp artifact cleanup swallows (`L122, L145`) |
| `backend/services/episodeService.js` | 29 | Job resolution & hydration sidecar read swallows (`L64`, `L88`) |
| `backend/services/ttsService.js` | 25 | Atomic commit & provenance cleanup swallows (`L334, L351`) |
| `backend/services/audioSeparationService.js` | 24 | **Audio duration probe swallow** (`L707`: `try { sourceDuration = await probeAudioStreamDuration(audioPath); } catch (_) {}`) & `execSync` probe swallow (`L20`) |
| `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js` | 24 | Media mix & file swap swallows |
| `frontend/src/hooks/useSeriesManager.js` | 20 | **`localStorage` / series persistence swallows** (`L572, L602, L635: saveSeriesList`, `L644`) — user loses changes silently when quota is exceeded |
| `backend/routes/audioRoutes.js` | 18 | **Silent copy swallow** (`L2673` in `/audio/autofit-speed`), file cleanup swallows (`L531, L686`) |
| `backend/services/pipeline/productionJobQueue.js` | 15 | Queue persistence swallows (`L55, L133`) |
| `frontend/src/components/dashboard/GeminiRouteModal.jsx` | 14 | **Series refresh swallow** (`L401: onRefreshSeries()`, `L1022: Promise.all(...).catch(() => {})`) |
| `frontend/src/components/player/usePlayerAudioSync.js` | 13 | **WebAudio / `<audio>` playback & `ctx.resume()` swallows** (`L139, L145, L299, L350, L483`) — hides audio decode/autoplay failures |
| `frontend/src/utils/projectStorage.js` | 12 | **Backend delete failure swallowed** (`L2103: deleteEpisodeApi(...).catch(() => {})`) & storage parse swallows (`L144, L183`) |
| `frontend/src/hooks/useAudioDubbing.js` | 11 | **Split-segment TTS failures swallowed** (`L2612-2613: generateSingleSegmentAudio(...).catch(() => null)`), background regen swallows (`L1736, L1803, L2150, L2275`) |
| `backend/workers/demucs_worker.py` | 9 | Bare `except Exception: pass` (`L27, L64, L813, L913`) |

### C.3 Frontend React Hook, Concurrency & Stale-Closure Hazards
Oxlint's React 19 plugin flagged structural UI state risks concentrated in the largest hooks/components:
- **`react(refs)` — 126 warnings:** `App.jsx` (**37**), `VideoPlayerPreview.jsx` (**25**), `TimelineEditor.jsx` (**10**), `useProxyPreview.js` (**7**), `useSeriesManager.js` (**7**), `useVideoRender.js` (**6**). Reading/mutating `.current` during render breaks React 19 concurrent rendering assumptions and produces non-deterministic UI state.
- **`react-hooks(exhaustive-deps)` — 73 warnings:** `usePlayerAudioSync.js` (**15**), `useClipOperations.js` (**9**), `TimelineEditor.jsx` (**8**), `GeminiRouteModal.jsx` (**8**), `DubbingRunnerContext.jsx` (**5**). Missing dependencies directly cause stale segment/episode closures during fast switching & playback.
- **`react(set-state-in-effect)` — 28 warnings & `react(immutability)` — 23 warnings:** `useVideoPlayback.js` (7), `VideoPlayerPreview.jsx` (7), `ClipInspectorPanel.jsx` (7), `DubbingModeTab.jsx` (5), `VoiceSettings.jsx` (5) — triggers cascading re-renders and risks mutating DOM/state references directly.

### C.4 Synchronous Blocking Calls in Backend Request & Service Paths (`442` Total)
Because Node.js runs on a single event loop, synchronous disk/process I/O stalls `/api/health`, SSE streams, and video range requests (`mediaStream.js`) simultaneously:

| File | Sync Calls | Breakdown & Hotspot Risk |
|---|---:|---|
| `backend/services/episodeService.js` | **47** | 12 `readdirSync`, 10 `statSync`, 8 `readFileSync`, 6 `mkdirSync`, 3 `writeFileSync`, 1 `spawnSync('cmd.exe', ...)` — legacy sync paths (`getSeriesMetadata`, `applySafeDiskHydration`) freeze the entire API on large 55-episode series |
| `backend/services/ffmpegService.js` | **46** | 32 `unlinkSync`, 4 `copyFileSync`, 3 `renameSync`, 3 `mkdirSync`, 2 `writeFileSync`, 2 `statSync` |
| `backend/services/ttsService.js` | **36** | 9 `copyFileSync`, 7 `statSync`, 6 `unlinkSync`, 5 `mkdirSync`, 3 `readFileSync`, 2 `writeFileSync`, 1 `spawnSync` — called inside 10x concurrent TTS loops |
| `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js` | **33** | 16 `unlinkSync`, 5 `statSync`, 4 `renameSync`, 4 `copyFileSync`, 3 `mkdirSync` |
| `backend/services/audioSeparationService.js` | **29** | **3 `execSync`** (`L18`, `L1516` PowerShell CIM query, `L1588` `taskkill`), 11 `unlinkSync`, 9 `statSync` |
| `backend/services/ffmpeg/ffmpegProbeAndFrames.js` | **22** | **5 `execSync`** (`L45, L78, L101, L127, L139`), 1 `spawnSync`, 5 `readdirSync` — `getSafeCliPath` runs `execSync(cmd.exe)` synchronously on every uncached non-ASCII path |
| `backend/routes/audioRoutes.js` | **18** | 7 `readFileSync`, 4 `statSync`, 3 `unlinkSync`, 2 `writeFileSync` directly inside Express route handlers |
| `backend/routes/systemRoutes.js` | **16** | `getFileSha256` calls `fs.readFileSync` on uploaded videos up to 25GB (`L553`) + sync rename/copy (`L539-545`) |
| `backend/services/batchExportService.js` | **15** | Sync file read/write/copy inside batch export loop |
| `backend/routes/videoRoutes.js` | **12** | Sync file read/write/unlink directly inside `/render-video` & `/split-video-episodes` |

---

## 5. Section D — Security Hotspots

### Summary Table
| Severity | Count | Findings |
|---|---:|---|
| **CRITICAL** | 4 | D.1 Unvalidated `rawAudioPath` arbitrary copy/overwrite; D.2 `".."` sanitizer bypass leading to recursive `rm`; D.3 Uncontained `resolveMediaFile` + arbitrary file deletion; D.4 Multer `\|\|` bypass + `originalFilename` extension leading to same-origin Stored XSS |
| **HIGH** | 7 | D.5 Unvalidated `episodeDir` write/delete; D.6 Logo/sponsor/ad traversal + arbitrary `data:image` extension write; D.7 Windows `cmd.exe`/`execSync` shell interpolation; D.8 FFmpeg `-af` filtergraph injection; D.9 Zero auth/rate-limit + wildcard CORS + `0.0.0.0` bind; D.10 Shadowed 50MB body limit + infinite HTTP timeouts; D.11 `fs.readFileSync` OOM DoS on 25GB uploads |
| **MEDIUM** | 6 | D.12 Range `end < start` OOB + static JSON exposure under `/uploads`; D.13 FFmpeg `ass=` quote-escape defect & `fontName` injection; D.14 Unvalidated Demucs `model` arg/path traversal; D.15 Unauthenticated Gemini matrix probe & `?key=` query transport; D.16 Plaintext `GEMINI_API_KEY` in `localStorage`; D.17 Unbounded SSE / subprocesses / `Map` caches |
| **LOW** | 4 | D.18 Prefix-match check in `checkpointManager.js`; D.19 Missing `windowsHide`/`registerProcess` on some spawns; D.20 Internal disk path & raw error leakage; D.21 Unencoded path params in frontend API helpers |
| **MITIGATED** | 4 | Strong `/uploads/*` `isSafeUploadPath` + `safeDecodeURI`; array-arg subprocesses & Windows CLI batching; clean secrets hygiene & masking (zero hardcoded keys); zero React DOM XSS sinks |

### Detailed Findings

#### CRITICAL
- **[D.1] Arbitrary File Copy / Read / Overwrite via `rawAudioPath` & `audioPath`** — `backend/routes/audioRoutes.js:2524-2526, 2572, 2661-2674`
  - `POST /api/audio/autofit-speed` reads `seg.rawAudioPath` directly from `req.body` without `isSafeUploadPath` and runs `fs.copyFileSync(cleanBasePath, resolvedAudio)` (L2668). Allows copying arbitrary readable host files into `/uploads/*` or overwriting writable files.
  - **Fix:** Validate both paths against canonical `episodeAudioDir` via `isSafeUploadPath`; reject absolute paths from clients.
- **[D.2] Recursive Directory Deletion & Out-of-Root `mkdir` via `".."` Sanitizer Bypass** — `backend/utils/pathUtils.js:105-137`, `backend/services/episodeService.js:481-500, 2643-2678, 2690-2754`, `backend/routes/seriesRoutes.js:602-626`, `backend/services/pipeline/stages/stage1_ingestEpisode.js:15-23`
  - `sanitizeProjectName` and `sanitizeEpisodeId` use a character denylist that does **not** strip `"."` or `".."`, returning `".."` unchanged. Passing URL-encoded `..` as `:seriesId` or `:episodeId` to `DELETE /api/series/:seriesId` or `DELETE /api/series/:seriesId/episodes/:episodeId` resolves to `backend/uploads/` or `seriesDir` and runs `fsp.rm(..., { recursive: true, force: true })`.
  - **Fix:** Consolidate into one sanitizer that explicitly rejects `.`/`..` and strips leading/trailing dots; verify canonical containment with `isSafeUploadPath(targetDir, PROJECTS_DIR)` before every `rm`/`mkdir`/write.
- **[D.3] Uncontained `resolveMediaFile` / `resolveMediaFileAsync` + Arbitrary File Deletion** — `backend/utils/pathUtils.js:203-215, 264-279`; destructive caller `backend/routes/videoRoutes.js:725-749, 946-959`; read/probe callers `videoRoutes.js:52, 74, 98, 161, 997`, `scriptRoutes.js:91, 122`, `jobRoutes.js:201`, `audioRoutes.js:1905, 2025, 2271`
  - Both resolvers accept arbitrary absolute paths verbatim (`if (path.isAbsolute(cleanInput) && fs.existsSync(cleanInput)) return cleanInput`) and join relative traversal paths without calling `isSafeUploadPath`. In `POST /api/split-video-episodes`, `deleteOriginalSource` defaults to `true`, executing `fs.unlinkSync(inputVideoPath)` (L953) on arbitrary host files.
  - **Fix:** Enforce `isSafeUploadPath(candidate, uploadsDir)` inside every branch of `resolveMediaFile*`, and re-verify containment before any `unlinkSync`.
- **[D.4] Arbitrary File Upload & Same-Origin Stored XSS via Multer `||` Bypass + `originalFilename` Extension** — `backend/routes/systemRoutes.js:48, 53-61, 523-535, 656-674, 704-740`, `backend/middleware/mediaStream.js:205-211`, `frontend/vite.config.js:112-132`, `backend/package.json:22` (`multer@^1.4.5-lts.1` EoL)
  - `fileFilter` checks `file.mimetype.startsWith("video/") || allowedExtensions.includes(ext)` (`||` instead of `&&`), and `/api/upload` derives the saved file extension from untrusted `req.body.originalFilename` (L523, L533). Because `express.static(uploadsDir)` serves all file types without `X-Content-Type-Options: nosniff` or `CSP` and Vite proxies `/uploads` on the same origin (`:5175`), uploading `.html`/`.svg` achieves same-origin Stored XSS (with access to `localStorage.GEMINI_API_KEY`).
  - **Fix:** Require **both** allowlisted extension **and** verified MIME/magic bytes (`ffprobe`); ignore `req.body.originalFilename` for extensions; restrict `/uploads` static serving to media extensions with `nosniff` + `CSP: default-src 'none'; sandbox`; upgrade `multer` to `>= 2.x`.

#### HIGH
- **[D.5] Unvalidated `req.body.episodeDir` Write/Delete** — `backend/routes/videoRoutes.js:68, 80, 86` -> `backend/services/ffmpeg/ffmpegProbeAndFrames.js:1033-1043, 1082, 1103-1107`
  - Allows creating `thumbnails/`, writing JPEGs, and deleting `thumb_*.jpg` in arbitrary directories. **Fix:** Validate `episodeDir` with `isSafeUploadPath(..., PROJECTS_DIR)` or derive strictly from validated `resolvedVideoPath`.
- **[D.6] Logo / Sponsor / Video Ad Path Traversal & Arbitrary `data:image` Extension Write** — `backend/routes/videoRoutes.js:316-349`, `backend/services/batchExportService.js:96-146`, `backend/services/ffmpeg/ffmpegVideoAdsHelper.js:19-31`
  - `path.join(__dirname, "../../frontend/public", val)` lacks containment; `videoRoutes.js:348` accepts raw `vidVal` if it exists; `ffmpegVideoAdsHelper.js:27` uses substring `.includes()` on unnormalized paths; `data:image/<ext>;base64` writes arbitrary extensions with no size cap. **Fix:** Canonical `isSafeUploadPath` against `uploadsDir`/`publicDir` + allowlist `png`/`jpg`/`jpeg`/`webp` + byte cap.
- **[D.7] Windows `cmd.exe` / `execSync` Shell Interpolation** — `backend/services/ffmpeg/ffmpegProbeAndFrames.js:101-104, 127, 139`, `backend/routes/videoRoutes.js:231`
  - `getSafeCliPath` runs `execSync(\`cmd.exe /c for %I in ("${targetPath}") do @echo %~sI\`)` on every non-ASCII path (every Khmer/Chinese drama), and `getVideoDimensionsFast` interpolates `safePath` into `execSync`. Under `cmd.exe`, `%VAR%` expands inside quotes and `& | ^ "` inject commands. **Fix:** Replace with shell-free `spawnSync`/`execFileSync(..., { shell: false })`.
- **[D.8] FFmpeg `-af` Filtergraph Injection via `effectConfig`** — `backend/routes/audioRoutes.js:1008` -> `backend/services/ffmpeg/ffmpegAudioMixAndDucking.js:1784-1790, 1808`
  - Unvalidated `inGain`, `outGain`, `delays`, `decays` are interpolated directly into `aecho=...`. **Fix:** Clamp numeric gains `(0, 1]` and regex-validate `delays`/`decays` against `/^\d+(?:\.\d+)?(?:\|\d+(?:\.\d+)?)*$/`.
- **[D.9] Zero Auth / Zero Rate-Limiting / Wildcard CORS / `0.0.0.0` Bind** — `backend/server.js:63, 131`, `backend/middleware/mediaStream.js:25`, `frontend/vite.config.js:87-90`
  - Exposes all destructive, billable AI, and subprocess endpoints to any LAN host and any webpage visited in the local browser via wildcard CORS. **Fix:** Bind `127.0.0.1` by default, restrict CORS to explicit localhost origins, add local bearer-token auth + rate limiting.
- **[D.10] Shadowed 50MB JSON Body Limit on ALL `/api/*` + Infinite HTTP Timeouts** — `backend/server.js:54-67, 135-138`
  - Line 65 mounts `50mb` parser on `/api`, shadowing the `5mb` standard parser on line 66; lines 135–136 disable request/socket timeouts globally. **Fix:** Scope `50mb` strictly to `/api/series` and subtitle import routes; restore bounded timeouts globally.
- **[D.11] Node Heap OOM / Event-Loop Freeze via `fs.readFileSync` on Up to 25GB Uploads** — `backend/routes/systemRoutes.js:66, 511, 553`, `backend/utils/pathUtils.js:13-20`, `backend/services/pipeline/stages/stage1_ingestEpisode.js:6-13, 67`
  - `getFileSha256` buffers entire uploaded video into RAM via `fs.readFileSync` (crashes >2GB with `ERR_FS_FILE_TOO_LARGE`). **Fix:** Stream via `fs.createReadStream` (matching `sourceProxyService.js:99`).

#### MEDIUM & LOW
- **[D.12 MEDIUM]** `backend/middleware/mediaStream.js:162-211`: Inverted `Range` header (`end < start`) yields negative `Content-Length` / `ERR_OUT_OF_RANGE`; `express.static(uploadsDir)` serves internal `.json` files (`series.json`, `gemini_quota_usage.json`, `jobs/*.json`) with `*` CORS.
- **[D.13 MEDIUM]** `backend/services/ffmpeg/ffmpegSubtitleAndOverlayFilters.js:203-205, 350-351, 382, 445-464`: `ass=filename='...'` single-quote escape (`\'`) fails in FFmpeg `av_get_token` (and `sanitizeProjectName` permits `'`); `fontName` is unvalidated in ASS header.
- **[D.14 MEDIUM]** `backend/routes/audioRoutes.js:2020, 2091` -> `audioSeparationService.js:1053` -> `demucs_worker.py:962, 1029`: `req.body.model` is unvalidated and joined into output path. **Fix:** Strict model allowlist.
- **[D.15 MEDIUM]** `backend/routes/systemRoutes.js:106, 144-406`: Unauthenticated `GET /api/gemini/keys-status?probe=matrix` amplifies quota burn; passes Gemini API key in `?key=` query string instead of `x-goog-api-key` header.
- **[D.16 MEDIUM]** `frontend/src/hooks/useProjectPersistence.js:39, 45`, `pipelineApi.js:83, 104, 136`: Plaintext `GEMINI_API_KEY` stored in `localStorage`.
- **[D.17 MEDIUM]** Unbounded DoS vectors: unlimited SSE clients (`backend/routes/jobRoutes.js:30, 619-728`), unbounded concurrent FFmpeg/Python triggers (`videoRoutes.js`, `audioRoutes.js`, `batchExportService.js`), unbounded long-lived `Map` caches (`audioRoutes.js:60-64, 714`, `ffmpegProbeAndFrames.js:115, 164`).
- **[D.18–D.21 LOW]** `checkpointManager.js:93` uses `.startsWith()` instead of `isSafeUploadPath`; `smartReframeService.js:176` & `ffmpegAudioMixAndDucking.js` omit `windowsHide: true`/process registration; raw disk paths & exception strings returned in HTTP responses (`server.js:82`, `systemRoutes.js:563`); unencoded path params in `frontend/src/services/api/mediaApi.js:269, 285` & `jobsApi.js:28-75`.

#### Verified Controls (MITIGATED)
- `GET /uploads/*` streaming (`mediaStream.js`) enforces 3-pass `safeDecodeURI` + symlink-aware `isSafeUploadPath` + dotfile blocking.
- Most FFmpeg/Python subprocess calls (`pythonEdgeTts.js`, `localChineseOcrService.js`, `demucs_worker.py`, `ffmpegService.js:1043`) use shell-free array arguments and hierarchical batching (`BATCH_SIZE = 40`, `MAX_DIRECT_INPUTS = 16`) for Windows CLI length safety.
- **Zero hardcoded secrets/API keys** in `backend/` or `frontend/src/`; `.gitignore` protects all `.env*` files; `geminiQuotaTracker.js` masks keys as SHA-256 `keyId` + `...XXXX`; `jobRoutes.js` strips `apiKey` from job payloads; error strings redact `key=...`.
- **Zero React DOM XSS sinks** (`dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`) across `frontend/src/`.

---

## 6. Recommended Execution Roadmap (Phase 2 -> Phase 4)

### Phase 2A — P0 Stability & Security Hotfixes (Quick, Isolated PR)
1. Fix `isMergeMode` TDZ crash (`batchExportService.js:592`), `req.on('close')` abort bug (`scriptRoutes.js:198`), duplicate `'duration'` key (`geminiService.js:954`), and 3 `no-async-promise-executor` wrappers (`audioSeparationService.js:697`, `ffmpegService.js:234`, `ffmpegAudioMixAndDucking.js:1412`).
2. Patch **CRITICAL Security Findings D.1–D.4** (`resolveMediaFile` containment, `".."` sanitizer rejection, `autofit-speed` `rawAudioPath` validation, Multer `&&` filter + `/uploads` non-media blocklist + `nosniff`/`CSP`) and **D.7** (`getSafeCliPath` shell-free replacement) + **D.11** (streaming `getFileSha256`).

### Phase 2B — Unified Single-Source-of-Truth Schema (`shared/schemas/`)
1. Define canonical `Segment`, `Episode`, and split `VoiceSettings` schemas (Zod / JSDoc) with one normalization boundary (`normalizeSegment`, `normalizeEpisode`) at API ingress/egress.
2. Eliminate conflicting aliases (`skipTts`/`skipTTS`, `muted`/`isMuted`, `startSec`/`startSeconds`/`startTime`, `khmer`/`khmerText`/`khmerTranslatedText`/`khmer_dialogue`, `duckingVolume`/`bgVolume`/`bgDuckVolume`).

### Phase 3 — Incremental God-File Decomposition (1 File = 1 PR, 100% Tests Green)
1. `backend/services/episodeService.js` (3,427 -> 5 modules + barrel)
2. `backend/routes/audioRoutes.js` (3,093 -> 6 domain routers + services)
3. `frontend/src/hooks/useAudioDubbing.js` (3,382 -> 4 focused hooks)
4. `frontend/src/components/player/usePlayerAudioSync.js` (1,973 -> 3 modules + fix 15 `exhaustive-deps` warnings)
5. `frontend/src/components/timeline/TimelineEditor.jsx` (2,546 -> 4 hooks/utils + shell)
6. Continue down Top 10 (`GeminiRouteModal.jsx`, `ttsService.js`, `speakerIdentificationService.js`, `DubbingModeTab.jsx`, `stage3_extractChineseSubtitles.js`, `ExportSettingsPanel.jsx`).

### Phase 4 — Automated Quality Gate (CI + Pre-Commit) ✅
- Wired `.github/workflows/ci.yml` + local `npm run check:all` (`scripts/checkAll.js`) enforcing 0 lint errors, Vite production build, backend/Python syntax checks, deterministic offline unit/security tests, and optional `SonarSource/sonarqube-scan-action`.

---

## 7. Phase 1 → Phase 4 Execution Summary (Completed 2026-12-06)

### 7.1 Refactored Top-4 God Files (Before vs After)

| Phase | God File | Before (Lines) | After Facade (Lines) | Reduction | Extracted Modules | Peak Complexity | Targeted Oxlint | Warnings Burned | Git Commit |
|---|---|---:|---:|---:|---:|---:|---|---:|---|
| **3A** | `backend/services/episodeService.js` | 3,465 | **103** | -97.0% | 14 (`backend/services/episode/`) | 214 → `<= 15` | **0 err / 0 warn** | -121 | `31fdeef` |
| **3B** | `backend/routes/audioRoutes.js` | 3,124 | **23** | -99.3% | 13 (`backend/routes/audio/`) | 391 → `<= 15` | **0 err / 0 warn** | -82 | `1c6ed81` |
| **3C** | `frontend/src/hooks/useAudioDubbing.js` | 3,382 | **171** | -94.9% | 15 (`frontend/src/hooks/audio-dubbing/`) | 143 → `<= 15` | **0 err / 0 warn** | -50 | `e82ef7f` |
| **3D** | `frontend/src/components/dashboard/GeminiRouteModal.jsx` | 3,585 | **121** | -96.6% | 17 (`frontend/src/components/dashboard/gemini-route/`) | 152 → `<= 15` | **0 err / 0 warn** | -124 | `14776f5` |
| **Total** | **Top 4 God Files** | **13,556** | **418** | **-96.9%** | **59 modules (0 circular imports)** | **All `<= 15`** | **0 err / 0 warn** | **-377** | — |

### 7.2 Codebase Quality Metrics (Phase 1 Baseline → Phase 4)

| Metric | Phase 1 Baseline | Phase 4 Current | Delta |
|---|---:|---:|---:|
| Backend Oxlint Hard Errors | **4** | **0** | **-4 (100% resolved)** |
| Frontend Oxlint Hard Errors | **0** | **0** | **0** |
| Backend Oxlint Warnings | 1,421 *(1,429 post-2B)* | **1,226** | **-195** *(-203 vs 2B)* |
| Frontend Oxlint Warnings | 1,269 *(1,274 post-2B)* | **1,100** | **-169** *(-174 vs 2B)* |
| Total Oxlint Warnings | 2,690 *(2,703 post-2B)* | **2,326** | **-364** *(-377 vs 2B)* |
| Confirmed P0 Runtime Bugs | 2 (`isMergeMode` TDZ, `req.on('close')`) | **0** | Fixed in Phase 2A |
| CRITICAL Security / OOM Hotspots (D.1–D.4, D.7, D.11) | 4 CRITICAL + 2 HIGH | **0** | Hardened + unit tested in Phase 2A |
| Canonical Data Schemas (`Segment`, `Episode`, `VoiceSettings`) | Ad-hoc aliases | **Unified BE/FE normalizers** | Delivered in Phase 2B |
| Automated CI & Local Quality Gate | None | **`.github/workflows/ci.yml` + `npm run check:all`** | Delivered in Phase 4 |

### 7.3 Running the Local & CI Quality Gate

Run the full local quality gate before committing or pushing:

```bash
npm run check:all
```

What `npm run check:all` verifies in parallel (**< 10 seconds**):
1. **Backend Lint:** `npm --prefix backend run lint -- --quiet` (must be **0 errors**)
2. **Frontend Lint:** `npm --prefix frontend run lint -- --quiet` (must be **0 errors**)
3. **Frontend Production Build:** `npm --prefix frontend run build` (Vite build must succeed)
4. **Backend Entrypoint Syntax:** `node --check` on `server.js`, `episodeService.js`, `audioRoutes.js`, `scriptRoutes.js`, `videoRoutes.js`, `systemRoutes.js`
5. **Python Workers Syntax:** `python -m py_compile backend/workers/*.py` (all 6 workers)
6. **Core Offline Unit & Security Tests:** `npm run test:core` (8 deterministic suites / 33 tests: `phase2a_security_and_p0_fixes`, `phase2b_canonical_schemas`, `phase3_split_storage`, `segment_speed_instant`, `media_stream_segment_cache`, `ocr_flicker_and_script_leak`, `audioSyncUtils.test.js`, `waveformCache.test.js`)

GitHub Actions (`.github/workflows/ci.yml`) enforces these exact gates automatically on every push to `main` and every pull request via 3 parallel jobs (`lint-and-build`, `core-tests`, and optional `sonarqube` when `secrets.SONAR_TOKEN` is configured).
