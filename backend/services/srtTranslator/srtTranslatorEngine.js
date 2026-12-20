'use strict';

/**
 * Resumable AI SRT-Khmer Translator Engine
 * Executes the full 3-stage srt-khmer skill workflow via API:
 *   Stage 1: Deep Story Analysis -> Genre, Summary, Cast Voice Sheet, Locked Glossary, Homophones
 *   Stage 2: Context-Aware Chunk Translation (55 cues/batch, adaptive sub-split on missing keys, checkpoint per chunk)
 *   Stage 3: Full Studio Quality Gate (verify_srt_khmer rules) + 2-Round Auto-Repair -> Save UTF-8 LF SRT-KHMER/*.km.srt
 */

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { uploadsDir } = require('../../utils/pathUtils');
const {
  selectBestSourceSrt,
  detectSourceLanguage,
  normalizeSourceLanguageOverride,
  sanitizeKhmerCueForTts,
  verifyTranslatedCues,
  buildKhmerSrtText,
} = require('./srtQualityVerifier');
const {
  getDubbingSystemInstruction,
  buildStoryProfilePrompt,
  buildChunkTranslatePrompt,
  buildRepairCuesPrompt,
} = require('./srtSkillPromptBuilder');
const {
  QUOTA_DAILY_EXHAUSTED_CODE,
  STEP1_TRANSLATION_TASK,
  callAiJsonWithCascade,
  sleepWithAbort,
} = require('./srtTranslatorAiCaller');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DEFAULT_SRT_KHMER_DIR = path.join(REPO_ROOT, 'SRT-KHMER');
const DEFAULT_JOBS_DIR = path.join(uploadsDir, 'srt_jobs');
const MAX_JOB_LOGS = 250;
const MAX_CHUNK_REQUEUES = 3;

const activeJobs = new Map();
const jobAbortControllers = new Map();

function ensureDirSync(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function sanitizeOutputFileName(rawName, fallbackBase = 'TranslatedDrama') {
  const base = path.basename(String(rawName || '').trim())
    .replace(/\.km\.srt$/i, '')
    .replace(/\.zh(?:-Hans|-Hant)?\.srt$/i, '')
    .replace(/\.srt$/i, '')
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  const finalBase = base || fallbackBase;
  return `${finalBase}.km.srt`;
}

function appendJobLog(job, message) {
  const entry = { ts: Date.now(), text: String(message || '') };
  job.logs.push(entry);
  if (job.logs.length > MAX_JOB_LOGS) {
    job.logs.splice(0, job.logs.length - MAX_JOB_LOGS);
  }
  job.updatedAt = Date.now();
}

function saveCheckpoint(jobDir, state) {
  ensureDirSync(jobDir);
  const target = path.join(jobDir, 'checkpoint.json');
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, target);
  } catch (_renameErr) {
    fs.copyFileSync(tmp, target);
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

function buildPublicJobSnapshot(job) {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    stageCode: job.stageCode,
    progress: job.progress,
    sourceFileName: job.sourceFileName,
    outputFileName: job.outputFileName,
    outputRelativePath: job.outputFileName ? `SRT-KHMER/${job.outputFileName}` : null,
    sourceLanguage: job.sourceLanguage || 'zh',
    provider: job.provider,
    usedProvider: job.usedProvider || null,
    usedModel: job.usedModel || null,
    totalCues: job.totalCues,
    completedCues: job.completedCues,
    totalChunks: job.totalChunks,
    completedChunks: job.completedChunks,
    totalDurationSec: job.totalDurationSec,
    storyProfile: job.storyProfile || null,
    verificationReport: job.verificationReport || null,
    canResume: Boolean(
      job.totalCues > 0 &&
      (
        job.status === 'completed_with_warnings' ||
        (
          (job.status === 'cancelled' || job.status === 'failed' || job.status === 'paused_quota') &&
          (job.completedCues < job.totalCues || job.status === 'paused_quota' || job.qualityGateFailed === true)
        )
      )
    ),
    qualityGateFailed: Boolean(job.qualityGateFailed),
    remainingErrorCues: Array.isArray(job.remainingErrorCues) ? [...job.remainingErrorCues] : [],
    error: job.error || null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    logs: [...(job.logs || [])],
  };
}

function extractTranslationMap(parsed) {
  if (!parsed || typeof parsed !== 'object') return {};
  if (parsed.translations && typeof parsed.translations === 'object' && !Array.isArray(parsed.translations)) {
    return parsed.translations;
  }
  return parsed;
}

