<div align="center">

# DragonDub AI — Khmer AI Dubbing Studio 🎬🇰🇭

**All-in-One Desktop-Style AI Video Dubbing, Multi-Episode Batch & Export Studio**  
*Built for Chinese-to-Khmer Drama Dubbing, Short Dramas, YouTube, TikTok & Facebook Reels — 100% Local Edge-TTS & Local OpenVINO GPU Clean BGM*

![React 19](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)
![Vite 8](https://img.shields.io/badge/Vite-8-646CFF?style=flat-square&logo=vite&logoColor=white)
![Node.js + Express](https://img.shields.io/badge/Node.js-Express_4-339933?style=flat-square&logo=node.js&logoColor=white)
![FFmpeg](https://img.shields.io/badge/FFmpeg-Audio_&_Video-007808?style=flat-square&logo=ffmpeg&logoColor=white)
![Python Local AI](https://img.shields.io/badge/Python-OpenVINO_GPU_%7C_UVR_MDX_%7C_Demucs_%7C_RapidOCR-3776AB?style=flat-square&logo=python&logoColor=white)
![Tests](https://img.shields.io/badge/Backend_Tests-242_Suites-10B981?style=flat-square)

</div>

---

## ✨ Overview

**DragonDub AI (Khmer AI Dubbing Studio)** គឺជា Web Studio បែប **CapCut Desktop Workspace** សម្រាប់ទាញយកវីដេអូ បកប្រែ Script ខ្មែរ បញ្ចូលសំឡេងខ្មែរ AI បំបែកភ្លេង BGM ដើមលើម៉ាស៊ីនផ្ទាល់ កាត់តលើ 60fps Timeline និង Export វីដេអូជាភាគ ឬបូកជារឿងពេញដោយស្វ័យប្រវត្តិ។

- **Frontend:** React 19, Vite 8, Oxlint, `@tanstack/react-virtual`, Lucide Icons (`http://localhost:5175`)
- **Backend:** Node.js, Express 4, `@google/genai`, `fluent-ffmpeg`, `msedge-tts`, `pinyin-pro` (`http://localhost:5000`)
- **100% Local AI Workers (Python):**
  - **Clean BGM:** `audio-separator` (`UVR-MDX-NET-Voc_FT.onnx` accelerated on **Intel Iris Xe / Arc GPU via OpenVINO Runtime**, or CUDA `BS-RoFormer`) + `demucs` (`htdemucs`)
  - **Voice AI:** Local Microsoft Edge Neural TTS (`edge-tts`) + Voice Bank Mirror shared cache
  - **OCR & ASR:** Local Chinese RapidOCR (warm worker pool) + `SenseVoice` local ASR + visual cue probe

---

## 🧭 Pages & Navigation (ទំព័រទាំងអស់ក្នុងកម្មវិធី)

| Page / Route | ឈ្មោះក្នុង UI | មុខងារសំខាន់ៗ |
|---|---|---|
| **Home Dashboard** (`/home`) | `Home` | គ្រប់គ្រង Series Folders & Episodes (Grid/List), មើលស្ថានភាពរួចរាល់ 4 ជំហាន (`Script`, `Voice`, `Auto-Fit`, `Clean BGM`, `Rendered`), ស្វែងរក/Filter, បង្កើត/ប្តូរឈ្មោះ/លុប Folder និង Upload វីដេអូច្រើនភាគចូល Folder |
| **Video Download** (`/download`) | `Download` | ទាញយកវីដេអូ + Subtitle ពី **Bilibili** និង **YouTube** តាម `yt-dlp`, គាំទ្រ Upload Cookies, រក្សាទុកចូល Series Folder ផ្ទាល់ និងមើល Live Logs |
| **SRT AI Translator** (`/srt-translator`) | `SRT AI` | បកប្រែ file `.srt` ជាខ្មែរដោយ AI ជាមួយ Story Profile & Glossary analysis, Quality Gate ការពារកំហុស, Resume/Cancel jobs និង 1-Click Split Import ចូល Series |
| **Studio Editor** (`/studio`) | `Studio` | ផ្ទាំងកាត់ត 3-Panel + Virtualized 60fps Timeline: Live/Proxy/Rendered Preview, Clip Inspector, Logo/Mask/Banner/OCR Zone overlays, Audio Mix, Character Memory, `Scan boy/girl` និង Auto-Fit |
| **Batch Studio** (`/batch`) | `Batch` | រត់ Pipeline 4 ជំហានលើរឿងភាគច្រើនភាគព្រមគ្នា ជាមួយ Real-Time SSE Progress, Concurrent Runner, Per-Stage Redo, Auto Compact, Repair Broken និង Batch `Scan boy/girl` |
| **Export Studio** (`/export`) | `Export` | Render Export ជា **ភាគដាច់ដោយឡែក**, **បូកជារឿងពេញ (Full-Movie Merge)** ឬ **Auto-Split Parts** តាមរយៈពេលកំណត់ (`16:9` / `9:16`) ជាមួយ Audio Mix & Video Edit Settings Sync |
| **Jobs Dashboard** (`/jobs`) | `Jobs` | តាមដាន Background Job Queue ទាំងអស់, មើល Progress Cards & Logs និងបញ្ឈប់ (Kill/Cancel) Job ភ្លាមៗ |
| **Keys & Quota Manager** (`/quota`) | `Keys` | គ្រប់គ្រង Gemini API Key Pool, មើលស្ថានភាព Ready/RPM/Quota, Auto-Rotation ពេលជួប `429`/`503`/`504` និង Live `.env` Hot-Reload |

---

## ⚙️ 4-Step Batch Pipeline (Batch Studio)

រត់ស្វ័យប្រវត្តិទាំងអស់ (`ធ្វើទាំងអស់`) ឬជ្រើសរត់តាមជំហាននីមួយៗ ជាមួយ **Real-Time SSE (`/api/jobs/stream`)** និង **Kill/Cancel** ភ្លាមៗ៖

| Step | ឈ្មោះជំហាន | ម៉ាស៊ីន / បច្ចេកវិទ្យា | ព័ត៌មានលម្អិត |
|---|---|---|---|
| **Step 1** | **1. Script ខ្មែរ** (`Full` / `Fast` / `SRT`) | Local RapidOCR + SenseVoice ASR + Gemini Pool / OpenAI GPT | គាំទ្រ **Full** (ASR + OCR + Vision), **Fast** (`fast_ocr` លឿនជាមួយ **OCR-Zone-Only fast Stage 3** កាត់តំបន់អក្សរតាម OCR Zone ដែលអ្នកគូស), **SRT Import**, **Auto Compact (`✨ ខ្លីចំអត្ថន័យ`)**, និង Repair Broken Lines។ សំឡេងឧទាន/សើច/យំ/ក្អកដាច់ដោយឡែករក្សាសំឡេងដើម ដោយមិនបក ឬបង្កើតអត្ថបទខ្មែរ |
| **Step 2** | **2. សំឡេង AI** | 100% Local Edge-TTS (`km-KH-PisethNeural` / `km-KH-SreymomNeural`) | បង្កើតសំឡេងប្រុស/ស្រីស្វ័យប្រវត្តិលើម៉ាស៊ីនផ្ទាល់, Speaker Registry, **Voice Bank Mirror** (Shared Phrase Cache), និង **`Scan boy/girl`** (វិភាគ Pitch F0 លើ `vocals.wav` + Hybrid Context)។ Cues ដែលសម្គាល់ជា **សំឡេងដើម** រំលង TTS/Voice Bank និងរាប់ជាសម្រេចភ្លាមៗ |
| **Step 3** | **3. Auto-Fit Speed** | FFmpeg `atempo` + Zero-Overlap Scheduler | រៀបចំសំឡេងកុំឱ្យជាន់គ្នា (Left-gap borrow + Right-nudge + Auto-Stretch រហូតដល់ `2.0x`) និងផ្គុំ Master Narration (`ep_X_narration_khmer.mp3`) |
| **Step 4** | **4. Clean BGM** (`Smart` / `Full`) | 100% Local **OpenVINO GPU** (`UVR-MDX-NET-Voc_FT.onnx`) / `Demucs` / `FFmpeg Fast` / `Fight SFX` | **Smart Mode** (`selective_clean_bgm.wav`): រក្សាភ្លេង, SFX និងចន្លោះសំឡេងដើម 100% (រួមទាំង cues សំឡេងឧទាន/សើច/យំ/ក្អក) ហើយប្រើ `no_vocals` តែក្នុងចន្លោះសន្ទនា។ **Full Mode** (`no_vocals_full.wav`): បំបែកសំឡេងចិនចេញពេញមួយភាគ។ Auto-activate លើ Live Preview, Proxy និង Export |

---

## 🎬 Studio Editor & Core Features

### 1. CapCut-Style 3-Panel Workspace & 60fps Timeline
- **Live Preview, Proxy Preview & Rendered Preview:**
  - Smooth 60fps playback ជាមួយ 6-socket HTTP streaming split, Web Audio zero-gap segment scheduler, និង automatic next-episode video preload។
  - ប្តូរ Aspect Ratio (`16:9` Landscape / `9:16` Vertical + Smart Reframe Keyframes) និង Live Khmer Subtitle Overlay។
- **Interactive Canvas Overlays:**
  - **Logo Overlay** (Global sync), **Corner Mask**, **Anti-Theft Marquee Banner & Watermark**, **Sponsor Overlay** (Chroma Key), និង **OCR Zone Overlay** (គូសប្រអប់កំណត់តំបន់អក្សរចិនសម្រាប់ OCR-Zone-Only fast Stage 3)។
- **Clip Inspector & Voice Bank Mirror:**
  - ដូរសំឡេងតួប្រុស/ស្រី 1-Click ជាមួយ background queue auto-retry (មិនជាប់គាំង UI) និងប៊ូតុងស្តាប់សាកល្បងផ្ទាល់។
  - សារ៉េល្បឿននិយាយភ្លាមៗ (`playbackRate` + FFmpeg `atempo` ពេល Export) និងប្រើ **Voice Bank Mirror** (`khmer_tts_voice_bank/`) ដើម្បី Reuse សំឡេងឃ្លាដដែលៗដោយមិនបាច់បង្កើតឡើងវិញ។
- **Virtualized Multi-Track Timeline:**
  - Cached `<canvas>` Waveforms (Voice, Clean BGM, Ads) + Lazy Filmstrip Thumbnails។
  - Tools: `Split Clip (Ctrl+B / S)`, `Auto-Cut by Subs`, `Bridge Gaps`, `Mute Original Clip`, `Delete (Del)`, Zoom Slider, Drag/Trim, Undo/Redo និង 60fps Playhead Scrubbing។

### 2. Character Memory, 2D Relationship/Pronoun Matrix & Speaker Tools
- **Character Memory & 2D Relationship/Pronoun Matrix (`ទំនាក់ទំនង & សព្វនាម`):**
  - កំណត់ឈ្មោះតួអង្គ និងតារាងទំនាក់ទំនង 2 ទិស (`អ្នកនិយាយ From → អ្នកស្ដាប់ To` + Reverse) សម្រាប់សព្វនាមខ្មែរធម្មជាតិ (ឧ. `អូន / បង`, `ខ្ញុំ / លោក`, `ឯង / ខ្ញុំ` ជាមួយ Quick Presets) ដើម្បីចាក់បញ្ចូលក្នុងការបកប្រែ AI គ្រប់ភាគ។
- **CSV Gender/Pronoun Import:**
  - Import បញ្ជីភេទ និងសព្វនាមតួអង្គពី file `.csv` ផ្ទាល់ចូល Script Review / Series Memory។
- **`Scan boy/girl` (Batch & Studio):**
  - វិភាគភេទអ្នកនិយាយប្រុស/ស្រីដោយស្វ័យប្រវត្តិ ប្រើប្រាស់ `vocals.wav` (auto-extract ពី Clean BGM / source audio) + **Hybrid Context** (F0 Pitch + Speaker/Dialogue context) ជាមួយប៊ូតុង Filter មើលឃ្លា `Uncertain (160–175 Hz)` ដើម្បីពិនិត្យកែលឿន។

### 3. Audio Mixing & Scoped Video Settings
- **Audio Mix (`លាយសំឡេង`):** Default sticky settings (`BGM 15%`, `Khmer Voice 130%`), Quick Presets (`0%`, `15%`, `25%`), Smart Ducking, Custom BGM Loop, Fight SFX Mode, និង **YouTube Safe Audio** — preview-to-export parity 100%។
- **3-Scope Export Settings (`Episode` / `Folder` / `Global`):** រក្សាទុក និង Copy ការកំណត់ Mirror Flip, Zoom, Color Grade, Burn Subtitles, Subtitle Style/Size/Color, Sponsor & Ads ឆ្លងភាគ ឬឆ្លង Folder ដោយស្វ័យប្រវត្តិ។

### 4. Multi-Key AI Pool & Split Storage Architecture
- **Gemini Multi-Key Pool (`geminiKeyManager.js`):** គាំទ្រ `GEMINI_API_KEY` ច្រើន Keys, Auto-rotation ពេលជួប `429`/`503`/`504`, Exponential Backoff, Live `.env` Hot-Reload និង **Keys & Quota Manager**។
- **OpenAI GPT Translator (Optional):** គាំទ្រ OpenAI API keys ជាជម្រើសបកប្រែបន្ថែម។
- **Split Episode Storage (`episodeService.js`):** រក្សាទុកទិន្នន័យដាច់ដោយឡែកតាមភាគ (`episode-data.json`) + lightweight `/api/series?summary=1` ដើម្បីឱ្យ Dashboard លឿនទោះមាន 100+ ភាគ។

---

## 🏗️ Full Codebase Architecture Map (File → Feature)

Project នេះបែងចែកជា **3 Main Folders** ធំៗ៖
1. **`backend/`** — Express API, 10-Stage AI Dubbing Pipeline, FFmpeg Engine & Local Python AI Workers
2. **`frontend/`** — React 19 CapCut-Style Studio UI, 60fps Timeline, Batch & Export Workspaces
3. **`telegram_vip_bot/`** — Standalone Telegram VIP Subscription Bot + React Telegram Mini App

---

### 1. Backend (`backend/`)

#### Core Entrypoint, Middleware & Models
| Folder / File | Feature / Responsibility |
|---|---|
| `server.js` | Express 4 Server Entrypoint (Port `5000`), CORS, Scoped JSON Body Limits (`5MB` / `50MB`), Route Mounting, Secret Redaction & Graceful Shutdown |
| `middleware/mediaStream.js` | HTTP `206` Range Streaming & Segment Cache Headers សម្រាប់ Video/Audio playback លឿន |
| `middleware/validateRequest.js` | JSON Request Body Envelope Validation |
| `models/episodeModel.js` | Canonical Episode Data Schema & Normalization |
| `models/segmentModel.js` | Canonical Subtitle/Voice Segment Schema |
| `models/speakerRegistry.js` | Series-Wide Speaker Identity, Gender & Voice Mapping |
| `models/timestampUtils.js` | Timestamp Parsing, Formatting & Bounds Helpers |
| `models/sense-voice/` | Local SenseVoice ONNX Model (`model.int8.onnx`, `silero_vad.onnx`, `tokens.txt`) |
| `assets/fonts/KhmerOSbattambang.ttf` | Khmer Subtitle Burn-In Font សម្រាប់ FFmpeg |

#### API Routes (`backend/routes/`)
| Folder / File | Feature / Responsibility |
|---|---|
| `routes/systemRoutes.js` | `/api/health`, `/api/gemini/keys-status`, Quota Stats, Model Catalog & Global Logo/App Settings |
| `routes/seriesRoutes.js` | `/api/series` CRUD, Lightweight `?summary=1`, Episode Uploads, Series Glossary, Relationship/Pronoun Matrix & Timeline Sync |
| `routes/downloadRoutes.js` | `/api/download/*` — Video + Subtitle Download ពី Bilibili/YouTube តាម `yt-dlp` & Cookies Upload |
| `routes/srtTranslatorRoutes.js` | `/api/srt-translator/*` — Standalone SRT AI Translator Jobs, Story Profile & Split Import |
| `routes/scriptRoutes.js` | `/api/generate-script`, Retranslate, Auto Compact, SRT/VTT/JSON/CSV Subtitle Import |
| `routes/audioRoutes.js` | Audio Router Entrypoint ដែលផ្គុំ Sub-Routers ក្នុង `routes/audio/` |
| `routes/audio/ttsGenerateRoutes.js`, `ttsBatchSegmentsHandler.js`, `ttsBatchPersistence.js`, `ttsSingleSegmentHandler.js`, `ttsSingleSegmentHelpers.js` | Batch & Single-Segment Local Edge-TTS Generation, Instant Voice Switch & Persistence |
| `routes/audio/audioSpeedAndAutoFitRoutes.js`, `audioAutoFitHandler.js`, `audioAutoFitPersistence.js`, `audioSegmentSpeedRoutes.js` | Step 3 Auto-Fit Speed (`<= 2.0x`), Zero-Overlap Placement & Per-Clip Speed Control |
| `routes/audio/audioSeparationRoutes.js`, `audioSeparationHelpers.js` | Step 4 Local Clean BGM Separation (Smart / Full / Fight SFX / FFmpeg Fast) |
| `routes/audio/speakerGenderScanRoutes.js` | `Scan boy/girl` Endpoint (Pitch F0 លើ `vocals.wav` + Hybrid Context) |
| `routes/audio/audioWaveformAndSyncRoutes.js`, `singleSegmentMasterSync.js`, `audioHelpers.js` | Waveform Generation, Master Narration Sync & Audio Helpers |
| `routes/jobRoutes.js` | `/api/jobs/stream` Unified SSE Progress Stream, Job Queue Status, Cancel/Kill & Repair Broken Segments |
| `routes/videoRoutes.js` | Video Metadata/Frames, Source/Preview Proxy, Single Render (`/api/render-video`), Batch Export & Auto-Split Export |

#### Multi-Stage AI Dubbing Pipeline (`backend/services/pipeline/`)
| Folder / File | Feature / Responsibility |
|---|---|
| `dubbingPipeline.js`, `episodePipelineOrchestrator.js`, `index.js` | Main Pipeline Entrypoint & Episode Orchestration |
| `jobManager.js`, `jobWorker.js`, `productionJobQueue.js`, `pipelineTailRunner.js` | Background Job Queue, Worker Registration, Cancellation & Post-Stage Tail Execution |
| `checkpointManager.js`, `chunkOrchestrator.js`, `recoveryEngine.js`, `segmentLedger.js`, `pipelineTypes.js` | Stage Checkpointing, Long-Video Chunking, Error Recovery & Segment State Ledger |
| `scriptMergeAndDedup.js`, `scriptMergeHelpers.js`, `introductionRepairService.js`, `speakerIdentificationService.js` | Script Dedup/Merge, Intro Repair & AI Speaker Identification |
| `stages/stage1_ingestEpisode.js` | Stage 1: Media Ingest & Workspace Setup |
| `stages/stage2_analyzeSourceMedia.js` | Stage 2: FFprobe Metadata, Audio Extraction & Source Analysis |
| `stages/stage3_extractChineseSubtitles.js`, `stage3VisionBatchRunner.js` | Stage 3: Chinese Subtitle Extraction (Local RapidOCR Warm Pool, OCR-Zone-Only Crop & Gemini Vision Fallback) |
| `stages/stage4_analyzeDialogueAudio.js` | Stage 4: Local SenseVoice ASR & Dialogue Activity Detection |
| `stages/stage5_reconcileTimelineEvidence.js` | Stage 5: Dual-Evidence Reconciliation (OCR + ASR Timeline Alignment) |
| `stages/stage6_generateModeSpecificScript.js`, `stage6PromptAndConsistency.js` | Stage 6: Mode-Specific Drama Script Generation & Character/Pronoun Consistency |
| `stages/stage7_translateAndValidateKhmer.js` | Stage 7: Khmer Translation & Semantic Quality Validation |
| `stages/stage8_validateSubtitleTiming.js` | Stage 8: Subtitle Timing & Zero-Overlap Validation |
| `stages/stage9_generateSegmentTTS.js` | Stage 9: Local Edge-TTS Segment Audio Synthesis |
| `stages/stage10_previewAndExport.js` | Stage 10: Master Narration Sync, Preview & Final Export Preparation |

#### Core Services (`backend/services/`)
| Folder / File | Feature / Responsibility |
|---|---|
| `episodeService.js` + `services/episode/*` (`episodeCrud.js`, `episodeHydration.js`, `episodeJsonStore.js`, `episodeLocking.js`, `episodeStorage.js`, `episodeStorageAsync.js`, `episodeSummary.js`, `episodeSync.js`, `episodeTimelineOps.js`, `episodeVideoSettings.js`, `episodeAudioPreserve.js`, `episodeAudioRelink.js`, `episodeScriptPersist.js`, `episodeSeriesRename.js`, `surgicalPolish.js`) | Split Per-Episode Storage (`episode-data.json`), File Locking, Hydration, Scoped Video Settings (`Episode`/`Folder`/`Global`), Timeline Ops & Audio Relink |
| `ffmpegService.js` + `services/ffmpeg/*` (`ffmpegAudioMixAndDucking.js`, `ffmpegProbeAndFrames.js`, `ffmpegSubtitleAndOverlayFilters.js`, `ffmpegVideoAdsHelper.js`) | FFmpeg Rendering, Audio Mix/Ducking, Burn Subtitles, Overlays (Logo/Mask/Banner/Sponsor), Video Ads & Thumbnail/Frame Extraction |
| `services/ocr/localChineseOcrService.js`, `ocrRoiResolver.js` | Persistent Local RapidOCR Pool Manager & OCR Zone ROI Cropper |
| `services/srtTranslator/*` (`srtTranslatorEngine.js`, `srtSkillPromptBuilder.js`, `srtTranslatorAiCaller.js`, `srtQualityVerifier.js`) | Standalone SRT AI Translation Engine, Story Profile Prompting & Quality Gate |
| `geminiService.js`, `geminiKeyManager.js`, `geminiModelCatalog.js`, `geminiQuotaTracker.js`, `openaiClientService.js` | Multi-Key Gemini Pool (Auto-Rotation on `429`/`503`/`504`, Live `.env` Hot-Reload), Quota Tracking & Optional OpenAI GPT Client |
| `ttsService.js`, `pythonEdgeTts.js`, `ttsQueue.js`, `ttsPhraseCache.js`, `ttsVoiceBankStartupSync.js`, `segmentSpeedService.js` | Local Edge-TTS Wrapper, Concurrency Queue, Voice Bank Mirror Shared Cache & Instant Segment Speed (`atempo`) |
| `audioSeparationService.js`, `selectiveCleanBgmService.js`, `audioClassifierService.js`, `vadAlignmentService.js` | Local Clean BGM (OpenVINO GPU / Demucs / FFmpeg Fast), Smart Selective Clean BGM (100% Original Gaps) & VAD Alignment |
| `speakerGenderScanService.js`, `episodeGenderRescan.js` | `Scan boy/girl` Pitch F0 + Hybrid Context Gender Detection & Series Rescan |
| `batchExportService.js`, `autoSplitExportRunner.js`, `mp4Faststart.js` | Batch Separate/Full-Movie Merge Export, Auto-Split Multi-Part Export & MP4 Faststart |
| `proxyPreviewService.js`, `proxyPreviewRenderer.js`, `sourceProxyService.js`, `smartReframeService.js` / `.py` + `services/models/face_detection_yunet_2023mar.onnx` | Live Proxy Preview, Source Proxy Generation & 9:16 Smart Face-Tracking Reframe (YuNet ONNX) |
| `ytDlpDownloadService.js`, `repairBrokenService.js`, `globalLogoSettingsService.js`, `seriesListCache.js` | `yt-dlp` Download Runner, Repair Broken Lines, Global Logo Sync & Series List Cache |

#### Local Python AI Workers, Utils, Scripts & Tests
| Folder / File | Feature / Responsibility |
|---|---|
| `workers/demucs_worker.py` | Local OpenVINO GPU (`UVR-MDX-NET-Voc_FT.onnx`), CUDA `BS-RoFormer` & `Demucs` Clean BGM Worker |
| `workers/edge_tts_worker.py` | Persistent Local Python `edge-tts` Worker (Male/Female Khmer Neural Voices) |
| `workers/local_chinese_ocr_worker.py` | Persistent Local Chinese RapidOCR Worker |
| `workers/sense_voice_worker.py` | Local SenseVoice ASR Worker |
| `workers/cue_visual_probe.py` | Visual Cue & On-Screen Subtitle Verification Worker |
| `utils/*` (`autoFitPlacement.js`, `autoFitWindow.js`, `autoSplitExportUtils.js`, `csvSubtitleParser.js`, `dramaGenreUtils.js`, `mp3Duration.js`, `nonSpeechVocalsOverlay.js`, `pathUtils.js`, `pinyinSpeakerUtils.js`, `processRegistry.js`, `stepProgressEvents.js`, `subtitleParser.js`, `textEventClassifier.js`, `translationQuality.js`, `uploadWorkspace.js`, `workerProcessUtils.js`, `asyncSemaphore.js`) | Shared Utilities: Auto-Fit Scheduler, Process Registry (Kill/Cleanup), Path Safety, Subtitle/CSV Parsers, Pinyin Speaker Naming & SSE Step Events |
| `scripts/*` (`mirrorVoiceBank.js`, `seedTtsPhraseCache.js`, `clearEpisodeCache.js`, `debugAndFixEpisode.js`, `repairMergedSegments.js`, `backfillMissingLatinSubtitleCues.js`, `run_hybrid_ocr_benchmark.js`, `safeWatch.js`) | Maintenance, Cache Seeding, Repair & Benchmark CLI Utilities |
| `tests/` | **242 Automated Node.js Test Suites** គ្របដណ្តប់ Pipeline, Audio, Timeline, Export, OCR & Security |

---

### 2. Frontend (`frontend/src/`)

#### Entrypoint, Contexts & Global Styles
| Folder / File | Feature / Responsibility |
|---|---|
| `main.jsx`, `App.jsx` | App Bootstrap, Lazy-Loaded Pages/Modals, 3-Panel CapCut Workspace Shell & Playback Memoization |
| `context/StudioContext.jsx`, `WorkspaceContext.jsx`, `ModalContext.jsx`, `JobQueueContext.jsx`, `jobQueueStore.js` | Global Studio State, Active Series/Episode Workspace, Modal Visibility & Real-Time Job Queue Store |
| `styles/tokens.css`, `layout.css`, `components.css`, `modals.css`, `timeline.css`, `index.css` | Design Tokens, Responsive 3-Panel Layout & Timeline Styling |

#### Pages & App Navigation
| Page / Route | Folder / File | Feature / Responsibility |
|---|---|---|
| **Navigation Shell** | `components/layout/StudioNavRail.jsx`, `Navbar.jsx`, `ShortcutsModal.jsx` | Left Navigation Rail (All 8 Pages), Top Series/Episode Bar, Render Status & Keyboard Shortcuts Modal |
| **Home (`/home`)** | `components/layout/HomeDashboard.jsx` | Series Folders & Episodes Grid/List, 4-Step Completion Badges, Search/Filter, Folder CRUD & Multi-Episode Upload |
| **Download (`/download`)** | `components/download/DownloadPage.jsx` | Bilibili / YouTube Video & Subtitle Downloader (`yt-dlp`), Cookies Upload & Live Logs |
| **SRT AI (`/srt-translator`)** | `components/srt-translator/SrtTranslatorPage.jsx`, `SrtStoryProfileCard.jsx` | Standalone `.srt` AI Translator, Story Profile & Glossary Card, Quality Gate & 1-Click Split Import |
| **Batch (`/batch`)** | `components/dashboard/GeminiRouteModal.jsx`, `BatchEpisodeCard.jsx`, `BatchScriptSetupPanel.jsx`, `BatchStageFocusBar.jsx`, `geminiRouteHelpers.js` + `components/dashboard/gemini-route/*` + `components/dashboard/route-runners/*` | 4-Step Batch Pipeline Workspace: Concurrent Episode Runner, Per-Stage Redo, Auto Compact, Repair Broken, Batch `Scan boy/girl`, SRT Import & Per-Step Live Progress Cards |
| **Export (`/export`)** | `components/dashboard/BatchExportStudioModal.jsx`, `AutoSplitExportPanel.jsx`, `AutoSplitPartsProgress.jsx` | Export Studio: Separate Episodes, Full-Movie Merge & Auto-Split Parts (`16:9` / `9:16`) |
| **Jobs (`/jobs`)** | `components/dashboard/JobDashboardModal.jsx`, `JobQueueList.jsx`, `JobProgressCard.jsx`, `JobActionButtons.jsx`, `useJobQueue.js` | Live Background Job Queue Dashboard, Progress Cards, Logs & Kill/Cancel Controls |
| **Keys (`/quota`)** | `components/dashboard/GeminiQuotaModal.jsx` | Gemini API Key Pool Health, RPM/Quota Usage & Hot-Reload Status |

#### Studio Editor Workspace (`/studio`)
| Area | Folder / File | Feature / Responsibility |
|---|---|---|
| **Left Panel (Media & Script)** | `components/media/MediaLibrary.jsx`, `EpisodesTab.jsx`, `MediaUploadTab.jsx`, `DubbingModeTab.jsx`, `ScriptReviewTab.jsx`, `RelationshipPronounMatrix.jsx`, `SpeakerGenderScanBar.jsx` | Episode Switcher, Upload Tab, Dubbing Mode Setup, Khmer Script Editor/Search, 2D Relationship & Pronoun Matrix, CSV Import & `Scan boy/girl` Filter Bar |
| **Center Panel (Player & Overlays)** | `components/player/VideoPlayerPreview.jsx`, `usePlayerAudioSync.js`, `PlayerControls.jsx`, `LiveSubtitleOverlay.jsx`, `VideoTransformControls.jsx`, `LogoOverlay.jsx`, `CornerMaskOverlay.jsx`, `AntiTheftOverlay.jsx`, `SponsorOverlay.jsx`, `OcrZoneOverlay.jsx` | Live/Proxy/Rendered Video Preview, Zero-Gap Web Audio Sync, Live Khmer Subtitles, Interactive Drag/Resize Overlays (Logo, Corner Mask, Anti-Theft Marquee/Watermark, Chroma-Key Sponsor & OCR Zone Box) |
| **Bottom Panel (60fps Timeline)** | `components/timeline/TimelineEditor.jsx`, `TimelineToolbar.jsx`, `TimelineTrackHeaders.jsx`, `TimelineTracksCanvas.jsx` | Virtualized Multi-Track Timeline (Video, Voice, Clean BGM, Ads), Cached `<canvas>` Waveforms, Split/Trim/Auto-Cut/Bridge Gaps & 60fps Playhead |
| **Right Panel (Inspector & Mix)** | `components/voice/VoiceSettings.jsx`, `ClipInspectorPanel.jsx`, `AudioDuckingPanel.jsx`, `ExportSettingsPanel.jsx` | Clip Inspector (1-Click Male/Female Voice Switch, Audition, Speed Slider), Audio Mix/Ducking/Fight SFX/YouTube Safe Audio & 3-Scope Export Settings |
| **Shared UI Primitives** | `components/common/ErrorBoundary.jsx`, `StudioConfirmDialog.jsx`, `SmoothRangeSlider.jsx` | Crash Boundary, Confirmation Dialogs & Smooth Draft-Preview Sliders |

#### Feature Runners, Hooks, API Services & Utils
| Folder / File | Feature / Responsibility |
|---|---|
| `features/dubbing-runner/*` (`DubbingRunnerContext.jsx`, `dubbingExecutionAdapter.js`, `dynamicEpisodePool.js`, `singleEpisodeRunners.js`, `useDubbingFeature.js`, `DubbingStepButton.jsx`, `DubbingStepCardsBar.jsx`) | Reusable Single-Episode & Dynamic Concurrent Pool Dubbing Step Runners |
| `features/gemini-route/*` (`hooks/useEpisodeSelection.js`, `utils/batchStageSelection.js`, `geminiRouteSelectors.js`, `stageSelectionLock.js`) | Batch Episode Selection, Stage Locking & Route Selectors |
| `hooks/*` (`usePlaybackEngine.js`, `useVideoPlayback.js`, `useProxyPreview.js`, `useSourceProxy.js`, `useVideoRender.js`, `useSeriesManager.js`, `useWorkspaceMedia.js`, `useScriptWorkflow.js`, `useClipOperations.js`, `useProjectPersistence.js`, `useStudioActions.js`, `useUndoRedo.js`, `useShortcuts.js`, `useResizablePanels.js`, `useGeminiQuotaMonitor.js`) | Core Studio Hooks: Playback Engine, Proxy/Render, Series Sync, Clip Ops, Undo/Redo & Panel Resizing |
| `hooks/audio-dubbing/*` (`useAudioDubbing.js` + 17 modular helpers/hooks for Batch TTS, Single Voice Switch, Single Regen, Speed/Auto-Fit, Delivery Toggle, Character Rescan & Segment Split) | Modular Voice, Speed, Auto-Fit & Character Rescan Hooks |
| `services/api.js`, `services/stepProgressStream.js`, `services/api/*` (`client.js`, `audioApi.js`, `downloadApi.js`, `jobsApi.js`, `mediaApi.js`, `pipelineApi.js`, `srtTranslatorApi.js`, `subtitlesApi.js`) | Typed/Modular REST API Clients & Unified SSE Step Progress Client |
| `utils/*` (`webAudioScheduler.js`, `segmentAudioPool.js`, `audioSyncUtils.js`, `audioAutoRecovery.js`, `waveformCache.js`, `videoPreloadUtils.js`, `timelineOps.js`, `timelineUtils.js`, `timelineViewState.js`, `pronounUtils.js`, `speakerGenderUtils.js`, `speakerUtils.js`, `ocrZoneUtils.js`, `autoSplitExportUtils.js`, `voiceCatalog.js`, `voiceSwitchQueue.js`, `voiceCacheUtils.js`, `chatgptSrtBridge.js`, `batchSrtMerge.js`, `dramaGenrePresets.js`, `canonicalSchemas.js`, `projectStorage.js`, `logoSettingsStorage.js`, `mediaUrls.js`, `thumbnailUtils.js`, `speechIntervals.js`, `khmerTextSplitter.js`, `scriptSearchUtils.js`, `translationQuality.js`, `timestampUtils.js`, `sliderDraftPreview.js`) | 60fps Audio Scheduler, Waveform/Thumbnail Caching, Pure Timeline Ops, Voice Switch Queue, Pronoun/Gender/OCR Helpers & Local Storage |

---

## 🤖 Telegram VIP Bot & Mini App (`telegram_vip_bot/`)

Standalone Companion Bot (**Dragon Town VIP Bot**) សម្រាប់គ្រប់គ្រងសមាជិក VIP ក្នុង Telegram Channel/Group ជាមួយប្រព័ន្ធផ្ទៀងផ្ទាត់ការបង់ប្រាក់ **KHQR (Bakong)**, លីងអញ្ជើញប្រើបានតែម្តង (Single-Use Invite Links), កាត់ចេញស្វ័យប្រវត្តិពេលផុតកំណត់ និង **Telegram Mini App** បែប Mobile-First។

### Tech Stack
- **Bot & WebApp Backend:** Node.js, `node-telegram-bot-api`, `node-cron`, `dotenv`, Built-in HTTP Server (`webappServer.js`, default Port `3050`), JSON Persistence (`data/db.json`)
- **Telegram Mini App Frontend (`client/` → built to `webapp/`):** React 18, Vite 6, Tailwind CSS v4, `@phosphor-icons/react`
- **Security & Deployment:** HMAC-SHA256 Telegram `X-Telegram-Init-Data` verification, Admin ID allowlist, SHA-256 anti-duplicate receipt check, 24/7 Render deployment (`render.yaml`)

### Key Features
- **VIP Plans & KHQR Payment Verification:** កញ្ចប់តម្លៃ `1$`, `2.5$`, `4.5$` (`assets/*.png`), បង្កើត Dynamic Bakong KHQR + MD5 auto-check, ទាញលេខ Transaction ID ពីរូបវិក្កយបត្រដោយ Gemini OCR (optional) និងការពារវិក្កយបត្រស្ទួន (SHA-256 hash + Transaction ID)។
- **Single-Use Invite Links & Stacked Renewals:** បង្កើត Invite Link ប្រើបានតែម្នាក់/ម្តងដោយស្វ័យប្រវត្តិ, បូកបន្ថែមថ្ងៃបន្តគ្នាពេលបន្តកញ្ចប់ (Stacked Subscription) និងប្រព័ន្ធ Referral Bonus Days។
- **Automated Expiry & Group Sync:** `node-cron` ពិនិត្យសមាជិកផុតកំណត់ជារៀងរាល់ថ្ងៃ, ផ្ញើសារជូនដំណឹង, Kick & Unban ពីក្រុម VIP និងផ្តល់ប៊ូតុងសកម្មភាពដល់ Admin។
- **Mobile-First Telegram Mini App:**
  - **Admin Mode (5 Tabs):** `Home` (KPI Stats & Quick Actions), `Members` (Search, Filter, Add/Edit Days, Delete), `Payments` (Approve/Reject Receipts with Photo Preview), `សំណើរឿង` (Drama Requests: Filter by Status, Approve/Done/Reject with User Notification, Delete), `Manage` (Broadcast, Catalog CRUD, CSV Export, DB Backup)
  - **User / Guest Mode (4 Tabs):** `Pass` (VIP Status & Expiry), `Plans` (Select Plan, KHQR & In-App Receipt Upload), `សុំរឿង` (Request Drama Form + Own Request Status Tracking), `Library` (Topup & Admin-Granted Days History)

### Bot Commands
| Role | Command | Description |
|---|---|---|
| **User** | `/start`, `/status`, `/request`, `/myid` (`/getid`, `/id`), `/webapp` | មើលកញ្ចប់ & បង់ប្រាក់ VIP, ពិនិត្យស្ថានភាព VIP, សុំរឿងថ្មី (`/request`), មើល Telegram ID និងបើក VIP Mini App |
| **Admin** | `/admin`, `/members [page]`, `/stats`, `/invite` (`/link`) | បើកផ្ទាំង Admin, មើលបញ្ជីសមាជិក, ស្ថិតិ VIP និងបង្កើត Single-Use Invite Link |
| **Admin** | `/add_days`, `/add_days_all` | បន្ថែមថ្ងៃ VIP ឱ្យសមាជិកម្នាក់ ឬសមាជិកសកម្មទាំងអស់ |
| **Admin** | `/db_stats`, `/backup_db`, `/restore_db`, `/check_permissions`, `/test_expire` | ពិនិត្យ Disk/DB, Backup & Restore `db.json`, ឆែកសិទ្ធិ Bot ក្នុងក្រុម និងតេស្ត Expiry |

### Setup & Run (`telegram_vip_bot/`)
```powershell
cd telegram_vip_bot
npm install

# Run Bot + Mini App Server (Port 3050)
npm start

# Preview Mini App locally on a safe temporary copy of data/db.json (Port 3055)
npm run preview

# Develop / Build Mini App React UI (client/ -> webapp/)
npm run dev:ui
npm run build:ui

# Run Bot & Mini App Tests (3 suites)
npm test
```

### File → Feature Map (`telegram_vip_bot/`)
| Folder / File | Feature / Responsibility |
|---|---|
| `bot.js` | Telegram Bot Entrypoint, Command Handlers, Callback Queries, Bakong Polling & Cron Scheduler |
| `webappServer.js` | HTTP API Server (`/api/webapp/*`, `/api/webapp/admin/*`, `/health`), Telegram HMAC-SHA256 Auth & Static Mini App Hosting |
| `db.js` | JSON Database Layer (`data/db.json`): Users, Payments, Drama Requests (`dramaRequests`), Bakong Sessions, Day History, Activity Logs, Catalog, Referrals & Settings |
| `paymentVerification.js` | Dynamic Bakong KHQR Builder (TLV/CRC16), MD5 Payment Check, Amount Verification, SHA-256 Receipt Hashing & Gemini OCR Transaction ID Extractor |
| `expiry.js` | Daily Expiry Sweep, Kick & Unban Engine, Group Permission Check, Bonus Days (`add_days` / `add_days_all`) & Admin Expiry Actions |
| `ui.js` | Telegram HTML Templates, Inline/Reply Keyboards, Menu Commands, Plan Pricing & Stacked Subscription Math |
| `legacyVipSeed.js` | One-Time Legacy VIP Member Seeding Helper |
| `previewLocalWebApp.js` | Local Safe Preview Server (copies `data/db.json` to temp file before launching Mini App on Port `3055`) |
| `client/src/App.jsx`, `main.jsx`, `index.css`, `utils/telegram.js` | React 18 Mini App Shell, Admin/User Mode Switching, Telegram WebApp SDK Bridge & Protected API Fetch |
| `client/src/components/` (`AdminHomeTab.jsx`, `AdminMembersTab.jsx`, `AdminPaymentsTab.jsx`, `AdminRequestsTab.jsx`, `AdminManageTab.jsx`, `AddVipSheet.jsx`, `UserGuestView.jsx`, `UserRequestsTab.jsx`, `BottomSheet.jsx`) | Mini App Screens: Admin KPI/Members/Payments/Drama Requests/Manage Tabs, Add VIP Sheet, Customer Guest/VIP View, Drama Request Form & Bottom Sheets |
| `webapp/` | Production Vite Build Output Served Directly by `webappServer.js` |
| `assets/1$.png`, `2.5$.png`, `4.5$.png` | Static KHQR Payment QR Code Images for Each VIP Tier |
| `data/db.json` | Local JSON Database Storage |
| `render.yaml` | Render 24/7 Web Service & Persistent Disk (`/data`) Deployment Blueprint |
| `ui.test.js`, `verification_and_expiry.test.js`, `webapp.test.js` | Automated Node.js Test Suites for UI, KHQR Verification, Expiry & Mini App APIs |

---

## 🚀 Quick Start

### 1. Prerequisites
- **Node.js:** v18+ / v20+ / v24+
- **Gemini API Key(s):** ពី [Google AI Studio](https://aistudio.google.com/) (ដាក់ក្នុង `backend/.env` បានច្រើន Keys: `GEMINI_API_KEY`, `GEMINI_API_KEY2`, ...)
- **Python 3.11 (Local AI Workers):** សម្រាប់ `audio-separator` (`UVR-MDX-NET-Voc_FT.onnx`), `openvino` (Intel Iris Xe / Arc GPU acceleration), `demucs`, `edge-tts`, `rapidocr-onnxruntime` និង `SenseVoice`
- **`yt-dlp` (Optional):** សម្រាប់ទំព័រ **Download** ទាញយកវីដេអូ + Subtitle ពី Bilibili / YouTube

### 2. 1-Click Start (Windows)
- Double-click **`start.bat`** ឬរត់ក្នុង PowerShell៖
  ```powershell
  .\dev.ps1
  ```
  - `-Fast`: រំលង dependency check
  - `-NewWindow`: បើក Backend & Frontend ក្នុង Terminal ដាច់ដោយឡែក
  - `-NoBrowser`: មិនបើក Browser ស្វ័យប្រវត្តិ

### 3. Manual / NPM Start

```powershell
# Run both Backend (5000) & Frontend (5175) from repo root
npm run dev

# Or start separately:
# Terminal 1 — Backend (http://localhost:5000)
cd backend
npm install
npm start

# Terminal 2 — Frontend (http://localhost:5175)
cd frontend
npm install
npm run dev
```

---

## 🔄 Standard Workflow

```mermaid
flowchart LR
    A["1. Download / Upload Series"] --> B["2. Draw OCR Zone & Set Character Matrix"]
    B --> C["3. Step 1: Script ខ្មែរ (Full / Fast / SRT)"]
    C --> D["4. Scan boy/girl + Step 2: Local Edge-TTS"]
    D --> E["5. Step 3: Auto-Fit Speed (<= 2.0x)"]
    E --> F["6. Step 4: Local OpenVINO Clean BGM (Smart/Full)"]
    F --> G["7. Studio Edit & Live/Proxy Preview"]
    G --> H["8. Export Studio (Separate / Merge / Auto-Split)"]
```

---

## 📡 Key API Endpoints

| Group | Method | Endpoint | Purpose |
|---|---|---|---|
| **System** | `GET` | `/api/health` | ពិនិត្យស្ថានភាព Backend, Models & Active Keys |
| **System** | `GET` | `/api/gemini/keys-status` | ពិនិត្យ Health / RPM / Quota របស់ Gemini Key Pool |
| **Series** | `GET` | `/api/series?summary=1` | ទាញបញ្ជី Series & ស្ថានភាពភាគទាំងអស់ (Lightweight) |
| **Download** | `POST` | `/api/download/start` | ចាប់ផ្តើមទាញយកវីដេអូ + Subtitle តាម `yt-dlp` |
| **SRT AI** | `POST` | `/api/srt-translator/start` | បកប្រែ `.srt` ជាខ្មែរតាម AI Skill & Story Profile |
| **Script** | `POST` | `/api/generate-script` | បង្កើត/បកប្រែ Script ខ្មែរ (`Full` / `Fast` / OCR-Zone-Only) |
| **Script** | `POST` | `/api/dubbing/import-subtitles` | Import file `.srt` / `.vtt` / `.json` / CSV |
| **Audio** | `POST` | `/api/audio/scan-speaker-gender` | រត់ `Scan boy/girl` (Auto `vocals.wav` + Hybrid Context) |
| **Audio** | `POST` | `/api/generate-audio` | បង្កើតសំឡេងខ្មែរ Local Edge-TTS (Single ឬ Batch) |
| **Audio** | `POST` | `/api/audio/autofit-speed` | Auto-Fit ល្បឿន & ជួសជុលការជាន់សំឡេង (`<= 2.0x`) |
| **Audio** | `POST` | `/api/audio/separate` | បំបែក Clean BGM លើម៉ាស៊ីនផ្ទាល់ (OpenVINO GPU / Demucs Smart & Full) |
| **Jobs** | `GET` | `/api/jobs/stream` | Unified SSE Stream សម្រាប់ Live Progress & Logs |
| **Video** | `POST` | `/api/render-video` | Export វីដេអូ 1 ភាគជា `.mp4` |
| **Video** | `POST` | `/api/render-batch` | Batch Export (Separate / Full-Movie Merge / Auto-Split) |

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Space` | Play / Pause Video |
| `Ctrl + B` or `S` | Split Selected Clip at Playhead |
| `Delete` / `Backspace` | Delete Selected Clip |
| `←` / `→` | Step Back / Forward 1 Second |
| `Ctrl + E` | Render & Export Dubbed Video |

---

## 🧪 Testing & Verification

```powershell
# Full verification gate (lint, Vite build, syntax checks, Python workers, 29 core test suites)
npm run check:all

# Core test suites only
npm run test:core

# All backend tests (242 suites)
npm test

# Frontend lint & production build
npm run lint:frontend
npm run build
```
