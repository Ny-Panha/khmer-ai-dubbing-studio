# Khmer Translation Regression Audit — Clip #148

- **Date**: 2026-11-29 (audit only — no production code, data, or cache was modified)
- **Branch / HEAD**: `chore/full-project-cleanup` @ `9df6ad2`
- **Project**: `backend/uploads/projects/«ជាតិថ្មី_អូនមិនបោះបង់បងទៀតទេ»/` → `ep_1`
- **Chinese source**: `一会让你家司机送我们出去好不好` (OCR variants: `会让…`, `一会让…`, `一会儿让…`)
- **Reported broken Khmer**: `ជូនទៅទេ?`

## 1. Verdict

**Exact root cause:** the post-TTS **Auto-Shorten pass** (`autoShortenOverflowingSegments`) rewrote a correct, complete Stage 6 translation into a fragment. For a 0.4 s slot it asks Gemini for **≤ 6 Khmer characters**, and then accepts any rewrite that is merely *shorter in text and in audio duration*. There is **no meaning/completeness guard**, so `ឲ្យតៃកុុងផ្ទះបងជូនទៅល្អទេ?` (26 chars) became `ជូនទៅទេ?` (8 chars, ~31% retained — subject "driver" and object dropped).

**Contributing upstream cause (not the text mutation itself):** Stage 3 OCR split **one on-screen subtitle line into 5 micro-cues** (#146–#150, 0.35–0.6 s each) because the RapidOCR reads alternate between `会让…` / `一会让…` / `一会儿让…`, and the Stage 3 merge pass only merges **exact** normalized matches. These artificial 0.35–0.6 s slots are what forced Auto-Shorten into the impossible ≤ 6–9 char budget.

**Not the cause (verified):** OCR text content, Stage 6 Gemini translation, `condenseKhmerDialogue`, translation cache `v3_ctx`, Stage 7 validation, Stage 8 timing, Retranslate Single/All, Auto-Compact, frontend persistence.

**Regression commit:** **Not verifiable as a regression inside `7fdfa85 … HEAD`.** Both mechanisms predate `7fdfa85`:

| Mechanism | Introduced in | Ancestor of `7fdfa85`? |
|---|---|---|
| `autoShortenOverflowingSegments` + `maxKhmerChars = max(6, floor(slot*15))` + `audioRoutes.js` caller | `50df491` | yes (`git merge-base --is-ancestor` → 0) |
| Stage 3 exact-only merge (`isExactChineseSubtitleMatch`, gap ≤ 0.25 s) | `7e49635` | yes |

The `maxKhmerChars` formula is byte-identical at `7fdfa85`, `368f356`, `e2a2b23`, `918a759`, `ccc0918`, and `HEAD`. Later commits only touched the area without changing the logic: `7fdfa85` added the expressive-sounds rule to the shorten prompt, and `ccc0918` added safe re-TTS file handling and an `isAccepted` file-existence check. The failure is a **latent defect**. It showed up on this episode because of the OCR micro-fragmentation.

## 2. Stage-by-stage trace (Clip #148, `sourceCueId: cue_0_25220_148`)

| # | Stage | Evidence (file / artifact) | Khmer text after stage |
|---|---|---|---|
| 1 | OCR (Stage 3) | `cache/ocr_…_ep_1_source_mp4_…_hybrid.json` rawObservations 252.3 s / 252.4 s `会让你家司机送我们出去好不好` (rapidocr, conf 0.996); visualSegment `cueIndex 327`, 252.2→252.6 s (0.4 s); `verified_chinese_cues.json` same | — (Chinese correct but **fragmented**) |
| 2 | Stage 6 translate | `cache/translation/tr_4a99717d5b341b30.json` (`schemaVersion: v3_ctx`, written 16:15:17Z) | `ឲ្យតៃកុុងផ្ទះបងជូនទៅល្អទេ?` ✅ complete |
| 3 | `condenseKhmerDialogue` | `stage6PromptAndConsistency.js` L1654–1682 — filler regexes do not match; repro returns the input unchanged for maxWords 0/2/3/6 | `ឲ្យតៃកុុងផ្ទះបងជូនទៅល្អទេ?` (unchanged) |
| 4 | Cache / checkpoint | all 4 `v3_ctx` entries for the 3 Chinese variants hold the full text; translation checkpoint has no truncated entry | unchanged |
| 5 | Stage 7–8 | `stage7_translateAndValidateKhmer.js` L93–95 only copies text across aliases; `stage8_validateSubtitleTiming.js` L50–52 skips de-dup for distinct `sourceCueId`s | unchanged |
| 6a | First TTS (16:37:07Z) | `audio/ep_ep_1_seg_148_…_base1x_4bce027d.json` `text` = full sentence, raw 1.993 s; `…_voice_d8e6bdb8.json` fit @1.5× = **1.329 s** vs slot 0.4 s → overflow 0.929 s | full sentence ✅ |
| **6b** | **Auto-Shorten (16:38:04Z)** ← **FIRST BAD POINT** | `audio/ep_ep_1_seg_148_…_base1x_12920225.json` `text: "ជូនទៅទេ?"` 0.773 s; `…_voice_c549f3c0.json` 0.515 s @1.5×; `series.json` seg 148 `autoShortenedFrom: "ឲ្យតៃកុុងផ្ទះបងជូនទៅល្អទេ?"` | **`ជូនទៅទេ?`** ❌ |
| 7 | `audioRoutes.js` persistence | L1019–1035 writes `updatedSegments` into `series.json` under the series mutex | `ជូនទៅទេ?` persisted |
| 8 | Retranslate / Auto-Compact | seg 148 has **no** `translationStyle` field, and `autoCompacted` is not set → `retranslate-all` / compact never ran on it (`scriptRoutes.js` L375–464, `geminiService.js` L1480+) | n/a |
| 9 | Frontend | no frontend write of `khmerText` involved: the value equals `autoShortenedFrom`'s rewrite and its audio provenance `textHash`. `runSingleVoice` (`singleEpisodeRunners.js` L293+) only triggers the backend TTS route | n/a |

**Which caller ran Auto-Shorten:** the dubbing job `job_1795881758673_b6dc5bc7` finished at 16:15:23Z. The first TTS ran at 16:37:07Z and the shortened TTS at 16:38:04–16:38:14Z, about 22 minutes after the job ended. That strongly indicates the **`audioRoutes.js` batch TTS route** (L976–1008: `generateBatchSegmentsAudio` → `autoShortenOverflowingSegments`), not the pipeline Stage 9 caller (`stage9_generateSegmentTTS.js` L771–786). Both callers share the same defective function. *(Inference from timestamps. No server log was retained to prove it directly.)*

### Surrounding clips #145–#154

| id | slot (s) | Chinese | Stage 6 Khmer | Persisted Khmer | Auto-shortened? |
|---|---|---|---|---|---|
| 145 | 1.8 | 小宝带你出门走吧 | នាំអូនចេញទៅក្រៅទៅ | same | no |
| 146 | 0.6 | 会让你家司机送我们出去好不好 | ឲ្យតៃកុុងផ្ទះបងជូនទៅល្អទេ? | តៃកុងជូនទៅទេ? | **yes** (max 9 chars) |
| 147 | 0.6 | 一会让你家司机送我们出去好不好 | (same) | តៃកុងជូនទៅទេ? | **yes** |
| **148** | **0.4** | 会让你家司机送我们出去好不好 | (same) | **ជូនទៅទេ?** | **yes (max 6 chars)** |
| 149 | 0.6 | 一会让你家司机送我们出去好不好 | (same) | តៃកុងជូនទៅទេ? | **yes** |
| 150 | 0.35 | 一会儿让你家司机送我们出去好不好 | (same) | **ជូនទៅទេ?** | **yes (max 6 chars)** |
| 151 | 1.2 | 杨叔叔已经回家了 | លោកពូ យ៉ាង ត្រឡប់ទៅផ្ទះបាត់ហើយ | same | no |
| 152 | 0.85 | 好 | បាទ/ចាស | same | no |
| 153 | 1.0 | 谢谢小乖 | អរគុណហើយកូនសម្លាញ់ | same | no |
| 154 | 1.6 | 小宝已经很久很久 | យូរណាស់មកហើយ | same | no |

#147–#150 also carry a Stage 7–8 `POTENTIAL_DUPLICATE_TRANSLATION` warning. It correctly signals the OCR fragmentation, but nothing acts on it.

Episode-wide, **19 segments** carry `autoShortenedFrom`. Other lossy examples: #72 `ឬមួយអាប្អូន លូ ជីងហេង នោះហ៊ានធ្វើបាបកូនទៀតហើយ?` → `ធ្វើបាបទៀត?` (0.4 s), #98 → `ភ័ន្តច្រឡំ` (0.35 s), #175 → `មានតែអូន!` (0.35 s). This is systemic, not unique to #148.

## 3. Exact code locations

| File | Lines | Role in failure |
|---|---|---|
| `backend/services/pipeline/stages/stage9_generateSegmentTTS.js` | 58–63 | Slot is clamped to the gap until the next cue start (0.4 s for #148, because #149 starts at 252.6 s) |
| same | **78** | `maxKhmerChars: Math.max(6, Math.min(70, Math.floor(slotSec * 15)))` → **6 chars** for 0.4 s |
| same | 131–152 | Prompt demands 30–50% shorter **and** strict ≤ `maxKhmerChars` |
| same | **202** | Only text guard: `rewritten.length >= currentKhmer.length` → skip. **No minimum-retention check** |
| same | **233** | Accepts if new audio is shorter (`newDur < c.actualDur`) |
| same | 236–247 | Overwrites `khmer` / `khmerText` / `khmerTranslatedText`; stores `autoShortenedFrom` |
| `backend/routes/audioRoutes.js` | 976–1008 | Batch TTS caller (runs unless `autoStretch === false`, the disable flags, or custom speed) |
| `backend/routes/audioRoutes.js` | 1019–1035 | Persists the rewritten text to `series.json` |
| `backend/services/pipeline/stages/stage3_extractChineseSubtitles.js` | 1764–1811 (1774) | Exact-only adjacent merge → micro-fragments (contributing) |
| `backend/services/pipeline/stages/stage3VisionBatchRunner.js` | 223–227 vs 247–268 | `isExactChineseSubtitleMatch(A,B)=false`, but `areChineseTextsEquivalent(A,B)=true` for these variants |

## 4. Isolated reproduction

The script is `C:/Users/nhastar/.gemini/antigravity/brain/34b98560-1a27-4eba-bba0-8a45f1c132dd/scratch/repro_clip148.js`. It uses a mock Gemini client with no network, writes only to `os.tmpdir()`, and cleans up after itself.

Output:

```
exact(A,B)= false  equivalent(A,B)= true
exact(B,C)= false  equivalent(B,C)= true
condenseKhmerDialogue(full, 0/2/3/6) → unchanged = true
#150 slot=0.35s audio=1.33s overflow=0.979s maxKhmerChars=6 currentLen=26
#148 slot=0.4s  audio=1.33s overflow=0.929s maxKhmerChars=6 currentLen=26
#146/#147/#149 slot=0.6s maxKhmerChars=9
maxKhmerChars in prompt for #148: 6
shortenedCount= 5
#148: "ឲ្យតៃកុុងផ្ទះបងជូនទៅល្អទេ?" -> "ជូនទៅទេ?"
#150: "ឲ្យតៃកុុងផ្ទះបងជូនទៅល្អទេ?" -> "ជូនទៅទេ?"
```

This confirms that the function accepts a 31%-retention fragment without objection, using the exact budget that the on-disk data implies.

## 5. Minimal proposed fix (NOT implemented)

**One file, one function:** `stage9_generateSegmentTTS.js` → `autoShortenOverflowingSegments`, right after L202. Add a meaning-retention guard for non-Hanzi rewrites, and leave everything else unchanged:

```js
// after: if (!c.hasHanzi && rewritten.length >= c.currentKhmer.length) continue;
const MIN_RETENTION = 0.4; // never keep < 40% of the original spoken Khmer
if (!c.hasHanzi && rewritten.length < Math.ceil(c.currentKhmer.length * MIN_RETENTION)) {
  continue; // keep the complete translation; speed-fit/overflow is preferable to a meaningless fragment
}
```

Effect on this data: #148/#150 (8/26 = 31%) are **rejected** and keep the full sentence plus the existing 1.5× fit audio. #146/#147/#149 (13/26 = 50%) are still accepted. The Hanzi-leak rescue path (`c.hasHanzi`) is untouched.

**Optional follow-ups, deliberately out of minimal scope (each needs its own review):**

1. Skip candidates where `maxKhmerChars < 10` (slot < ~0.67 s) instead of prompting for an impossible budget.
2. Stage 3: merge adjacent cues when `areChineseTextsEquivalent` holds **and** gap ≤ 0.05 s **and** no verified-empty frame in between. This would collapse #146–#150 into one ~2.8 s cue. Higher risk: it touches `sourceCueId` minting and the OCR caches.
3. Stage 6 output contains a Gemini typo, `តៃកុុង` (doubled `ុ`). Cosmetic, separate issue.

**Existing data repair (not done):** the 19 affected segments still hold the original text in `autoShortenedFrom`. A targeted restore plus a re-TTS of only those segments is possible after the fix lands.

## 6. Required regression tests

Add these to `backend/tests/` (for example a new file `auto_shorten_meaning_retention.test.js`):

1. **Clip #148 fixture**: a 26-char Khmer sentence with slot 0.4 s, and a mock Gemini returning `ជូនទៅទេ?`. Expect `shortenedCount === 0` and `khmerText` unchanged, with no `autoShortenedFrom`.
2. **Acceptable condense still works**: slot 0.6 s with mock `តៃកុងជូនទៅទេ?` (50%). Expect the rewrite accepted and `autoShortenedFrom` set.
3. **Hanzi rescue unaffected**: `currentKhmer` contains Hanzi and the mock returns a short Khmer string. Expect it accepted regardless of retention.
4. **Boundary**: retention exactly 40% is accepted; 39% is rejected.
5. **Both callers**: assert that `audioRoutes.js` and the `stage9_generateSegmentTTS.js` pipeline path both route through the guarded function (source-level assertion, as in the existing tests).
6. **No-collateral check**: the existing suites `stage9_tts_findings.test.js` (Test 5), `expressive_vocalization_translation.test.js` (Stage 9 auto-shorten), and `subtitle_sync_and_zero_overlap_fixes.test.js` still pass.
7. *(If follow-up 2 is adopted)*: the Stage 3 fixture `会让…`/`一会让…`/`一会儿让…` with contiguous timestamps merges into 1 cue, while `我相信你`/`我不相信你` stays separate.