const HARSH_PRONOUN_REPLACEMENTS = [
  [/អ្ហែង/g, 'អ្នក'],
  [/ហែង/g, 'អ្នក'],
  [/ង៉ែង/g, 'អ្នក'],
  [/អញ/g, 'ខ្ញុំ'],
];
const VULGAR_TOKENS = ['ចុយ', 'ក្តួយ', 'ក្ត', 'ក្ដ', 'មីក្ត', 'អាក្ត', 'សំផឹង'];
const ENGLISH_TITLE_REPLACEMENTS = [
  [/\bYoung Master\b/gi, 'លោកប្រុស'],
  [/\bTransmigrated\b/gi, 'ឆ្លងភព'],
  [/\bProtagonist\b/gi, 'តួឯក'],
  [/\bGeneral\b/gi, 'មេទ័ព'],
  [/\bPresident\b/gi, 'លោកប្រធាន'],
  [/\bChairman\b/gi, 'លោកប្រធាន'],
  [/\bMaster\b/gi, 'លោកប្រុស'],
  [/\bMiss\b/gi, 'អ្នកនាង'],
  [/\bMadam\b/gi, 'លោកស្រី'],
  [/\bLady\b/gi, 'លោកស្រី'],
  [/\bLord\b/gi, 'លោក'],
  [/\bPrince\b/gi, 'ព្រះអង្គម្ចាស់'],
  [/\bPrincess\b/gi, 'ព្រះនាង'],
  [/\bKing\b/gi, 'ព្រះមហាក្សត្រ'],
  [/\bQueen\b/gi, 'ព្រះមហាក្សត្រី'],
  [/\bDuke\b/gi, 'លោកអភិជន'],
  [/\bElder\b/gi, 'ចាស់ទុំ'],
  [/\bMister\b/gi, 'លោក'],
  [/\bMrs\.?\b/gi, 'លោកស្រី'],
  [/\bMr\.?\b/gi, 'លោក'],
  [/\bDoctor\b/gi, 'គ្រូពេទ្យ'],
  [/\bTeacher\b/gi, 'គ្រូ'],
  [/\bProfessor\b/gi, 'សាស្ត្រាចារ្យ'],
  [/\bCaptain\b/gi, 'ប្រធានក្រុម'],
  [/\bDetective\b/gi, 'អធិការ'],
  [/\bOfficer\b/gi, 'មន្ត្រី'],
  [/\bChief\b/gi, 'ប្រធាន'],
  [/\bdaughter\b/gi, 'កូនស្រី'],
  [/\bson\b/gi, 'កូនប្រុស'],
  [/\bwife\b/gi, 'ប្រពន្ធ'],
  [/\bhusband\b/gi, 'ប្តី'],
  [/\bmother\b/gi, 'ម៉ាក់'],
  [/\bfather\b/gi, 'ប៉ា'],
  [/\bsister\b/gi, 'បងស្រី'],
  [/\bbrother\b/gi, 'បងប្រុស'],
];

