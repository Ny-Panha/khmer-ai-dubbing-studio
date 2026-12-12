---
name: srt-khmer
description: >-
  Create, translate, repair, and verify studio-ready Khmer dubbing SRT subtitle files
  (SRT-KHMER/*.km.srt) from Chinese SRT sources (zh-Hans / zh-Hant) for Khmer AI Dubbing
  Studio. Use whenever the user asks to translate an SRT to Khmer, build a .km.srt dubbing
  script, compare zh-Hans vs zh-Hant subtitles, fix Chinese ASR homophones, adapt spoken
  Khmer voice/emotion to a specific movie or drama genre, or validate a Khmer SRT against
  backend/utils/translationQuality.js and Edge TTS clean-speech gates.
---

# SRT-Khmer — Studio Khmer Dubbing SRT Skill

Produces broadcast-ready, lip-sync-friendly, **real-human spoken Khmer** `.km.srt` dubbing scripts inside `SRT-KHMER/` with **100% cue & timestamp parity**, **genre-accurate acting voice**, **Edge TTS clean-speech compliance**, and **0 studio quality-gate errors**.

---

## 1. Source Inspection & Base Selection

1. Locate all source `.srt` files provided or referenced by the user (`*.zh-Hans.srt`, `*.zh-Hant.srt`, or single Chinese `.srt`).
2. If both `zh-Hans` and `zh-Hant` exist, compare them programmatically before translating:
   - Total cue count, empty cues, timestamp range, and garbled bleed-over / duplicated lines.
   - Choose the cleanest file (typically `zh-Hans.srt`) as the **authoritative base** for cue indices and timestamps, and use the secondary file only to disambiguate Chinese ASR homophones.
3. Determine the output path inside `SRT-KHMER/`:
   - Convention: `SRT-KHMER/<VideoIdOrSlug>_<ShortEnglishTitle>.km.srt` (or the exact filename requested by the user).
   - Format strictly as **UTF-8 without BOM** and **LF (`\n`)** line endings.

---

## 2. Pre-Translation Story Profile, Genre Lock & Glossary

Before translating cue #1, scan the source SRT to lock **TWO mandatory artifacts** (pass both verbatim to every chunk/subagent so tone and names never drift across 1,000–3,000+ cues):

### 2A. Story Genre & Cast Voice Sheet (MANDATORY)
Identify the story's **primary + secondary genre** and map every recurring character's **gender, role, personality, and default pronoun pair** (so male speakers ALWAYS use `បាទ`, female speakers ALWAYS use `ចាស`, and relationships stay consistent from cue #1 to the finale).

### 2B. Locked Proper-Noun & Homophone Glossary
- **Character Names (Capitalized Spaced Hanyu Pinyin — NO tone marks):**
  - Always put a space between surname and given name or reduplicated pet name so Khmer Edge TTS pronounces every syllable cleanly:
    - `林峰` → `Lin Feng`, `苏梅` → `Su Mei`, `章菁菁` → `Zhang Jingjing`, `沧澜` → `Cang Lan`, `灿灿` → `Can Can` (NEVER glue like `Linfeng` or `Cancan`).
  - **NEVER keep Pinyin tone diacritics** (`Lín Fēng` ❌ → `Lin Feng` ✅; blocked by `PINYIN_DIACRITIC`).
  - **Avoid single-syllable English stopword collisions** (e.g., never leave standalone `He`, `She`, `Man`, `Can`, `Big`, `Run` — attach a Khmer title like `លោក He` or use full Spaced Pinyin `He Ming`).
  - Translate titles/honorifics into natural Khmer attached to the Pinyin name:
    - `林总` → `លោកប្រធាន Lin`, `林峰哥哥` → `បងប្រុស Lin Feng`, `师兄` → `សិស្សច្បង`, `长老` → `ព្រឹទ្ធាចារ្យ`.
- **Chinese ASR Homophone Correction (in story context):**
  - Catch and normalize ASR sound-alike glitches consistently (e.g., `两仪`→`两亿`, `吾妻`→`武器`, `站立`→`战力`, `密集`→`秘籍`, `作假`→`座驾`, `道器`→`刀气`, `铜戒`→`同阶`, `一级`→`以及`, `沧澜`/`苍兰`/`苍蓝` → `Cang Lan`).
- **Chinese-to-Khmer Large Numbers (Zero Drift):**
  - `1万` = `1 ម៉ឺន` · `10万` = `10 ម៉ឺន` · `100万` = `1 លាន` · `1亿` = `100 លាន` · `2亿` = `200 លាន` · `10亿` = `1 ពាន់លាន` · `18,900万` = `189 លាន`.
- **Whitelisted English Brand / Tech / Rank Terms ONLY:**
  - Allowed in English: `WeChat`, `TikTok`, `Douyin`, `WiFi`, `VIP`, `SVIP`, `CEO`, `CFO`, `COO`, `CTO`, `HR`, `PR`, `App`, `Live`, `QR`, `Facebook`, `YouTube`, `Telegram`, `iPhone`, `CCTV`, `ICU`, `DNA`, `GPS`, `ATM`, `SMS`, `Email`, `B1/B2/B3/F1/V1/V2/SS/SSS/SR/SSR/UR/NPC/PK/KO` (full whitelist in [translationQuality.js](../../../backend/utils/translationQuality.js)).
  - **CRITICAL EDGE TTS RANK "A" RULE:** NEVER write standalone Latin `A` adjacent to Khmer (e.g., `កម្រិត A` ❌) because Edge TTS mispronounces English `"A"` as `"S"`. Write **`កម្រិត អា`** (matches `ttsService.js`) or **`កម្រិត អេ`** instead (enforced by `TTS_RANK_A_BUG`).
  - **ALL foreign hotels, restaurants, places, companies, fabrics, and non-whitelist loanwords MUST be in pure Khmer script** (`科尔顿大饭店` → `សណ្ឋាគារកូលតុន`, `朋友圈` → `ផុសក្នុង WeChat` — NEVER `Moments` or `Hilton`).

---

## 3. Genre-by-Genre Acting Playbook (`ប្រភេទរឿង ១ៗ — និយាយម៉េចបានសម`)

**CORE PRINCIPLE:** Translate like a **Cambodian voice actor speaking live on set**, NOT a translator reading a textbook. Match vocabulary, rhythm, slang density, and pronouns to the exact genre:

| Genre (`ប្រភេទរឿង`) | Acting Vibe & Spoken Style | Pronouns & Signature Expressions |
| :--- | :--- | :--- |
| **1. Action / Mecha / Cultivation / System / Face-Slapping** (`ប្រយុទ្ធ / គ្រឿងយន្ត / ហ្វឹកវិជ្ជា / ប្រព័ន្ធ / ទះមុខពួកឈ្លើយ`) | High-energy, sharp, punchy, badass, witty trash-talk. Rivals & bullies talk rough and arrogant; protagonist claps back cool & fearless; funny allies/elders drop playful teasing; AI System stays crisp & clean. | Rivals/Fights: `អញ / ហ្អែង / អាគ្មានបានការ / អាឡប់ / ម៉េចហា? / សាកមើលទៅ! / ទៅៗ អញមិនដឹងទេ!` · Elders: `យើង / ឯង / អាល្អិត` · Respectful: `ខ្ញុំ / ព្រឹទ្ធាចារ្យ / មេបញ្ជាការ` · System AI: `ប្រព័ន្ធ... / សូមអបអរសាទរ...` |
| **2. Modern Urban / CEO / Revenge / Rich vs Poor** (`សម័យទំនើប / លោកប្រធាន / សងសឹក / អ្នកមានមើលងាយអ្នកក្រ`) | Sharp social contrast! Snobby rich villains drip with sarcasm & contempt; calm billionaire/protagonist speaks cool & lethal; workplace scenes sound like real Phnom Penh office Khmer. | Snobby villains: `អាអ្នកក្រ / មានលុយទិញដែរអ្ហេ? / មើលមុខខ្លួនឯងផង! / ថោកទាបម៉្លេះ!` · Office/Boss: `លោកប្រធាន / បាទ / ចាស / អត់ទាន់រួចទេ` · Revenge clap-back: `ស្មានថាអញអត់ហ៊ានមែនអី?! / ចាំមើលទៅ!` |
| **3. School / Campus / Youth Comedy / Rom-Com** (`សាលារៀន / សិស្ស / កំប្លែងស្នេហា`) | Super lively, bouncy, teasing, playful roasting between friends and classmates — like real Cambodian students joking around. | Friends/Classmates: `ឯង / អញ / គ្នា / នែ៎ / វើយ / អានេះ ហ្អែងបែកមែនហា! / កុំមកបោកគ្នា! / ជោរម៉្លេះវើយ! / ចប់បាត់!` · Seniors: `សិស្សច្បង / បង` |
| **4. Romance / Couple / Marriage / Melodrama** (`ស្នេហា / ប្ដីប្រពន្ធ / មនោសញ្ចេតនា`) | Warm, tender, emotional, natural everyday intimacy — playful pouting when sweet, raw vulnerability when hurt. | **ALWAYS `បង / អូន`** between lovers/dating/engaged/married (NEVER cold `ខ្ញុំ / អ្នក` unless explicit breakup/bitter estrangement). Sweet: `កុំង៉ក់ងរអីអូន / បងកុំមកលេងសើចជាមួយអូនណា!` · Hurt: `បងធ្លាប់ស្រឡាញ់អូនមែនអត់?!` |
| **5. Historical / Palace / Ancient Wuxia** (`បុរាណ / រាជវាំង / ពិភពគុន`) | Classic Cambodian dubbed palace/wuxia register — dignified and poetic for royalty, bold and earthy for Jianghu fighters (never robotic legalese). | Palace: `ព្រះអង្គ / ទូលបង្គំ / ម្ចាស់ក្សត្រី / អ្នកម្នាង / លោកជំទាវ` · Wuxia/Jianghu: `លោកគ្រូ / សិស្សច្បង / ម្ចាស់បក្ស / អាជនក្បត់ / ពួកឯង` |
| **6. Horror / Thriller / Mystery / Survival** (`ភ័យរន្ធត់ / ស៊ើបអង្កេត / រស់រានមានជីវិត`) | Short, tight, breathless, panicked human reactions — zero wordy explanations during danger! | `ស្ងៀម! កុំមាត់! / ស្អីនៅខាងក្រោយហ្នឹង?! / កុំបើកទ្វារហ្នឹង! / រត់ឱ្យលឿនវើយ! / ចប់បាត់ ងាប់ទាំងអស់គ្នាហើយ!` |

---

## 4. Real-Human Emotion & Living-Dialogue Matrix (`និយាយដូចមនុស្សពិត`)

Every line MUST carry the **speaker's live emotion** — never flatten anger, mocking, joking, or joy into neutral polite prose:

1. **មើលងាយ / អួត / ឈ្លើយ (Arrogant / Looking Down / Mocking):**
   - `ស្មានខ្លួនឯងជាស្អីហា?` · `មើលមុខផងវើយ!` · `ហ្អែងសមដែរអ្ហេ?` · `អាគ្មានបានការ!` · `ត្រឹមប៉ុណ្ណឹងសោះ ចង់មកប្រៀបជាមួយអញអ្ហេ?` · `ថោកទាបម៉្លេះ!`
2. **លេងសើច / ឌឺដង / កំប្លែង (Teasing / Playful Banter / Sarcasm):**
   - `ហាហា អានេះ ហ្អែងបែកមែនហា!` · `កុំមកធ្វើពុត!` · `និយាយលេងឬមែនហ្នឹងវើយ?` · `អូយ អរគុណណាស់ មានចិត្តល្អដល់កហើយហា!` · `ឈ្លើយដល់កហើយអានេះ!` · `ចប់បាត់! ទៅកើតជាតិថ្មីហើយ!`
3. **ជេរគ្នា / ខឹងផ្ទុះ / ឈ្លោះ (Furious / Trash-Talk / Heated Fight):**
   - `អានេះ ហ្អែងបែកមែនហា?!` · `ហ្អែងឆ្កួតសុទ្ធហើយអ្ហេ?!` · `ទៅៗ អញមិនដឹងទេវើយ!` · `ម៉េចហា?! ចង់សាកដៃអ្ហេ?!` · `ហ៊ានមកប៉ះអញផង?!` · `បិទមាត់ហ្អែងភ្លាមទៅ អាឡប់!` · `អាចង្រៃ!`
4. **សប្បាយ / រំភើប / ហ្អើយឡូយ (Happy / Hyped / Celebrating):**
   - `អូហូ ឡូយម៉ាច់វើយ!` · `ជោគជ័យហើយវើយ!` · `អេមម៉្លេះហា!` · `ពិតមែនអ្ហេ?! សប្បាយចិត្តណាស់!` · `ត្រូវម៉ាច់តែម្ដង!`
5. **ភ័យ / តក់ស្លុត / សុំជីវិត (Panicked / Shocked / Begging):**
   - `ចប់បាត់! ងាប់អញហើយ!` · `ម៉ែអើយ ជួយផង!` · `មិនអាចទៅរួចទេវើយ!` · `សុំអង្វរ កុំធ្វើអីខ្ញុំអី!` · `រត់! ដាក់មេប្រូចឱ្យលឿន!`
6. **ស្ងប់ស្ងាត់ / ត្រជាក់ / គិតក្នុងចិត្ត (Cool / Calm / Inner Monologue):**
   - Keep sharp, crisp, grounded spoken thoughts (`មើលទៅមិនសាមញ្ញទេ...`, `អីចឹងហ្អេ? ចាំមើលទៅ!`, `ផ្លូវនេះទើបសមនឹងអញ!`).

### Anti-Translationese Rewrite Rules (`ភាសាសៀវភៅ ❌` ➜ `ភាសាមនុស្សនិយាយពិត ✅`)

NEVER use stiff written/textbook Khmer when real people would speak naturally:

| Stiff Written Khmer ❌ (AVOID) | Real-Human Spoken Khmer ✅ (USE) |
| :--- | :--- |
| `តើអ្នកកំពុងធ្វើអ្វី?` | `ឯងកំពុងធ្វើស្អីហ្នឹង?` / `ហ្អែងធ្វើស្អីហ្នឹងហា?` |
| `ហេតុអ្វីបានជាអ្នកធ្វើបែបនេះ?` | `ម៉េចបានឯងធ្វើអីចឹង?` / `ម៉េចហ្អែងលេងអីចឹងហា?` |
| `អ្នកពិតជាឆ្កួតណាស់` | `អានេះ ហ្អែងបែកមែនហា?!` / `ហ្អែងឆ្កួតសុទ្ធហើយវើយ!` |
| `ខ្ញុំមិនដឹងទេ` (angry/dismissive) | `ទៅៗ អញមិនដឹងទេវើយ!` / `អញអត់ដឹងទេ!` |
| `តើអ្នកចង់ទៅឬទេ?` | `ឯងចង់ទៅអត់?` / `ទៅអត់ហ្នឹង?` |
| `សូមអភ័យទោស ខ្ញុំមិនអាចជួយអ្នកបានទេ` (casual) | `សុំទោសផង ខ្ញុំជួយឯងអត់កើតទេ!` |
| `យ៉ាងណាក៏ដោយ ខ្ញុំនឹងមិនចុះចាញ់ទេ` | `ទោះម៉េចក៏ដោយ អញដាច់ខាតមិនចុះចាញ់ទេ!` |
| `តើអ្នកនិយាយពិតមែនឬ?` | `និយាយមែនអត់ហ្នឹង?` / `មែនអ្ហេ?!` |

- **Strict Gender Politeness Alignment:** Male speakers use `បាទ` ONLY; female speakers use `ចាស` ONLY. Never mix them on the same character.
- **Natural Question Endings:** NEVER use unnatural `ហ្ទេស` / `ហ្តេស` / `ហដេស` (hard-blocked by Studio validator), and avoid formal trailing `ឬ?` (Edge TTS misreads it; prefer spoken `ទេ?`, `មែនអត់?`, `អត់?`, `អ្ហេ?`, `ហ្អី?`, `ម៉េច?`).

---

## 5. Technical, Lip-Sync & Edge TTS Clean-Speech Rules

- **Strict 1:1 Cue & Timestamp Parity:**
  - Preserve exact cue count, sequential numbering (`1..N`), and unmodified `HH:MM:SS,mmm --> HH:MM:SS,mmm` timestamps from the base SRT.
  - Output **EXACTLY ONE single line** per cue (NO `\n` line breaks inside a cue — enforced by `MULTI_LINE_CUE`; NO slash alternatives, NO translator notes).
- **Stage 6 Lip-Sync Slot Budget:**
  - Target **`~2.5 spoken words/sec`** (`~16 Khmer chars/sec`, hard soft-ceiling **`<= 82 chars`** per cue).
  - Short cues (`0.5s–1.3s`) MUST be razor-sharp and snappy (`ទៅៗ!`, `ស្អីគេ?!`, `ចប់បាត់!`, `លឿនឡើង!`) so Edge TTS doesn't speed-compress awkwardly.
- **Edge TTS Clean-Speech Hygiene (Hard-Enforced):**
  - **1 space required** between Latin/Pinyin/digits and Khmer (`Cang Lan មកហើយ!` ✅, `Cang Lanមកហើយ!` ❌ → `MISSING_SCRIPT_SPACE`).
  - **ZERO leading punctuation/dashes/ellipses/quotes** (`- ទៅៗ` ❌, `...អាឡប់` ❌, `"អីចឹង"` ❌ → `TTS_LEADING_PUNCT`).
  - **ZERO markdown/decorative symbols** (`* _ ~ \` # < > [ ] { } | \ ♪ ♫` → `TTS_DIRTY_SYMBOL`).
  - **Avoid mid-sentence ellipses (`...` / `…`)** that cause unnatural Edge TTS stalls (`MID_ELLIPSIS_PAUSE`); use natural space or comma instead.
  - **Never output digit-only dialogue** (`100` ❌ → `100 ពិន្ទុ!` or `មួយរយ!` ✅).
- **Anti-Repetition Rule (`findRepeatedJunkKhmerSet`):**
  - Studio flags any `<= 40`-char Khmer line repeated **`>= 5` times across different Chinese cues** as `TEXT-BROKEN`. Vary short reactions naturally (`អត់ទេ!`, `មិនមែនទេ!`, `ទេវើយ!`, `គ្មានផ្លូវទេ!`, `អត់កើតទេ!`).
- **Non-Speech & Expressive Interjections (Aligned with Studio TTS Skip Rules):**
  - Pure standalone non-speech cues (cough `咳咳`, sneeze `阿嚏`, breathing `喘息声`, pure laughter `哈哈哈`, crying `呜呜`, sighing `叹气`, ambient SFX) → use canonical Khmer sound labels (`សំឡេងក្អក`, `សំឡេងកណ្ដាស់`, `សំឡេងដកដង្ហើម`, `សំឡេងសើច`, `សំឡេងយំ`, `សំឡេងដកដង្ហើមធំ`, `សំឡេងបរិយាកាស`) when building Studio-skip SRTs, OR expressive spoken vocalizations (`ហាហាហា!`) if the user explicitly wants voiced laughter in subtitle mode — stay 100% consistent across the file.
  - Mixed cues (`咳咳，我没事`) → drop the cough and translate ONLY the spoken words (`ខ្ញុំអត់អីទេ`).
  - Real spoken replies (`嗯`, `哦`, `啊`, `哼`, `喂`) → concise spoken Khmer (`អ៊ឹម`, `អូ៎`, `អា៎!`, `ហ៊ឹស!`, `អាឡូ! / នែ៎!`).
- **Zero-Tolerance Script Prohibitions:**
  - ZERO Chinese Hanzi (`\u4E00-\u9FFF`), Thai, Lao, Vietnamese, Greek, or Pinyin diacritic characters.
  - ZERO Romanized Khmer (`soursdey`, `bong`, `oun`, `khnhom`, `tver`).
  - ZERO general English sentences or non-whitelist Latin words.
  - ZERO banned filler placeholders (`សូមរង់ចាំ`, `សន្ទនា`) and ZERO empty cues.

---

## 6. Scalable Execution for Long SRTs (500–3,000+ Cues)

1. Split the source cues into ordered chunks of **150–200 cues**, attaching **5–8 lines of prev/next context** at chunk boundaries plus the **locked Story Genre + Cast Voice Sheet + Glossary**.
2. Translate chunks cleanly (sequentially or in controlled parallel waves of 3–5 workers to avoid API quota bursts) writing JSON chunk outputs to `<appDataDir>\brain\<conversation-id>/scratch/`.
3. Stitch all translated chunks in exact cue order (`1..N`) into `SRT-KHMER/<OutputName>.km.srt` with **UTF-8 (no BOM) + LF (`\n`)**.
4. Do a targeted **Human-Feel & Comedy/Emotion Polish Pass** on climax, roasting, banter, and emotional scenes so the dialogue sparkles like live Khmer voice acting.
5. Never leave temporary scratch scripts or temp JSON files inside the repo root or `SRT-KHMER/`.

---

## 7. Mandatory Verification Gate (Must Pass 100% Before Reporting Done)

Always run the bundled verifier script against the generated file (and source SRT when available):

```powershell
node .agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs "SRT-KHMER/<OutputName>.km.srt" "<path/to/source.zh.srt>"
```

- Requires **exit code `0`** (`0` hard errors across ALL cues: UTF-8 no BOM, LF line endings, 1:1 cue count & timestamp parity, single-line cues, Edge TTS clean-speech checks, `findRepeatedJunkKhmerSet`, `validateKhmerTranslationQuality`, `findDisallowedLatinWords`, Hanzi/Thai/Lao/Greek/Vietnamese/Pinyin-diacritic checks).
- Review any advisory warnings (`LIP_SYNC_LONG`, `BOOKISH_KHMER`, `MID_ELLIPSIS_PAUSE`, `FORMAL_FINAL_OR_Q`) and tighten overly long or stiff lines until the dialogue reads smoothly aloud.
- Update `.agents/STATE.md` with source comparison summary, detected genre/tone, output path, cue count, byte size, and verifier pass result.
