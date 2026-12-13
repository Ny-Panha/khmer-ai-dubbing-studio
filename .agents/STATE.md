# Khmer AI Dubbing Studio — Agent State

## Test Hygiene & Real-Data Rule

- **Zero Leftover Test Projects:** Tests MUST isolate temporary series/episode writes inside `os.tmpdir()` (or pass a temporary `projectsDir`) instead of `backend/uploads/projects/`. Any live test that writes a temporary folder or file MUST remove it in a `try/finally` block before exiting.
- **Use Existing Real Data Without Polluting:** Live Studio checks should use existing real project data. Back up and restore any modified `episode-data.json`; never leave dummy `series_*` / `test_*` folders or scratch scripts (`repro_*.cjs`, `verify_*.cjs`) behind.

## Last Session
- **Tool:** Antigravity IDE
- **Timestamp:** 2026-12-13 15:25 (UTC+7)
- **Branch:** `feat/srt-translator-english-source` (branched from `feat/srt-translator-quota-wait-retry`; added English & Mixed `.srt` -> Khmer translation with content-first language detection, parameterized prompts, English-name-aware verifier, and frontend language selector/badge)

## Summary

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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
- **Verification:** `node --check` + `node --test telegram_vip_bot/*.test.js` → **34/34 PASS**. Ready to push `telegram_vip_bot/` to `main` so Render (`telegram-vip-bot-hc12`) auto-deploys.

### 2026-12-12 17:08 — Auto-Keep Original Laughter / Non-Speech (`skipped_non_speech`) in Demucs Preview & Export ✅
- **Backend Export (`ffmpegService.js` + `nonSpeechVocalsOverlay.js`):**
  - `backend/utils/nonSpeechVocalsOverlay.js` (new): Extracts pure non-speech intervals (`skipped_non_speech`, `shouldSkipNonSpeechTts`, `isPureDescriptiveSoundLabel` with no Khmer TTS audio), trims away all spoken dialogue intervals (`±40ms` guard) and manually muted video clips, resolves sibling `vocals.wav`, and builds a smooth 40ms fade-in/out FFmpeg `volume=eval=frame` gate filter.
  - `backend/services/ffmpegService.js`: Mixes gated `vocals.wav` alongside `no_vocals.wav` + Khmer narration (`amix=inputs=3`) during Demucs exports (skipped under `youtubeSafeAudio`, `fightSfxOnly`, `soundMode=replace`, or `bgVolume <= 0.01`).
- **Frontend Live Preview (`speechIntervals.js`, `audioSyncUtils.js`, `usePlayerAudioSync.js`):**
  - Excludes pure non-speech clips from `buildSpeakingIntervals`, adds `buildNonSpeechVocalIntervals` with spoken-dialogue subtraction, and temporarily crossfades original `<video>` audio on (muting `cleanBgAudio` so BGM never doubles) during pure laughter/non-speech windows under Demucs Clean BGM (still strictly muted during spoken dialogue, YouTube Safe Audio, Custom BGM, or manual mute).
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-12 08:12 — Fixed Voice Switch Jumping Clip Position Backward Onto VOICE 2 ✅
- **Root Cause:** In `backend/services/ttsService.js` (`resolvePreservedAudioStart`), clips with `userCustomSpeed: true` (like `#152`) were reset from their placed `audioStartSec` back to `rawStartSec` (`268.00`), colliding with `#151` (`audioEndSec: 268.12`) and dropping `#152` onto VOICE 2. `singleClipVoiceHelpers.js` also accepted that reset `regenerated.audioStartSec`.
- **Fix:** Preserved `segment.audioStartSec` unconditionally on `options.voiceSwitch === true` in `backend/services/ttsService.js`, locked `committedStartSec = preservedAudioStartSec` in `frontend/src/hooks/audio-dubbing/singleClipVoiceHelpers.js`, recomputed `audioEndSec` cleanly in `voiceSwitchMetadata.js`, and added regression assertion in `backend/tests/single_clip_voice_switch_autofit.test.js`.
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-12 08:07 — Fixed `projectStorage.js` Stripping `voiceAudioVariants` & Auto-Fit Fields (Restored 0ms Voice Switching) ✅
- **Root Cause:** Compacting segments in `frontend/src/utils/projectStorage.js` (lines 1035–1040) dropped `voiceAudioVariants`, `deliveryVariants`, `autoStretch`, `autoFitted`, `autoStretched`, and `naturalAudioDuration` on every save/sync, wiping the client-side 0ms instant-switch cache (`variants: []`) and forcing slow backend FFmpeg roundtrips (`3–13s`) even when both voices were already generated.
- **Fix:** Preserved `voiceAudioVariants`, `deliveryVariants`, `naturalAudioDuration`, `autoStretch`, `autoFitted`, and `autoStretched` in `frontend/src/utils/projectStorage.js`.
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
- **Verification:** `npm run check:all` **ALL 6 GATES PASSED** (`179/179` core tests, Vite build, lint, syntax, Python workers).