function scrubProfileNoteText(rawText, sourceLanguage = 'zh') {
  let out = String(rawText || '');
  if (!out) return out;
  for (const [re, replacement] of HARSH_PRONOUN_REPLACEMENTS) {
    out = out.replace(re, replacement);
  }
  for (const token of VULGAR_TOKENS) {
    out = out.split(token).join('');
  }
  out = out
    .replace(/vulgar swearing/gi, 'viewer-friendly tone')
    .replace(/harsh pronouns/gi, 'neutral pronouns');
  if (sourceLanguage !== 'en') {
    out = out.replace(/([A-Za-z])'s\b/g, '$1');
    for (const [re, replacement] of ENGLISH_TITLE_REPLACEMENTS) {
      out = out.replace(re, replacement);
    }
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function normalizeStoryProfile(raw, fallbackSlug, sourceLanguage = 'zh') {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const slug = String(obj.storySlugEn || fallbackSlug || 'KhmerDrama')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 48) || 'KhmerDrama';
  const castVoiceSheet = Array.isArray(obj.castVoiceSheet)
    ? obj.castVoiceSheet.slice(0, 20).map((c) => {
        const item = c && typeof c === 'object' ? c : {};
        const sourceName = String(item.sourceName || item.zhName || item.name || '').trim();
        const displayName = String(item.displayName || item.pinyinName || sourceName).trim();
        return {
          ...item,
          sourceName,
          displayName,
          zhName: String(item.zhName || sourceName).trim(),
          pinyinName: String(item.pinyinName || displayName).trim(),
          role: scrubProfileNoteText(item.role, sourceLanguage),
          tone: scrubProfileNoteText(item.tone, sourceLanguage),
          pronounRule: scrubProfileNoteText(item.pronounRule, sourceLanguage),
        };
      })
    : [];
  const lockedGlossary = Array.isArray(obj.lockedGlossary)
    ? obj.lockedGlossary.slice(0, 35).map((g) => {
        const item = g && typeof g === 'object' ? g : {};
        const source = String(item.source || item.zh || item.en || '').trim();
        return {
          ...item,
          source,
          zh: String(item.zh || source).trim(),
          km: String(item.km || '').trim(),
        };
      })
    : [];
  const rawVariants = Array.isArray(obj.asrHomophones) && obj.asrHomophones.length > 0
    ? obj.asrHomophones
    : (Array.isArray(obj.nameVariants) ? obj.nameVariants : []);
  const asrHomophones = rawVariants.slice(0, 25).map((h) => {
    const item = h && typeof h === 'object' ? h : {};
    const wrongSource = String(item.wrongSource || item.wrongZh || '').trim();
    const correctSource = String(item.correctSource || item.correctZh || '').trim();
    return {
      ...item,
      wrongSource,
      correctSource,
      wrongZh: String(item.wrongZh || wrongSource).trim(),
      correctZh: String(item.correctZh || correctSource).trim(),
      km: String(item.km || correctSource).trim(),
    };
  });
  return {
    storySlugEn: slug,
    storyTitleKm: String(obj.storyTitleKm || slug).trim(),
    primaryGenre: String(obj.primaryGenre || 'drama').trim(),
    secondaryGenre: String(obj.secondaryGenre || '').trim(),
    summaryKm: String(obj.summaryKm || '').trim(),
    actingStyleNotes: scrubProfileNoteText(obj.actingStyleNotes, sourceLanguage),
    castVoiceSheet,
    lockedGlossary,
    asrHomophones,
    nameVariants: asrHomophones,
  };
}

function getSecondaryCueMap(secondaryCues) {
  const map = new Map();
  if (!Array.isArray(secondaryCues)) return map;
  for (const c of secondaryCues) {
    map.set(c.index, c.text);
  }
  return map;
}

async function translateBatchWithSubSplit({
  job,
  batchItems,
  srcCues,
  kmByIndex,
  signal,
  callOptions,
}) {
  const sourceLanguage = job.sourceLanguage || 'zh';
  const systemInstruction = getDubbingSystemInstruction(sourceLanguage);
  const firstIdx = batchItems[0].index;
  const lastIdx = batchItems[batchItems.length - 1].index;
  const prevContext = srcCues
    .slice(Math.max(0, firstIdx - 7), firstIdx - 1)
    .map((c) => ({ index: c.index, srcText: c.text, km: kmByIndex[String(c.index)] || '' }));
  const nextContext = srcCues
    .slice(lastIdx, Math.min(srcCues.length, lastIdx + 6))
    .map((c) => ({ index: c.index, srcText: c.text }));

  const prompt = buildChunkTranslatePrompt({
    storyProfile: job.storyProfile,
    customDirection: job.customDirection,
    prevContext,
    nextContext,
    items: batchItems,
    sourceLanguage,
    includeSystemPrompt: false,
  });

  const aiRes = await callAiJsonWithCascade({
    prompt,
    systemInstruction,
    ...callOptions,
    task: STEP1_TRANSLATION_TASK,
    temperature: 0.45,
    abortSignal: signal,
    onLog: (msg) => appendJobLog(job, msg),
  });

  job.usedProvider = aiRes.provider;
  job.usedModel = aiRes.model;
  const usedModels = new Set([`${aiRes.provider}/${aiRes.model}`]);

  const rawMap = extractTranslationMap(aiRes.data);
  const missing = [];
  for (const item of batchItems) {
    const key = String(item.index);
    const val = rawMap[key] ?? rawMap[item.index];
    const clean = sanitizeKhmerCueForTts(val);
    if (clean) {
      kmByIndex[key] = clean;
    } else {
      missing.push(item);
    }
  }

  // Adaptive sub-split if model dropped any cues in this chunk
  if (missing.length > 0 && batchItems.length > 1) {
    appendJobLog(job, `🔁 Cues ${firstIdx}-${lastIdx}: ខ្វះ ${missing.length} ឃ្លា — កំពុងបកប្រែបំពេញបន្ថែម...`);
    const halfSize = Math.max(1, Math.min(25, Math.ceil(missing.length / 2)));
    for (let offset = 0; offset < missing.length; offset += halfSize) {
      const subSlice = missing.slice(offset, offset + halfSize);
      const retryPrompt = buildChunkTranslatePrompt({
        storyProfile: job.storyProfile,
        customDirection: job.customDirection,
        prevContext,
        nextContext,
        items: subSlice,
        sourceLanguage,
        includeSystemPrompt: false,
      });
      const retryRes = await callAiJsonWithCascade({
        prompt: retryPrompt,
        systemInstruction,
        ...callOptions,
        task: STEP1_TRANSLATION_TASK,
        temperature: 0.35,
        abortSignal: signal,
        onLog: (msg) => appendJobLog(job, msg),
      });
      usedModels.add(`${retryRes.provider}/${retryRes.model}`);
      const retryMap = extractTranslationMap(retryRes.data);
      for (const item of subSlice) {
        const key = String(item.index);
        const clean = sanitizeKhmerCueForTts(retryMap[key] ?? retryMap[item.index]);
        if (clean) kmByIndex[key] = clean;
      }
    }
  }

  return { provider: aiRes.provider, model: aiRes.model, usedModels: [...usedModels] };
}

async function runAutoRepairPass({ job, srcCues, kmByIndex, signal, callOptions, jobDir }) {
  const sourceLanguage = job.sourceLanguage || 'zh';
  const systemInstruction = getDubbingSystemInstruction(sourceLanguage);
  let report = verifyTranslatedCues(srcCues, kmByIndex, {
    sourceLanguage,
    storyProfile: job.storyProfile,
    genre: job.storyProfile?.primaryGenre || '',
  });

  for (let round = 1; round <= 2 && !report.passed && report.failedCueIndices.length > 0; round++) {
    job.stageCode = 'repairing';
    job.stage = `ជួសជុលគុណភាពស្វ័យប្រវត្តិ (ជុំទី ${round}: ${report.failedCueIndices.length} ឃ្លា)...`;
    job.progress = round === 1 ? 90 : 95;
    appendJobLog(job, `🔧 [Auto-Repair ជុំទី ${round}] រកឃើញ ${report.failedCueIndices.length} ឃ្លាត្រូវជួសជុល (${report.errorCount} errors)`);

    const errByCue = new Map();
    for (const e of report.errors) {
      if (e.cue > 0) {
        if (!errByCue.has(e.cue)) errByCue.set(e.cue, []);
        errByCue.get(e.cue).push(`${e.code}: ${e.detail}`);
      }
    }
    const repeatedSet = new Set(report.repeatedCueIndices || []);

    const repairBatchSize = 25;
    for (let i = 0; i < report.failedCueIndices.length; i += repairBatchSize) {
      const idSlice = report.failedCueIndices.slice(i, i + repairBatchSize);
      const repairItems = idSlice.map((idx) => {
        const src = srcCues[idx - 1];
        const reasons = [...(errByCue.get(idx) || [])];
        if (repeatedSet.has(idx)) {
          reasons.push('REPEATED_JUNK_KHMER: Vary this short phrase uniquely to match the exact source nuance');
        }
        if (reasons.length === 0) reasons.push('Ensure clean natural spoken Khmer');
        return {
          index: idx,
          durationSec: src?.durationSec || 1.5,
          prevSrc: srcCues[idx - 2]?.text || '',
          prevKm: kmByIndex[String(idx - 1)] || '',
          prevDurationSec: srcCues[idx - 2]?.durationSec || null,
          srcText: src?.text || '',
          nextSrc: srcCues[idx]?.text || '',
          nextKm: kmByIndex[String(idx + 1)] || '',
          nextDurationSec: srcCues[idx]?.durationSec || null,
          oldKm: kmByIndex[String(idx)] || '',
          reasons,
        };
      });

      const prompt = buildRepairCuesPrompt({
        storyProfile: job.storyProfile,
        customDirection: job.customDirection,
        repairItems,
        sourceLanguage,
        includeSystemPrompt: false,
      });
      const res = await callAiJsonWithCascade({
        prompt,
        systemInstruction,
        ...callOptions,
        task: STEP1_TRANSLATION_TASK,
        temperature: 0.35,
        abortSignal: signal,
        onLog: (msg) => appendJobLog(job, msg),
      });
      appendJobLog(job, `🔧 Auto-Repair batch (ឃ្លា ${idSlice[0]}-${idSlice[idSlice.length - 1]}) [${res.provider}/${res.model}]`);
      const fixedMap = extractTranslationMap(res.data);
      for (const item of repairItems) {
        const key = String(item.index);
        const fixed = sanitizeKhmerCueForTts(fixedMap[key] ?? fixedMap[item.index]);
        if (fixed) kmByIndex[key] = fixed;
      }
      saveCheckpoint(jobDir, {
        ...buildPublicJobSnapshot(job),
        customDirection: job.customDirection,
        explicitOutputName: job.explicitOutputName,
        chunkSize: job.chunkSize,
        kmByIndex,
      });
    }

    report = verifyTranslatedCues(srcCues, kmByIndex, {
      sourceLanguage,
      storyProfile: job.storyProfile,
      genre: job.storyProfile?.primaryGenre || '',
    });
  }

  return report;
}

async function runJobPipeline(job, { srcCues, secondaryCues, kmByIndex, jobDir, outputDir, callOptions }) {
  const controller = new AbortController();
  jobAbortControllers.set(job.id, controller);
  const signal = controller.signal;

  const persistState = () => {
    saveCheckpoint(jobDir, {
      ...buildPublicJobSnapshot(job),
      customDirection: job.customDirection,
      explicitOutputName: job.explicitOutputName,
      chunkSize: job.chunkSize,
      kmByIndex,
    });
  };

  try {
    // ── STAGE 1: Deep Story Analysis & Glossary Lock ──
    if (!job.storyProfile) {
      job.stageCode = 'analyzing';
      job.stage = '1/3 កំពុងវិភាគសាច់រឿង ប្រភេទរឿង តួអង្គ & Glossary...';
      job.progress = 5;
      appendJobLog(job, `🧠 [Stage 1] វិភាគសាច់រឿងទាំងមូល (${srcCues.length} ឃ្លា)...`);
      persistState();

      const sourceLanguage = job.sourceLanguage || 'zh';
      const profilePrompt = buildStoryProfilePrompt({
        fileName: job.sourceFileName,
        cues: srcCues,
        customDirection: job.customDirection,
        sourceLanguage,
      });
      const profileRes = await callAiJsonWithCascade({
        prompt: profilePrompt,
        systemInstruction: getDubbingSystemInstruction(sourceLanguage),
        ...callOptions,
        temperature: 0.3,
        abortSignal: signal,
        onLog: (msg) => appendJobLog(job, msg),
      });

      job.usedProvider = profileRes.provider;
      job.usedModel = profileRes.model;
      job.storyProfile = normalizeStoryProfile(profileRes.data, job.sourceFileName, job.sourceLanguage || 'zh');
      if (!job.explicitOutputName && job.storyProfile.storySlugEn) {
        job.outputFileName = sanitizeOutputFileName(job.storyProfile.storySlugEn, 'KhmerDrama');
      }
      job.progress = 12;
      const variantLabel = sourceLanguage === 'en' ? 'Variants' : 'Homophones';
      appendJobLog(
        job,
        `✅ ស្គាល់សាច់រឿងហើយ: [${job.storyProfile.primaryGenre}] ${job.storyProfile.storyTitleKm} • តួអង្គ ${job.storyProfile.castVoiceSheet.length} • Glossary ${job.storyProfile.lockedGlossary.length} • ${variantLabel} ${job.storyProfile.asrHomophones.length}`
      );
      persistState();
    } else {
      appendJobLog(job, `♻️ បន្តពី Checkpoint — ប្រើ Story Profile & Glossary ដើម (${job.completedCues}/${job.totalCues} ឃ្លា)`);
    }

    // ── STAGE 2: Context-Aware Chunk Translation (Resumable & Adaptive Concurrency) ──
    job.stageCode = 'translating';
    const secMap = getSecondaryCueMap(secondaryCues);
    const chunks = [];
    for (let i = 0; i < srcCues.length; i += job.chunkSize) {
      const slice = srcCues.slice(i, i + job.chunkSize).map((c) => {
        const alt = secMap.get(c.index);
        return {
          index: c.index,
          durationSec: c.durationSec,
          srcText: c.text,
          altSrcText: alt && alt !== c.text ? alt : null,
        };
      });
      chunks.push(slice);
    }
    job.totalChunks = chunks.length;

    for (const c of srcCues) {
      if (!String(c.text || '').trim()) {
        kmByIndex[String(c.index)] = '';
      }
    }

    const pendingChunks = [];
    let alreadyDoneChunks = 0;
    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const missingInChunk = chunks[cIdx].filter(
        (it) => Boolean(String(it.srcText || '').trim()) && !kmByIndex[String(it.index)]
      );
      if (missingInChunk.length === 0) {
        alreadyDoneChunks++;
      } else {
        pendingChunks.push({ chunkNum: cIdx + 1, items: missingInChunk });
      }
    }
    const countCompletedCues = () =>
      srcCues.filter((c) => !String(c.text || '').trim() || Boolean(kmByIndex[String(c.index)])).length;
    job.completedChunks = alreadyDoneChunks;
    job.completedCues = countCompletedCues();

    const concurrency = Number.isFinite(Number(callOptions.concurrency)) && Number(callOptions.concurrency) >= 1
      ? Math.floor(Number(callOptions.concurrency))
      : (callOptions.mockClient ? 1 : (srcCues.length > 300 ? 3 : 2));
    const queue = pendingChunks.map((c) => ({ ...c, retries: 0 }));
    let inFlight = 0;
    const permanentlyFailed = [];
    let fatalErr = null;

    const worker = async (workerIdx) => {
      if (workerIdx > 0 && !callOptions.mockClient && !callOptions.mockPlan) {
        await sleepWithAbort(350 * workerIdx, signal);
      }
      while (!fatalErr) {
        if (signal.aborted) {
          const abortErr = new Error('Translation job cancelled');
          abortErr.name = 'AbortError';
          fatalErr = abortErr;
          break;
        }
        if (queue.length === 0) {
          if (inFlight === 0) break;
          await sleepWithAbort(50, signal);
          continue;
        }
        const task = queue.shift();
        inFlight++;
        const rangeLabel = `${task.items[0].index}-${task.items[task.items.length - 1].index}`;
        try {
          job.stage = `2/3 កំពុងបកប្រែ Chunk ${job.completedChunks + 1}/${job.totalChunks} (ឃ្លា ${job.completedCues}/${job.totalCues})...`;

          const chunkRes = await translateBatchWithSubSplit({
            job,
            batchItems: task.items,
            srcCues,
            kmByIndex,
            signal,
            callOptions,
          });

          job.completedChunks++;
          job.completedCues = countCompletedCues();
          const pct = 12 + Math.round((job.completedCues / Math.max(1, job.totalCues)) * 74);
          job.progress = Math.min(86, pct);
          job.stage = `2/3 បកប្រែបាន ${job.completedCues}/${job.totalCues} ឃ្លា (${job.completedChunks}/${job.totalChunks} chunks)`;
          appendJobLog(job, `✓ Chunk ${task.chunkNum}/${job.totalChunks} (ឃ្លា ${rangeLabel}) រួចរាល់ [${(chunkRes?.usedModels || [`${job.usedProvider}/${job.usedModel}`]).join(', ')}]`);
          persistState();
        } catch (err) {
          if (signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            fatalErr = err;
            break;
          }
          if (err?.code === QUOTA_DAILY_EXHAUSTED_CODE) {
            fatalErr = err;
            break;
          }
          const nextRetry = (task.retries || 0) + 1;
          if (nextRetry <= MAX_CHUNK_REQUEUES) {
            appendJobLog(
              job,
              `🔁 Chunk ${task.chunkNum}/${job.totalChunks} (ឃ្លា ${rangeLabel}) បរាជ័យ — ដាក់ចូលជួរសាកម្តងទៀត (${nextRetry}/${MAX_CHUNK_REQUEUES}): ${String(err?.message || err).slice(0, 100)}`
            );
            queue.push({ ...task, retries: nextRetry });
          } else {
            appendJobLog(
              job,
              `❌ Chunk ${task.chunkNum}/${job.totalChunks} (ឃ្លា ${rangeLabel}) បរាជ័យក្រោយសាក ${MAX_CHUNK_REQUEUES} ដង: ${String(err?.message || err).slice(0, 110)}`
            );
            permanentlyFailed.push({
              chunkNum: task.chunkNum,
              rangeLabel,
              error: String(err?.message || err),
            });
          }
        } finally {
          inFlight--;
        }
      }
    };

    const stage2Workers = Array.from(
      { length: Math.min(concurrency, Math.max(1, pendingChunks.length)) },
      (_, wIdx) => worker(wIdx)
    );
    try {
      await Promise.all(stage2Workers);
    } catch (stage2Err) {
      if (!signal.aborted) {
        try { controller.abort(); } catch (_) {}
      }
      await Promise.allSettled(stage2Workers);
      throw stage2Err;
    }

    if (fatalErr) {
      throw fatalErr;
    }
    if (permanentlyFailed.length > 0) {
      permanentlyFailed.sort((a, b) => a.chunkNum - b.chunkNum);
      const missingRanges = permanentlyFailed.map((f) => `Chunk ${f.chunkNum} (${f.rangeLabel})`).join(', ');
      throw new Error(`បកប្រែមិនពេញលេញ — នៅខ្វះ ${permanentlyFailed.length} chunk(s): ${missingRanges}`);
    }

    // ── STAGE 3: Full Studio Quality Gate + Auto-Repair ──
    job.stageCode = 'verifying';
    job.stage = '3/3 កំពុងផ្ទៀងផ្ទាត់គុណភាព verify_srt_khmer & Edge TTS...';
    job.progress = 88;
    appendJobLog(job, `🛡️ [Stage 3] ផ្ទៀងផ្ទាត់គុណភាពទាំង ${srcCues.length} ឃ្លា (verify_srt_khmer + translationQuality)...`);

    const report = await runAutoRepairPass({ job, srcCues, kmByIndex, signal, callOptions, jobDir });
    job.verificationReport = {
      passed: report.passed,
      totalCues: report.totalCues,
      cleanCues: report.cleanCues,
      errorCount: report.errorCount,
      warningCount: report.warningCount,
      failedCueIndices: report.failedCueIndices,
      sampleErrors: report.errors.slice(0, 15),
      sampleWarnings: report.warnings.slice(0, 15),
    };
    job.qualityGateFailed = !report.passed;
    job.remainingErrorCues = report.passed ? [] : [...report.failedCueIndices];
    if (!report.passed) {
      appendJobLog(
        job,
        `⚠️ Quality gate នៅសល់ ${report.errorCount} errors (${report.failedCueIndices.length} ឃ្លា: ${report.failedCueIndices.slice(0, 20).join(', ')}) — នៅតែរក្សាទុក file .km.srt ហើយអាចចុច បន្ត ដើម្បី repair តែឃ្លាដែលនៅសល់`
      );
    }

    // ── STAGE 4: Write Clean UTF-8 (No BOM) LF .km.srt to SRT-KHMER/ ──
    ensureDirSync(outputDir);
    const outPath = path.join(outputDir, job.outputFileName);
    const srtContent = buildKhmerSrtText(srcCues, kmByIndex);
    const tmpOut = `${outPath}.tmp`;
    fs.writeFileSync(tmpOut, srtContent, { encoding: 'utf8' });
    fs.renameSync(tmpOut, outPath);

    job.status = report.passed ? 'completed' : 'completed_with_warnings';
    job.stageCode = job.status;
    job.progress = 100;
    job.completedCues = srcCues.length;
    job.stage = report.passed
      ? `✅ រួចរាល់ 100%! ${report.cleanCues}/${report.totalCues} ឃ្លា (0 Errors · ${report.warningCount} Warnings)`
      : `⚠️ បកប្រែរួចរាល់ ${report.cleanCues}/${report.totalCues} ឃ្លា (សល់ ${report.errorCount} errors)`;
    appendJobLog(
      job,
      `🎉 រក្សាទុកជោគជ័យ: SRT-KHMER/${job.outputFileName} (${Buffer.byteLength(srtContent, 'utf8')} bytes | Errors: ${report.errorCount} | Warnings: ${report.warningCount})`
    );
    persistState();
  } catch (err) {
    const cancelled = Boolean(signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
    const pausedQuota = !cancelled && err?.code === QUOTA_DAILY_EXHAUSTED_CODE;
    if (cancelled) {
      job.status = 'cancelled';
      job.stageCode = 'cancelled';
      job.error = null;
      job.stage = `🛑 បានបញ្ឈប់នៅ ${job.completedCues}/${job.totalCues} ឃ្លា (អាចចុច បន្ត បាន)`;
      appendJobLog(job, '🛑 បានបញ្ឈប់ដោយអ្នកប្រើប្រាស់ — រក្សាទុក Checkpoint រួចរាល់!');
    } else if (pausedQuota) {
      job.status = 'paused_quota';
      job.stageCode = 'paused_quota';
      job.error = err?.message || 'អស់ Quota ប្រចាំថ្ងៃ (Daily RPD) គ្រប់ Model';
      job.stage = `⏸ ផ្អាកដោយសារអស់ Quota ប្រចាំថ្ងៃ (${job.completedCues}/${job.totalCues} ឃ្លា — អាចចុច បន្ត នៅពេល Quota ត្រឡប់មកវិញ)`;
      appendJobLog(job, `⏸ អស់ Quota ប្រចាំថ្ងៃគ្រប់ Model — ផ្អាកនៅ ${job.completedCues}/${job.totalCues} ឃ្លា និងរក្សាទុក Checkpoint រួចរាល់!`);
    } else {
      job.status = 'failed';
      job.stageCode = 'failed';
      job.error = err?.message || 'SRT translation failed';
      job.stage = `❌ បរាជ័យ: ${job.error}`;
      appendJobLog(job, `❌ Error: ${job.error}`);
    }
    try {
      persistState();
    } catch (persistErr) {
      console.warn('[SrtTranslator] Failed to persist terminal checkpoint:', persistErr.message);
    }
  } finally {
    jobAbortControllers.delete(job.id);
  }
}

function hydrateJobsFromDisk(jobsDir = DEFAULT_JOBS_DIR) {
  if (!fs.existsSync(jobsDir)) return;
  try {
    const entries = fs.readdirSync(jobsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || activeJobs.has(ent.name)) continue;
      const cpPath = path.join(jobsDir, ent.name, 'checkpoint.json');
      if (!fs.existsSync(cpPath)) continue;
      try {
        const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
        if (!cp?.id) continue;
        if (!cp.sourceLanguage) cp.sourceLanguage = 'zh';
        // If server restarted while job was running, mark cleanly as cancelled (resumable!)
        if (cp.status === 'running') {
          cp.status = 'cancelled';
          cp.stageCode = 'cancelled';
          cp.stage = `🛑 បានផ្អាកដោយ Server Restart (${cp.completedCues || 0}/${cp.totalCues || 0} ឃ្លា — អាចចុច បន្ត បាន)`;
        }
        activeJobs.set(cp.id, cp);
      } catch (_) {}
    }
  } catch (_) {}
}

function startSrtTranslationJob(params = {}, runtimeOpts = {}) {
  const {
    primarySrtContent,
    primaryFileName = 'subtitle.srt',
    secondarySrtContent = null,
    outputFileName = '',
    provider = 'auto',
    modelName = null,
    apiKey = null,
    customDirection = '',
    chunkSize = 55,
    sourceLanguage = 'auto',
  } = params;

  const jobsDir = runtimeOpts.jobsDir || DEFAULT_JOBS_DIR;
  const outputDir = runtimeOpts.outputDir || DEFAULT_SRT_KHMER_DIR;
  const mockClient = runtimeOpts.mockClient || null;
  const mockPlan = runtimeOpts.mockPlan || null;
  const quotaWaitConfig = runtimeOpts.quotaWaitConfig || null;
  const concurrency = runtimeOpts.concurrency ?? null;

  const selection = selectBestSourceSrt(primarySrtContent, secondarySrtContent);
  if (!selection.base || selection.base.totalCues === 0) {
    const err = new Error('មិនអាចអាន File .srt បានទេ — សូមពិនិត្យ timecode និងទម្រង់ .srt!');
    err.status = 400;
    throw err;
  }

  const safeChunkSize = Math.max(20, Math.min(100, Number(chunkSize) || 55));
  const langOverride = normalizeSourceLanguageOverride(sourceLanguage);
  const resolvedSourceLanguage = langOverride === 'auto'
    ? detectSourceLanguage(selection.base.cues, primaryFileName)
    : langOverride;
  const langDisplay = resolvedSourceLanguage === 'en'
    ? 'English'
    : (resolvedSourceLanguage === 'mixed' ? 'Mixed (ZH/EN)' : 'Chinese');
  const jobId = `srt_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const explicitOutputName = Boolean(String(outputFileName || '').trim());
  const resolvedOutName = sanitizeOutputFileName(outputFileName || primaryFileName, 'KhmerDrama');

  const job = {
    id: jobId,
    status: 'running',
    stageCode: 'queued',
    stage: 'កំពុងរៀបចំឯកសារ .srt...',
    progress: 1,
    sourceFileName: path.basename(String(primaryFileName || 'subtitle.srt')),
    sourceLanguage: resolvedSourceLanguage,
    outputFileName: resolvedOutName,
    explicitOutputName,
    provider: String(provider || 'auto').toLowerCase(),
    usedProvider: null,
    usedModel: null,
    customDirection: String(customDirection || '').trim(),
    chunkSize: safeChunkSize,
    totalCues: selection.base.totalCues,
    completedCues: 0,
    totalChunks: Math.ceil(selection.base.totalCues / safeChunkSize),
    completedChunks: 0,
    totalDurationSec: selection.base.totalDurationSec,
    storyProfile: null,
    verificationReport: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    logs: [
      {
        ts: Date.now(),
        text: `📄 ផ្ទុក .srt ជោគជ័យ: ${selection.base.totalCues} ឃ្លា • ភាសាដើម: ${langDisplay} (${selection.comparisonNote})`,
      },
    ],
  };

  const jobDir = path.join(jobsDir, jobId);
  ensureDirSync(jobDir);
  fs.writeFileSync(
    path.join(jobDir, 'source.json'),
    JSON.stringify({
      srcCues: selection.base.cues,
      secondaryCues: selection.secondary?.cues || null,
    }),
    'utf8'
  );

  const kmByIndex = {};
  activeJobs.set(jobId, job);

  const promise = runJobPipeline(job, {
    srcCues: selection.base.cues,
    secondaryCues: selection.secondary?.cues || null,
    kmByIndex,
    jobDir,
    outputDir,
    callOptions: {
      provider: job.provider,
      modelName,
      apiKey,
      mockClient,
      mockPlan,
      quotaWaitConfig,
      concurrency,
    },
  });

  return {
    job: buildPublicJobSnapshot(job),
    donePromise: promise,
  };
}

function resumeSrtTranslationJob(jobId, overrides = {}, runtimeOpts = {}) {
  const jobsDir = runtimeOpts.jobsDir || DEFAULT_JOBS_DIR;
  const outputDir = runtimeOpts.outputDir || DEFAULT_SRT_KHMER_DIR;
  const mockClient = runtimeOpts.mockClient || null;
  const mockPlan = runtimeOpts.mockPlan || null;
  const quotaWaitConfig = runtimeOpts.quotaWaitConfig || null;
  const concurrency = runtimeOpts.concurrency ?? null;

  const cleanJobId = String(jobId || '').trim();
  if (!/^srt_[A-Za-z0-9_-]+$/.test(cleanJobId)) {
    const err = new Error(`Invalid SRT Translator Job ID "${cleanJobId}"`);
    err.status = 400;
    throw err;
  }

  hydrateJobsFromDisk(jobsDir);
  const resolvedJobsRoot = path.resolve(jobsDir);
  const jobDir = path.resolve(resolvedJobsRoot, cleanJobId);
  const relJobDir = path.relative(resolvedJobsRoot, jobDir);
  if (!relJobDir || relJobDir.startsWith('..') || path.isAbsolute(relJobDir)) {
    const err = new Error(`Invalid SRT Translator Job path`);
    err.status = 400;
    throw err;
  }
  const cpPath = path.join(jobDir, 'checkpoint.json');
  const srcPath = path.join(jobDir, 'source.json');
  if (!fs.existsSync(cpPath) || !fs.existsSync(srcPath)) {
    const err = new Error(`រកមិនឃើញ Checkpoint សម្រាប់ Job "${cleanJobId}" ទេ`);
    err.status = 404;
    throw err;
  }

  const existing = activeJobs.get(cleanJobId);
  if (existing && existing.status === 'running') {
    return { job: buildPublicJobSnapshot(existing), donePromise: null };
  }

  const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
  const srcBundle = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
  const kmByIndex = cp.kmByIndex && typeof cp.kmByIndex === 'object' ? { ...cp.kmByIndex } : {};

  const job = {
    ...cp,
    id: cleanJobId,
    outputFileName: sanitizeOutputFileName(cp.outputFileName || cp.sourceFileName, 'KhmerDrama'),
    sourceLanguage: cp.sourceLanguage || 'zh',
    storyProfile: cp.storyProfile ? normalizeStoryProfile(cp.storyProfile, cp.sourceFileName, cp.sourceLanguage || 'zh') : null,
    status: 'running',
    stageCode: 'resuming',
    stage: `♻️ កំពុងបន្តបកប្រែពីឃ្លា ${Object.keys(kmByIndex).length}/${cp.totalCues}...`,
    provider: overrides.provider || cp.provider || 'auto',
    error: null,
    updatedAt: Date.now(),
    logs: Array.isArray(cp.logs) ? cp.logs : [],
  };
  delete job.kmByIndex;
  activeJobs.set(cleanJobId, job);

  const promise = runJobPipeline(job, {
    srcCues: srcBundle.srcCues || [],
    secondaryCues: srcBundle.secondaryCues || null,
    kmByIndex,
    jobDir,
    outputDir,
    callOptions: {
      provider: job.provider,
      modelName: overrides.modelName || null,
      apiKey: overrides.apiKey || null,
      mockClient,
      mockPlan,
      quotaWaitConfig,
      concurrency,
    },
  });

  return {
    job: buildPublicJobSnapshot(job),
    donePromise: promise,
  };
}

function cancelSrtTranslationJob(jobId) {
  const controller = jobAbortControllers.get(jobId);
  if (controller) controller.abort();
  const job = activeJobs.get(jobId);
  if (!job) return null;
  if (job.status === 'running') {
    job.stage = '🛑 កំពុងបញ្ឈប់ និងរក្សាទុក Checkpoint...';
  }
  return buildPublicJobSnapshot(job);
}

function getSrtTranslationJob(jobId, jobsDir = DEFAULT_JOBS_DIR) {
  hydrateJobsFromDisk(jobsDir);
  const job = activeJobs.get(jobId);
  return job ? buildPublicJobSnapshot(job) : null;
}

function listSrtTranslationJobs(jobsDir = DEFAULT_JOBS_DIR) {
  hydrateJobsFromDisk(jobsDir);
  return [...activeJobs.values()]
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    .slice(0, 20)
    .map(buildPublicJobSnapshot);
}

function listGeneratedKhmerSrts(outputDir = DEFAULT_SRT_KHMER_DIR) {
  if (!fs.existsSync(outputDir)) return [];
  try {
    return fs.readdirSync(outputDir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && /\.srt$/i.test(ent.name))
      .map((ent) => {
        const full = path.join(outputDir, ent.name);
        const st = fs.statSync(full);
        return {
          fileName: ent.name,
          relativePath: `SRT-KHMER/${ent.name}`,
          sizeBytes: st.size,
          updatedAt: st.mtimeMs,
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (_) {
    return [];
  }
}

module.exports = {
  DEFAULT_SRT_KHMER_DIR,
  sanitizeOutputFileName,
  startSrtTranslationJob,
  resumeSrtTranslationJob,
  cancelSrtTranslationJob,
  getSrtTranslationJob,
  listSrtTranslationJobs,
  listGeneratedKhmerSrts,
};
