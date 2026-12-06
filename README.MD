<div align="center">

# Khmer AI Dubbing Studio 🎬🇰🇭

**All-in-One Desktop-Style AI Video Dubbing, Multi-Episode Batch & Export Studio**  
*Built for Chinese-to-Khmer Drama Dubbing, Short Dramas, YouTube, TikTok & Facebook Reels*

![React 19](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)
![Vite 8](https://img.shields.io/badge/Vite-8-646CFF?style=flat-square&logo=vite&logoColor=white)
![Node.js + Express](https://img.shields.io/badge/Node.js-Express_4-339933?style=flat-square&logo=node.js&logoColor=white)
![FFmpeg](https://img.shields.io/badge/FFmpeg-Audio_&_Video-007808?style=flat-square&logo=ffmpeg&logoColor=white)
![Python AI Workers](https://img.shields.io/badge/Python-UVR_MDX_%7C_Demucs_%7C_SenseVoice-3776AB?style=flat-square&logo=python&logoColor=white)
![Tests](https://img.shields.io/badge/Backend_Tests-181_Suites-10B981?style=flat-square)

</div>

---

## ✨ Overview

**Khmer AI Dubbing Studio** គឺជា Web Studio បែប **CapCut Desktop Workspace** សម្រាប់បកប្រែ បញ្ចូលសំឡេងខ្មែរ AI បំបែកភ្លេង BGM ដើម កាត់តលើ Timeline និង Export វីដេអូជាភាគ ឬបូកជារឿងពេញដោយស្វ័យប្រវត្តិ។

- **Frontend:** React 19, Vite 8, Oxlint, `@tanstack/react-virtual`, Lucide Icons (`http://localhost:5175`)
- **Backend:** Node.js, Express 4, `@google/genai`, `fluent-ffmpeg`, `msedge-tts` / `node-edge-tts`, `pinyin-pro` (`http://localhost:5000`)
- **AI Workers (Python):** `audio-separator` (`UVR-MDX-NET-Voc_FT.onnx` on CPU / `BS-RoFormer` on CUDA), `demucs` (`htdemucs`), `edge-tts`, `SenseVoice` local ASR, Local Chinese OCR

---

## 🧭 Core Features (មុខងារពិតក្នុងប្រព័ន្ធ)

### 1. 📦 4-Step Batch Studio (គ្រប់គ្រង និងរត់រឿងភាគច្រើនភាគ)
រត់ស្វ័យប្រវត្តិ ឬជ្រើសភាគតាមជំហាននីមួយៗ ជាមួយ **Real-Time SSE Progress (`/api/jobs/stream`)** និងប៊ូតុង **Kill/Cancel** ភ្លាមៗ៖

| Step | មុខងារ | ព័ត៌មានលម្អិត |
|---|---|---|
| **1. Script ខ្មែរ** | ASR + OCR + Translation | Local Chinese OCR + SenseVoice ASR + Gemini Multi-Key Pool / OpenAI GPT (Dialogue Dubbing, Recap, OCR-Only SRT, ChatGPT SRT Bridge, Import/Export `.srt`) |
| **2. សំឡេង AI** | Khmer Neural TTS | Microsoft Edge Neural TTS (`km-KH-PisethNeural` ប្រុស / `km-KH-SreymomNeural` ស្រី), ស្គាល់ភេទតួអង្គស្វ័យប្រវត្តិ, Speaker Registry និង Provenance Cache |
| **3. Auto-Fit** | Zero-Overlap Sync | រៀបចំសំឡេងកុំឱ្យជាន់គ្នា (Left-gap borrow + Right-nudge + Auto-Stretch រហូតដល់ `2.0x`) និងផ្គុំ Master Narration (`ep_X_narration_khmer.mp3`) |
| **4. Clean BGM** | AI Vocal Separation | បំបែកសំឡេងចិនចេញពីភ្លេង BGM ដើម (`UVR-MDX-NET-Voc_FT.onnx` លើ CPU / `BS-RoFormer` លើ CUDA / `htdemucs` fallback) + Gentle vocal-bleed polish + Subtitle-hybrid restoration (Auto-activate លើ Live Preview, Proxy និង Export ភ្លាមៗ) |

---

### 2. 🎬 CapCut-Style Studio Workspace & 60fps Timeline
- **3-Panel Studio Layout:**
  - **Left Panel (Media & Script):** Import វីដេអូ, FFprobe Metadata, កែអត្ថបទសន្ទនា, ស្វែងរកឃ្លា, Re-translate តាមឃ្លា ឬទាំងអស់, ពិនិត្យតួអង្គ។
  - **Center Panel (Player Monitor):** គាំទ្រ **Live Preview**, **Proxy Preview** (FFmpeg pre-rendered preview), និង **Rendered Preview**; ប្តូរ Aspect Ratio (`16:9` Landscape / `9:16` Vertical + Smart Reframe Keyframes) និង Live Subtitle Overlay។
  - **Right Panel (Inspector, Audio & Export):**
    - **Single-Clip Voice Inspector:** ដូរសំឡេងតួប្រុស/ស្រី 1-Click ជាមួយ **Fire-and-Forget Background Queue** (auto-retry មិនជាប់គាំង UI) និងប៊ូតុងស្តាប់សាកល្បងផ្ទាល់។
    - **Instant Clip Speed:** សារ៉េល្បឿននិយាយភ្លាមៗលើ Timeline (`playbackRate` + FFmpeg `atempo` ពេល Export ដោយមិនបាច់ regen TTS ឡើងវិញ)។
- **Virtualized Multi-Track Timeline:**
  - **Canvas Waveform Renderer** (`<canvas>` cached waveform សម្រាប់ Voice, Clean BGM និង Ad audio) + Lazy Video Filmstrip។
  - Tools: `Split Clip (Ctrl+B)`, `Auto-Cut by Subs`, `Bridge Gaps`, `Mute Original Clip`, `Delete (Del)`, Zoom Slider, Drag/Trim និង 60fps Playhead Scrubbing។

---

### 3. 🎚️ Audio Mixing, Visual Branding & Anti-Theft
- **Audio Engine:**
  - **Auto Clean BGM:** ពេលភាគណាមាន `no_vocals.wav` ប្រព័ន្ធបិទសំឡេងចិនដើម ហើយចាក់ Clean BGM ស្វ័យប្រវត្តិ (លើកលែងតែបើក Custom BGM ឬ YouTube Safe Audio)។
  - **Custom BGM (Loop):** Upload ភ្លេងផ្ទាល់ខ្លួន Loop ពេញវីដេអូ។
  - **Smart Ducking & Gain:** សារ៉េ BGM Volume (`0%–200%`) និង Khmer Voice Volume (`0%–200%`) ជាមួយ Web Audio Limiter + FFmpeg `alimiter`។
  - **Modes:** Smart Ducking, Fight SFX Mode, និង **YouTube Safe Audio** (បិទភ្លេងដើម 100%)។
- **Subtitles & Visual Overlays:**
  - Burned Khmer Subtitles (`Khmer OS Battambang` / `Kantumruy Pro`) ជាមួយ Style (`Banner`, `Pill`, `Cinema`), ពណ៌ និងទំហំអក្សរ។
  - **YouTube Transform (3-Scope: Episode / Folder / Global):** Mirror Flip, Zoom (`1.0x–1.15x`), Color Grade។
  - **Branding & Monetization:** Global Logo Overlay, Anti-Theft Marquee Ticker, Watermark, Corner Mask, Sponsor Overlay និង Video Ads Insertion លើ Timeline។

---

### 4. 🚀 Export Studio & Telegram Export
- **Export Studio (`BatchExportStudioModal`):**
  - Export ជា **ភាគដាច់ដោយឡែក** ឬ **បូកជារឿងពេញ (Full-Movie Merge)** ជាមួយ FFmpeg hardware-assisted rendering, Aspect Ratio (`16:9` / `9:16`) និង Video Edit Settings sync។
  - Hierarchical Audio Sync batching (ការពារ Windows CLI limit សម្រាប់វីដេអូវែង 150–500+ ឃ្លា) + explicit MP3 demuxer guard (`-f mp3`)។
- **Telegram Integration:**
  - `TelegramSmartExportPanel` ក្នុង Dashboard + `telegram_vip_bot/` companion bot។

---

### 5. ⚡ Multi-Key AI Pool & Storage Architecture
- **Gemini Multi-Key Pool (`geminiKeyManager.js`):** គាំទ្រ `GEMINI_API_KEY` ច្រើន Keys, Auto-rotation ពេលជួប `429` / `503` / `504` ជាមួយ Exponential Backoff, Live `.env` Hot-Reload និង **Keys & Quota Health Modal**។
- **OpenAI GPT Translator (Optional):** គាំទ្រ OpenAI API keys ជាជម្រើសបកប្រែបន្ថែម។
- **Split Episode Storage (`episodeService.js`):** រក្សាទុកទិន្នន័យដាច់ដោយឡែកតាមភាគ (`episode-data.json`) + lightweight `/api/series?summary=1` ដើម្បីឱ្យ Dashboard លឿនទោះមាន 55+ ភាគ។

---

## 🏗️ Project Structure

```text
khmer_ai_dubbing_studio/
├── backend/
│   ├── middleware/
│   │   └── mediaStream.js                  # HTTP 206 Range Streaming + Thumbnail Cache Headers
│   ├── models/
│   │   ├── segmentModel.js                 # Segment Schema & Validation
│   │   ├── speakerRegistry.js              # Speaker Gender Detection & Voice Mapping
│   │   └── timestampUtils.js               # SRT/Timecode Parsers
│   ├── routes/
│   │   ├── audioRoutes.js                  # TTS, Auto-Fit, Clean BGM Separation & Sync
│   │   ├── jobRoutes.js                    # Batch Queue, SSE Stream (/api/jobs/stream) & Repair
│   │   ├── scriptRoutes.js                 # Script Generation, Retranslate & SRT Import
│   │   ├── seriesRoutes.js                 # Series, Episodes & Timeline Persistence
│   │   ├── systemRoutes.js                 # Health, Key Pool Status, Quota & Uploads
│   │   └── videoRoutes.js                  # Metadata, Thumbnails, Render, Batch Export & Framing
│   ├── services/
│   │   ├── ffmpeg/                         # Modular FFmpeg Helpers (Mix, Probe, Subtitles, Ads)
│   │   ├── ocr/                            # Local Chinese OCR Service
│   │   ├── pipeline/                       # Multi-Stage Dubbing Pipeline & Stages
│   │   ├── audioSeparationService.js       # UVR-MDX-NET / BS-RoFormer / Demucs Manager
│   │   ├── batchExportService.js           # Separate & Merged Batch Video Exporter
│   │   ├── episodeService.js               # Split Episode Storage & Disk Hydration
│   │   ├── ffmpegService.js                # Core Video/Audio Render Engine
│   │   ├── geminiKeyManager.js             # Multi-Key Pool & .env Hot-Reload
│   │   ├── geminiService.js                # Gemini Multimodal & Translation Client
│   │   ├── openaiClientService.js          # Optional OpenAI GPT Translator
│   │   ├── proxyPreviewService.js          # Pre-rendered Proxy Preview Builder
│   │   ├── sourceProxyService.js           # Lightweight Source Proxy Generator
│   │   ├── ttsService.js                   # Edge Neural TTS + Provenance Cache
│   │   └── repairBrokenService.js          # Broken Segment Auto-Heal Service
│   ├── workers/
│   │   ├── demucs_worker.py                # audio-separator (Voc_FT / BS-RoFormer) & Demucs
│   │   ├── edge_tts_worker.py              # Python Edge TTS Worker
│   │   ├── local_chinese_ocr_worker.py     # Local Chinese Subtitle OCR
│   │   ├── sensevoice_worker.py            # Local SenseVoice ASR Worker
│   │   └── cue_visual_probe.py             # Visual Cue Verification Worker
│   ├── tests/                              # 181 Automated Node Test Suites
│   ├── server.js                           # Express Server Entrypoint (Port 5000)
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   │   ├── common/                     # Shared UI (Confirm Dialog, Smooth Sliders)
│   │   │   ├── dashboard/                  # Batch Studio, Export Studio, Jobs, Keys, Telegram
│   │   │   ├── layout/                     # Sidebar Navigation & App Shell
│   │   │   ├── media/                      # Media Library, Dubbing Mode & Script Review
│   │   │   ├── player/                     # Video Player, Audio Sync, Sponsor & Transform UI
│   │   │   ├── timeline/                   # Virtualized Multi-Track Timeline & Canvas Waveforms
│   │   │   └── voice/                      # Audio Ducking, Clip Inspector & Export Settings
│   │   ├── features/dubbing-runner/        # Episode & Batch Step Runners
│   │   ├── hooks/                          # Playback, Audio Dubbing, Render, Proxy & Series Hooks
│   │   ├── services/                       # API Clients & SSE Step Progress Stream
│   │   └── utils/                          # Audio Sync, Voice Switch Queue, Storage, Waveforms
│   ├── vite.config.js                      # Vite 8 Dev Server (Port 5175, Proxy -> Port 5000)
│   └── package.json
├── telegram_vip_bot/                       # Companion Telegram VIP Delivery Bot
├── dev.ps1                                 # PowerShell Dev Launcher
├── start.bat                               # Windows 1-Click Launcher
└── README.MD
```

---

## 🚀 Quick Start

### 1. Prerequisites
- **Node.js:** v18+ / v20+ / v24+
- **Gemini API Key(s):** ពី [Google AI Studio](https://aistudio.google.com/) (ដាក់ក្នុង `backend/.env` បានច្រើន Keys: `GEMINI_API_KEY`, `GEMINI_API_KEY2`, ...)
- **Python 3.11 (Optional សម្រាប់ AI Workers):** សម្រាប់ `audio-separator` (`UVR-MDX-NET-Voc_FT.onnx`), `demucs`, `edge-tts`, `SenseVoice` ASR និង Local OCR

### 2. 1-Click Start (Windows)
- Double-click **`start.bat`** ឬរត់ក្នុង PowerShell៖
  ```powershell
  .\dev.ps1
  ```
  - `-Fast`: រំលង dependency check
  - `-NewWindow`: បើក Backend & Frontend ក្នុង Terminal ដាច់ដោយឡែក
  - `-NoBrowser`: មិនបើក Browser ស្វ័យប្រវត្តិ

### 3. Manual Start

```powershell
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
    A["1. Upload / Split Video"] --> B["2. Script ខ្មែរ (OCR + ASR + Gemini)"]
    B --> C["3. សំឡេង AI (Edge Neural TTS)"]
    C --> D["4. Auto-Fit (2.0x Sync + Master Audio)"]
    D --> E["5. Clean BGM (UVR Voc_FT / Demucs)"]
    E --> F["6. Studio Edit & Preview (Live / Proxy)"]
    F --> G["7. Export Studio (Separate or Full Merge MP4)"]
```

---

## 📡 Key API Endpoints

| Group | Method | Endpoint | Purpose |
|---|---|---|---|
| **System** | `GET` | `/api/health` | ពិនិត្យស្ថានភាព Backend, Models & Active Keys |
| **System** | `GET` | `/api/gemini/keys-status` | ពិនិត្យ Health / RPM / Quota របស់ Gemini Key Pool |
| **Series** | `GET` | `/api/series?summary=1` | ទាញបញ្ជី Series & ស្ថានភាពភាគទាំងអស់ (Lightweight) |
| **Script** | `POST` | `/api/generate-script` | បង្កើត/បកប្រែ Script ខ្មែរពីវីដេអូ |
| **Script** | `POST` | `/api/dubbing/import-subtitles` | Import file `.srt` / `.vtt` / `.json` |
| **Audio** | `POST` | `/api/generate-audio` | បង្កើតសំឡេងខ្មែរ Edge TTS (Single ឬ Batch) |
| **Audio** | `POST` | `/api/audio/autofit-speed` | Auto-Fit ល្បឿន & ជួសជុលការជាន់សំឡេង (`<= 2.0x`) |
| **Audio** | `POST` | `/api/audio/separate` | បំបែក Clean BGM (`UVR-MDX-NET-Voc_FT` / `BS-RoFormer` / `Demucs`) |
| **Jobs** | `GET` | `/api/jobs/stream` | Unified SSE Stream សម្រាប់ Live Progress & Logs |
| **Video** | `POST` | `/api/render-video` | Export វីដេអូ 1 ភាគជា `.mp4` |
| **Video** | `POST` | `/api/render-batch` | Batch Export (ដាច់ដោយឡែក ឬ បូកជារឿងពេញ) |
| **Video** | `GET` | `/api/download-export` | ទាញយក file `.mp4` ដែលបាន Export |

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Space` | Play / Pause |
| `Ctrl + B` / `⌘ + B` | Split Clip ត្រង់ Playhead |
| `Delete` / `Backspace` | លុប Clip ដែលបានជ្រើស |
| `←` / `→` | រំកិល Playhead ថយក្រោយ / ទៅមុខ |

---

## 🧪 Testing & Verification

```powershell
# Backend tests (181 suites)
cd backend
npm test

# Frontend lint & production build
cd frontend
npm run lint
npm run build
```