### 2026-12-12 07:19 — Protected Manual User Voice Overrides During `ស្កេនភេទ` (`episodeGenderRescan.js`) ✅
- **Root Cause:** `backend/services/episodeGenderRescan.js` previously forced `userOverridden: false` and `voiceOverride: null` during gender rescan, wiping out manual clip voice edits on already-reviewed episodes (`EP 1–11`).
- **Fixes:**
  - `backend/services/episodeGenderRescan.js`: Added `isManualVoiceOverride`, `restorePreservedManualSegments`, and default `preserveManualOverrides = true` — manual voice edits are kept 100% untouched (voice, audioUrl, ttsStatus, speed) and skipped before Gemini API calls.
  - `backend/routes/scriptRoutes.js`: Passed `preserveManualOverrides: req.body?.overwriteManual !== true` and returned `preservedManualCount`.
  - `backend/tests/episode_gender_gemini_first.test.js` (6/6 PASS) & `backend/tests/male_female_speaker_detection_batch.test.js` (5/5 PASS): Added regression coverage for default manual-override protection and explicit `overwriteManual: true`.
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
- **Verification:** `oxlint --deny-warnings` (**0 warnings, 0 errors**), `11/11` gender rescan tests PASS, `npm run check:all` **ALL 6 GATES PASSED** (`179/179`).

### 2026-12-12 06:44 — Instant 0ms VoiceBank Hydration on `ស្កេនភេទ` (`POST /api/rescan-episode-gender`) ✅
- **Backend:**
  - `backend/services/episodeGenderVoiceBankHydrator.js` (new): Checks `khmer_tts_voice_bank` (`getCachedPhrase`) for every gender-switched/outdated `out_loud` clip (`km-KH-PisethNeural` / `km-KH-SreymomNeural`), copies cached MP3 locally into the episode `audio/` folder with provenance sidecar, and marks the clip `ttsStatus: "ready"`, `audioOutdated: false`, `audioGenerated: true` immediately (0ms Edge TTS call). Uncached clips remain `outdated` for Stage 2.
  - `backend/routes/scriptRoutes.js`: Wired `hydrateRescannedSegmentsFromVoiceBank` into `POST /api/rescan-episode-gender` and returned `hydratedFromVoiceBankCount` / `remainingOutdatedCount`.
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
- **Viewer-Friendly Dubbing Tone Lock (2026-12-13 15:30):** Removed harsh/vulgar `អញ / ហ្អែង / អា-insults / ងាប់អញហើយ` examples from `srtSkillPromptBuilder.js` (both ZH and EN instructions + Stage 1 schemas) and `SrtTranslatorPage.jsx` placeholder; replaced with sharp, watchable Khmer dubbing tone (`យើង / ឯង`, `ខ្ញុំ / ឯង`, teasing/sarcastic/scolding — `ឌឺ, លេងសើច, ថាឱ្យ` without vulgar cursing).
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
