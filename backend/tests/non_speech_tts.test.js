const test = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldSkipNonSpeechTts,
  getNonSpeechLabel,
  detectMixedVocalizationCue,
  splitMixedVocalizationCue,
  scanEpisodeBrokenSegments,
  validateKhmerTranslationQuality,
} = require('../utils/translationQuality');
const { generateBatchSegmentsAudio, generateSingleSegmentAudio } = require('../services/ttsService');
const { parseSrtContent, parseJsonContent } = require('../utils/subtitleParser');
const { parseGenderCsvContent, applyGenderCsvSliceToSegments, applySrtSegmentsToExisting } = require('../utils/csvSubtitleParser');
const { translateAndValidateKhmer } = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');

test('standalone non-speech & universal interjections skip; real dialogue and mixed cues remain eligible', () => {
  for (const source of ['咳咳咳', '咳，咳！', '【咳嗽声】', '阿嚏', '呼吸声', '哈哈哈', '嘿嘿', '呵呵', '嘻嘻', '哇！', '哇哦', '哦', '喔', '哈？', '啊！', '嗯', '哼', '呃', '咦？', '嘘', '哎呀', '哎呦', 'wow', 'Whoa', 'Ah', 'Oh', 'Ooo', 'Hmm', 'Huh', 'Wow', 'laughter', 'crying', 'sigh', 'gasp', 'scream', 'cough', 'ohh', 'orr', 'haa?', 'huh?']) {
    assert.equal(shouldSkipNonSpeechTts({ originalChineseText: source }), true, source);
    assert.equal(validateKhmerTranslationQuality(getNonSpeechLabel(source), source).valid, true);
  }
  for (const source of ['你怎么咳嗽了', '咳咳，你没事吧', '喂', '是', '好', '嗯好', '哎好', '好啊', '哇，好漂亮', '啊，你怎么来了', '我很好', 'Whoa, are you okay?', 'Yeah', 'Yeah, I agree', 'yep', 'yes', 'no', 'okay', 'or', 'a']) {
    assert.equal(shouldSkipNonSpeechTts({ originalChineseText: source }), false, source);
  }
  assert.equal(shouldSkipNonSpeechTts({ originalChineseText: 'Yeah.', keepOriginal: true, ttsStatus: 'skipped_non_speech' }), false);
  assert.equal(shouldSkipNonSpeechTts({ originalChineseText: '咳咳', manualTextOverridden: true }), false);
  assert.equal(shouldSkipNonSpeechTts({ originalChineseText: '哇', manualTextOverridden: true }), false);
});

test('intentional sound-only cue is neither text-broken nor voice-broken', () => {
  const cue = { id: 1, sourceCueId: 'c1', originalChineseText: '咳咳', khmer: '', startSec: 1, endSec: 2 };
  assert.equal(scanEpisodeBrokenSegments({ scriptData: { segments: [cue] } }).totalBrokenCount, 0);
});

test('batch and force single skip before invoking any speech provider', async () => {
  const cue = { id: 1, sourceCueId: 'c1', originalChineseText: '嗯咳咳咳', khmer: 'ខក់! ខក់!', startSec: 1, endSec: 2, audioPath: 'old.mp3', audioUrl: '/old.mp3' };
  const dialogue = { id: 2, sourceCueId: 'c2', originalChineseText: '你好', khmer: 'សួស្តី', startSec: 2, endSec: 3 };
  let calls = 0;
  const result = await generateBatchSegmentsAudio([cue, dialogue], '', { forceRegen: true, generateSingleFn: async s => { calls++; return { ...s, audioUrl: '/new.mp3', ttsStatus: 'ready' }; } });
  assert.equal(calls, 1);
  assert.equal(result.length, 2);
  assert.equal(result[0].id, cue.id);
  assert.equal(result[0].sourceCueId, cue.sourceCueId);
  assert.equal(result[0].startSec, cue.startSec);
  assert.equal(result[0].endSec, cue.endSec);
  assert.equal(result[0].audioPath, null);
  assert.equal(result[0].ttsStatus, 'skipped_non_speech');
  assert.equal(result.telemetry.skippedNonSpeechCount, 1);
  const single = await generateSingleSegmentAudio(cue, '', { forceRegen: true });
  assert.equal(single.skipTTS, true);
  assert.equal(single.keepOriginal, true);
  assert.equal(single.khmerText, '');
  assert.equal(single.audioUrl, null);
});


test('episode readiness rejects stale generated effects and accepts cleaned skipped cues', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js'), 'utf8');
  const start = source.indexOf('export function checkEpisodeHasAudioReady(');
  const end = source.indexOf('export function resolveEpisodeBgmForPreset(', start);
  assert.ok(start >= 0 && end > start);
  const check = vm.runInNewContext(source.slice(start, end).replace('export function', 'function') + '\ncheckEpisodeHasAudioReady;', {
    shouldSkipNonSpeechTts,
    scanEpisodeBrokenSegments,
    getStoredEpisodeSegments: ep => ep.scriptData?.segments || [],
  });
  const cue = { id: 1, originalChineseText: '咳咳', khmer: 'ខក់! ខក់!', ttsStatus: 'ready', audioUrl: '/old.mp3' };
  const episode = { audioGenerated: true, scriptData: { segments: [cue] } };
  assert.equal(check(episode), false);
  episode.scriptData.segments[0] = { ...cue, ttsStatus: 'skipped_non_speech', audioUrl: null, audioOutdated: false };
  assert.equal(check(episode), true);
});


test('expanded Chinese sound classifier: full-cue matching and backend/frontend parity', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const frontSource = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js'), 'utf8');
  const front = vm.runInNewContext(frontSource.replace(/^export /gm, '') + '\n({getNonSpeechLabel, shouldSkipNonSpeechTts, validateKhmerTranslationQuality});');
  const skip = ['咳咳咳','嗯咳咳咳','嗯，咳咳','呃咳咳','啊咳咳','【咳嗽声】','[咳嗽 吸鼻涕]','阿嚏','打噴嚏聲','喘氣聲','呼吸声','哈哈','哈哈哈','呵呵','嘿嘿','嘿嘿嘿','嘻嘻','噗嗤','哭声','抽泣','嗚嗚嗚','叹气声','[嘆氣]','吸鼻涕','打呵欠','呻吟声','[敲门]','门铃声','脚步声','[背景音乐]','玻璃碎裂声','[小明的笑聲]','[咳嗽][吸鼻涕]','咕噜~','咕噜咕噜','[肚子叫]','扑通','咔嚓','打嗝','打呼噜','心跳声','哇','哇！','哇哦','哦','哦！','喔','噢','哈','哈？','啊','啊啊啊','嗯','嗯嗯','哼','哼哼','呃','咦','诶','欸','唔','哎','哎呀','哎呦','唉','嘘','啧啧','嘶','呸','wow','whoa','woah','oh','ohh','orr','ha','haa?','ah','huh?','hmm','uh','hmph','shh','aiya'];
  const keep = ['喂','是','好','行','嗯好','哎好','好啊','是啊','哇塞','哇靠','哇，好漂亮','啊，你怎么来了','咳咳，我没事','你怎么咳嗽了','我想哭','别笑','哈哈哈你真有趣','[咳嗽]我没事','[旁白]这是我家','[男人]你过来','快深呼吸','叹气','别打喷嚏','我听到门铃声','请敲门','你们肚子还会接话','什么声音野人','这声音','声音也大些','or','a','no','yes','ok','hi','hey'];
  for (const source of skip) {
    const seg = { originalChineseText: source };
    const label = getNonSpeechLabel(source);
    assert.ok(label, source);
    assert.equal(shouldSkipNonSpeechTts(seg), true, source);
    assert.equal(front.shouldSkipNonSpeechTts(seg), true, source);
    assert.equal(front.getNonSpeechLabel(source), label, source);
    assert.equal(validateKhmerTranslationQuality(label, source).valid, true, source);
    assert.equal(front.validateKhmerTranslationQuality(label, source).valid, true, source);
  }
  assert.equal(shouldSkipNonSpeechTts({ originalChineseText: '咕噜~', khmerText: 'សំឡេងពោះរូស~' }), true);
  assert.equal(front.shouldSkipNonSpeechTts({ originalChineseText: '咕噜~', khmerText: 'សំឡេងពោះរូស~' }), true);
  assert.equal(shouldSkipNonSpeechTts({ originalChineseText: '什么声音', khmerText: 'សំឡេងអីហ៎?' }), false);
  assert.equal(front.shouldSkipNonSpeechTts({ originalChineseText: '什么声音', khmerText: 'សំឡេងអីហ៎?' }), false);
  for (const source of keep) {
    const seg = { originalChineseText: source };
    assert.equal(shouldSkipNonSpeechTts(seg), false, source);
    assert.equal(front.shouldSkipNonSpeechTts(seg), false, source);
  }
});
test('sound-only translation and smart compact review never call Gemini', async () => {
  const { retranslateSingleDialogue, retranslateBatchDialogues } = require('../services/geminiService');
  const aiClient = { models: { generateContent: async () => { throw new Error('unexpected Gemini call'); } } };
  const single = await retranslateSingleDialogue('嗯咳咳咳', null, { aiClient });
  assert.equal(single.skipTTS, true);
  assert.equal(single.options[1].text, '');
  assert.equal(single.keepOriginal, true);
  const cues = [{ id: 1, sourceCueId: 'c1', originalChineseText: '嗯咳咳咳', khmer: 'អឹ ខក់!', startSec: 1, endSec: 2, audioUrl: '/old.mp3' }];
  for (const smartReview of [true, false]) {
    const result = await retranslateBatchDialogues(cues, null, { aiClient, smartReview, style: 'compact' });
    assert.equal(result[0].sourceCueId, 'c1');
    assert.equal(result[0].startSec, 1);
    assert.equal(result[0].endSec, 2);
    assert.equal(result[0].khmer, '');
    assert.equal(result[0].skipTTS, true);
    assert.equal(result[0].keepOriginal, true);
    assert.equal(result[0].audioOutdated, true);
  }
});

test('Step 1 SRT/CSV imports and validation keep vocal-only cues original with no Khmer text', () => {
  const parsedSrt = parseSrtContent([
    '1',
    '00:00:01,000 --> 00:00:02,000',
    'Whoa!',
    '',
    '2',
    '00:00:02,100 --> 00:00:03,000',
    'I know.',
  ].join('\n'));
  assert.equal(parsedSrt.success, true);
  assert.equal(parsedSrt.segments[0].skipTts, true);
  assert.equal(parsedSrt.segments[0].keepOriginal, true);
  assert.equal(parsedSrt.segments[0].khmerText, '');
  assert.equal(parsedSrt.segments[1].keepOriginal, false);

  const parsedCsv = parseGenderCsvContent([
    'start,end,gender,khmer_text,chinese_text',
    '00:00:01,00:00:02,male,សំឡេងសើច,laughter',
  ].join('\n'));
  assert.equal(parsedCsv.success, true);
  assert.equal(parsedCsv.cues[0].skipTts, true);
  assert.equal(parsedCsv.cues[0].keepOriginal, true);
  assert.equal(parsedCsv.cues[0].text, '');
  const importedCsv = applyGenderCsvSliceToSegments([], parsedCsv.cues, 'male');
  assert.equal(importedCsv.segments[0].keepOriginal, true);
  assert.equal(importedCsv.segments[0].skipTts, true);
  assert.equal(importedCsv.segments[0].khmerText, '');

  const populatedVocalCsv = parseGenderCsvContent([
    'start,end,gender,khmer_text,chinese_text',
    '00:00:01,00:00:02,male,សំឡេងឧទាន,Whoa!',
  ].join('\n'));
  assert.equal(populatedVocalCsv.cues[0].skipTts, true);
  assert.equal(populatedVocalCsv.cues[0].keepOriginal, true);
  assert.equal(populatedVocalCsv.cues[0].text, '');

  const existingSrtCue = {
    id: 'existing',
    startSec: 1,
    endSec: 2,
    originalChineseText: 'Whoa!',
    khmerText: 'អូ!',
    audioUrl: '/old.mp3',
  };
  const importedSrt = applySrtSegmentsToExisting([existingSrtCue], [parsedSrt.segments[0]]);
  assert.equal(importedSrt.segments[0].keepOriginal, true);
  assert.equal(importedSrt.segments[0].skipTts, true);
  assert.equal(importedSrt.segments[0].khmerText, '');
});

test('CSV import clears stale non-speech flags from short English dialogue answers', () => {
  const existing = [{
    id: 'yeah',
    startSec: 1,
    endSec: 2,
    originalChineseText: 'Yeah.',
    khmerTranslatedText: '',
    skipTts: true,
    keepOriginal: true,
    ttsStatus: 'skipped_non_speech',
    translationStatus: 'skipped_non_speech',
    status: 'skipped_non_speech',
  }];
  const parsed = parseGenderCsvContent([
    'start,end,gender,khmer_text,chinese_text',
    '00:00:01,00:00:02,male,បាទ,Yeah.',
  ].join('\n'));
  const result = applyGenderCsvSliceToSegments(existing, parsed.cues, 'male');
  const yeah = result.segments[0];
  assert.equal(yeah.skipTts, false);
  assert.equal(yeah.keepOriginal, false);
  assert.notEqual(yeah.ttsStatus, 'skipped_non_speech');
  assert.notEqual(yeah.translationStatus, 'skipped_non_speech');
  assert.equal(yeah.khmerText, 'បាទ');
});

test('Step 1 validator treats interjection-only cues as complete without Khmer or AI translation', async () => {
  const result = await translateAndValidateKhmer({
    scriptSegments: [{
      id: 1,
      sourceCueId: 'whoa',
      originalChineseText: 'Whoa!',
      khmerTranslatedText: 'អូ!',
      startSec: 1,
      endSec: 2,
    }],
  });
  const cue = result.validatedSegments[0];
  assert.equal(cue.khmerText, '');
  assert.equal(cue.skipTts, true);
  assert.equal(cue.keepOriginal, true);
  assert.equal(cue.reviewNeeded, false);
  assert.equal(result.validationReport.missingTranslationCount, 0);
});

test('Step 1 validator clears stale vocalization state for a translated short answer', async () => {
  const result = await translateAndValidateKhmer({
    scriptSegments: [{
      id: 1,
      sourceCueId: 'yeah',
      originalChineseText: 'Yeah.',
      khmerTranslatedText: 'បាទ។',
      skipTts: true,
      keepOriginal: true,
      ttsStatus: 'skipped_non_speech',
      translationStatus: 'skipped_non_speech',
      status: 'skipped_non_speech',
    }],
  });
  const yeah = result.validatedSegments[0];
  assert.equal(yeah.skipTts, false);
  assert.equal(yeah.keepOriginal, false);
  assert.equal(yeah.ttsStatus, 'pending');
  assert.equal(yeah.translationStatus, 'translated');
  assert.equal(yeah.khmerText, 'បាទ។');
});

test('skipTts/skipped_non_speech cues and recovered segments with stale _failed count as DONE (0 missing) in backend and frontend', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { buildEpisodeSummary, computeEpisodeSegmentAudioState } = require('../services/episode/episodeSummary');
  const { isSpokenSegment } = require('../routes/audio/audioHelpers');

  const ep = {
    id: 'ep_66',
    episodeNumber: 66,
    scriptData: {
      segments: [
        {
          id: 7,
          originalChineseText: '我从来没有这样的想法',
          khmerText: 'អូនមិនដែលគិតបែបនេះទេ។',
          ttsStatus: 'ready',
          status: 'audio_ready',
          audioGenerated: true,
          audioOutdated: false,
          audioUrl: '/uploads/projects/p/episodes/ep_66/audio/seg_7.mp3',
          audioPath: '/tmp/seg_7.mp3',
          error: 'Audio generation failed to produce valid audio file for segment #7',
          _failed: true,
        },
        {
          id: 26,
          originalChineseText: '切',
          khmerText: 'សំឡេងឧទាន',
          skipTts: true,
          ttsStatus: 'skipped_non_speech',
          status: 'skipped_non_speech',
          audioUrl: null,
          audioOutdated: false,
        },
        {
          id: 27,
          originalChineseText: '片头标题字幕很长的一段文字',
          khmerText: 'ចំណងជើងបើកឆាក',
          skipTts: true,
          ttsStatus: 'skipped_non_speech',
          status: 'skipped_non_speech',
          audioUrl: null,
          audioOutdated: false,
        },
      ],
    },
  };

  // Backend checks
  assert.equal(isSpokenSegment(ep.scriptData.segments[1]), false);
  assert.equal(isSpokenSegment(ep.scriptData.segments[2]), false);
  const broken = scanEpisodeBrokenSegments(ep);
  assert.equal(broken.textBrokenCount, 0);
  assert.equal(broken.voiceBrokenCount, 0);
  assert.equal(broken.totalBrokenCount, 0);

  const audioState = computeEpisodeSegmentAudioState(ep, ep.scriptData.segments);
  assert.equal(audioState.totalSpokenCount, 1);
  assert.equal(audioState.voiceReadyCount, 1);
  assert.equal(audioState.missingAudioCount, 0);
  assert.equal(audioState.allSpokenReady, true);

  const summary = buildEpisodeSummary(ep);
  assert.equal(summary.summaryStats.ar, 1);
  assert.equal(summary.summaryStats.vm, 0);
  assert.equal(summary.summaryStats.vb, 0);

  // Frontend parity checks
  const helperSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/components/dashboard/geminiRouteHelpers.js'), 'utf8');
  const startReady = helperSrc.indexOf('export function checkEpisodeHasAudioReady(');
  const endReady = helperSrc.indexOf('export function resolveEpisodeBgmForPreset(', startReady);
  const startMissing = helperSrc.indexOf('export function getEpisodeMissingAudioCount(');
  const endMissing = helperSrc.indexOf('export function checkEpisodeHasDemucsReady(', startMissing);
  const feHelpers = vm.runInNewContext(
    helperSrc.slice(startReady, endReady).replace('export function', 'function') + '\n' +
    helperSrc.slice(startMissing, endMissing).replace('export function', 'function') + '\n' +
    '({ checkEpisodeHasAudioReady, getEpisodeMissingAudioCount });',
    {
      shouldSkipNonSpeechTts,
      scanEpisodeBrokenSegments,
      getStoredEpisodeSegments: e => e.scriptData?.segments || [],
      isSummaryEpisode: () => false,
      readStatVal: () => 0,
    }
  );
  assert.equal(feHelpers.checkEpisodeHasAudioReady(ep), true);
  assert.equal(feHelpers.getEpisodeMissingAudioCount(ep), 0);

  // Genuinely failed segment must still count as missing
  const failedEp = {
    id: 'ep_99',
    scriptData: {
      segments: [
        {
          id: 1,
          originalChineseText: '你好',
          khmerText: 'សួស្តី',
          ttsStatus: 'error',
          status: 'tts_error',
          audioGenerated: false,
          audioUrl: null,
          _failed: true,
        },
      ],
    },
  };
  assert.equal(buildEpisodeSummary(failedEp).summaryStats.ar, 0);
  assert.equal(buildEpisodeSummary(failedEp).summaryStats.vm, 1);
  assert.equal(feHelpers.checkEpisodeHasAudioReady(failedEp), false);
  assert.equal(feHelpers.getEpisodeMissingAudioCount(failedEp), 1);

  // Standalone scoff cue '切' with empty_text must be skipped as non-speech (never stuck at 0 missing)
  // while real dialogue containing '切' must NOT be skipped.
  assert.equal(shouldSkipNonSpeechTts({ chineseText: '切', khmerText: '' }), true);
  assert.equal(shouldSkipNonSpeechTts({ chineseText: '一切都好', khmerText: '' }), false);
  assert.equal(shouldSkipNonSpeechTts({ chineseText: '切菜', khmerText: '' }), false);
  const scoffEp = {
    id: 'ep_66',
    scriptData: {
      segments: [
        { id: 1, chineseText: '你好', khmerText: 'សួស្តី', audioUrl: '/uploads/ep_66/1.mp3', ttsStatus: 'ready', audioGenerated: true },
        { id: 26, chineseText: '切', khmerText: '', skipTts: true, ttsStatus: 'empty_text', audioOutdated: true, audioUrl: null },
      ],
    },
  };
  assert.equal(scanEpisodeBrokenSegments(scoffEp).totalBrokenCount, 0);
  assert.equal(buildEpisodeSummary(scoffEp).summaryStats.ar, 1);
  assert.equal(feHelpers.checkEpisodeHasAudioReady(scoffEp), true);
  assert.equal(feHelpers.getEpisodeMissingAudioCount(scoffEp), 0);
});

test('BE/FE parity: Yeah/Yes/No/Okay remain real dialogue and mixed-cue detector/splitter behave identically', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const frontSource = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js'), 'utf8');
  const front = vm.runInNewContext(
    frontSource.replace(/^export /gm, '') +
      '\n({getNonSpeechLabel, shouldSkipNonSpeechTts, detectMixedVocalizationCue, splitMixedVocalizationCue});'
  );
  const plain = (val) => JSON.parse(JSON.stringify(val));

  for (const cue of ['[laugh]', '(laugh)', '[sigh]', '[chuckle]', '(sobs)', '(gasps)']) {
    const beLabel = getNonSpeechLabel(cue);
    assert.ok(beLabel, `Expected non-speech label for ${cue}`);
    assert.equal(front.getNonSpeechLabel(cue), beLabel, `FE parity label for ${cue}`);
    assert.equal(shouldSkipNonSpeechTts({ originalChineseText: cue }), true, cue);
    assert.equal(front.shouldSkipNonSpeechTts({ originalChineseText: cue }), true, cue);
    assert.equal(detectMixedVocalizationCue(cue).isMixed, false, cue);
    assert.equal(front.detectMixedVocalizationCue(cue).isMixed, false, cue);
  }

  for (const word of ['Yeah', 'Yeah.', 'Yes', 'No', 'Okay', 'Ok', 'Yep', 'Yup', 'Nope', 'Sure', 'Right', 'Alright', 'All right']) {
    const stale = {
      originalChineseText: word,
      keepOriginal: true,
      skipTts: true,
      ttsStatus: 'skipped_non_speech',
    };
    assert.equal(shouldSkipNonSpeechTts(stale), false, `BE should keep ${word}`);
    assert.equal(front.shouldSkipNonSpeechTts(stale), false, `FE should keep ${word}`);
    assert.equal(detectMixedVocalizationCue(word).isMixed, false, `BE mixed false for ${word}`);
    assert.equal(front.detectMixedVocalizationCue(word).isMixed, false, `FE mixed false for ${word}`);
  }

  const mixedCases = [
    ['嘿嘿果然失忆的傻子最诚实', 'leading', '嘿嘿', '果然失忆的傻子最诚实'],
    ['我就是想起一些好笑的事了嘿嘿嘿', 'trailing', '嘿嘿嘿', '我就是想起一些好笑的事了'],
    ['哈哈哈哈这小白脸竟然想学做山匪', 'leading', '哈哈哈哈', '这小白脸竟然想学做山匪'],
    ['咳咳，我没事', 'leading', '咳咳', '我没事'],
    ['[laugh] Wait what?', 'leading', '[laugh]', 'Wait what?'],
    ['He is lying hahaha', 'trailing', 'hahaha', 'He is lying'],
    ['哈哈哈我不', 'leading', '哈哈哈', '我不'],
    ['哼，别过来', 'leading', '哼', '别过来'],
    ['你管我，哼！', 'trailing', '哼', '你管我'],
    ['【笑声】你别跑', 'leading', '【笑声】', '你别跑'],
    ['(laughs) Stop it', 'leading', '(laughs)', 'Stop it'],
    ['Wait [laugh] really?', 'embedded', '[laugh]', 'Wait really?'],
  ];
  for (const [text, kind, vocalPart, dialoguePart] of mixedCases) {
    const be = detectMixedVocalizationCue(text);
    const fe = plain(front.detectMixedVocalizationCue(text));
    assert.deepEqual(fe, be, `BE/FE detect mismatch for ${text}`);
    assert.equal(be.isMixed, true, text);
    assert.equal(be.kind, kind, text);
    assert.equal(be.vocalPart, vocalPart, text);
    assert.equal(be.dialoguePart, dialoguePart, text);
  }

  for (const nonMixed of ['哈尔滨很冷', '啊这真的吗', '嘿，你去哪', '哈哈哈', '嘿嘿嘿', '咳咳', 'Aha, I see', 'He went home', '你好']) {
    const be = detectMixedVocalizationCue(nonMixed);
    const fe = plain(front.detectMixedVocalizationCue(nonMixed));
    assert.deepEqual(fe, be, `BE/FE non-mixed mismatch for ${nonMixed}`);
    assert.equal(be.isMixed, false, nonMixed);
  }

  const splitLeadBe = splitMixedVocalizationCue('嘿嘿果然失忆的傻子最诚实', 45.0, 48.2);
  const splitLeadFe = plain(front.splitMixedVocalizationCue('嘿嘿果然失忆的傻子最诚实', 45.0, 48.2));
  assert.deepEqual(splitLeadFe, splitLeadBe);
  assert.equal(splitLeadBe.split, true);
  assert.equal(splitLeadBe.kind, 'leading');
  assert.equal(splitLeadBe.vocalSpan.startSec, 45.0);
  assert.equal(splitLeadBe.vocalSpan.endSec, splitLeadBe.dialogueSpan.startSec);
  assert.equal(splitLeadBe.dialogueSpan.endSec, 48.2);
  assert.ok(splitLeadBe.vocalSpan.endSec - splitLeadBe.vocalSpan.startSec >= 0.35);

  const splitTrailBe = splitMixedVocalizationCue('我就是想起一些好笑的事了嘿嘿嘿', 60.4, 64.2);
  const splitTrailFe = plain(front.splitMixedVocalizationCue('我就是想起一些好笑的事了嘿嘿嘿', 60.4, 64.2));
  assert.deepEqual(splitTrailFe, splitTrailBe);
  assert.equal(splitTrailBe.split, true);
  assert.equal(splitTrailBe.kind, 'trailing');
  assert.equal(splitTrailBe.dialogueSpan.endSec, splitTrailBe.vocalSpan.startSec);
  assert.equal(splitTrailBe.vocalSpan.endSec, 64.2);

  const splitTooShort = splitMixedVocalizationCue('哈哈哈哈这小白脸竟然想学做山匪', 0.0, 1.0);
  assert.equal(splitTooShort.split, false);
  assert.equal(splitTooShort.isMixed, true);
  assert.equal(splitTooShort.reason, 'span_too_short');

  const splitEmbedded = splitMixedVocalizationCue('Wait [laugh] really?', 1.0, 4.0);
  assert.equal(splitEmbedded.split, false);
  assert.equal(splitEmbedded.isMixed, true);
  assert.equal(splitEmbedded.reason, 'embedded_not_splittable');

  const splitNotMixed = splitMixedVocalizationCue('你好', 1.0, 3.0);
  assert.equal(splitNotMixed.split, false);
  assert.equal(splitNotMixed.isMixed, false);
});

test('CSV, SRT, and JSON imports auto-mark pure interjections with Khmer filled, keep Yeah/Yes/No/Okay spoken, and report mixedCueCount', () => {
  const csvText = [
    'start,end,gender,khmer_text,chinese_text,skip_tts',
    '00:00:01,00:00:02,male,ហាហាហា,哈哈,',
    '00:00:02,00:00:03,female,ហ៊ឺម,Hmm,',
    '00:00:02.5,00:00:03,male,សើច,[laugh],',
    '00:00:03,00:00:04,male,បរិយាកាស,自定义音效,true',
    '00:00:04,00:00:05,male,បាទ,Yeah,',
    '00:00:05,00:00:06,female,ចាស,Yes,',
    '00:00:06,00:00:07,male,ទេ,No,',
    '00:00:07,00:00:08,female,អូខេ,Okay,',
    '00:00:08,00:00:10,male,ហាហា ឯងល្ងង់មែន,哈哈，你真笨,',
    '00:00:10,00:00:12,female,ចាំបន្តិច,[laugh] Wait what?,',
  ].join('\n');

  const parsedCsv = parseGenderCsvContent(csvText);
  assert.equal(parsedCsv.success, true);
  assert.equal(parsedCsv.keepOriginalCount, 4);
  assert.equal(parsedCsv.keepOriginalAutoMarkedCount, 3);
  assert.equal(parsedCsv.mixedCueCount, 2);
  assert.equal(parsedCsv.cues[0].keepOriginal, true);
  assert.equal(parsedCsv.cues[0].skipTts, true);
  assert.equal(parsedCsv.cues[0].ttsStatus, 'skipped_non_speech');
  assert.equal(parsedCsv.cues[0].nonSpeechLabel, 'សំឡេងសើច');
  assert.equal(parsedCsv.cues[1].keepOriginal, true);
  assert.equal(parsedCsv.cues[1].nonSpeechLabel, 'សំឡេងឧទាន');
  assert.equal(parsedCsv.cues[2].keepOriginal, true);
  assert.equal(parsedCsv.cues[2].keepOriginalAutoMarked, true);
  assert.equal(parsedCsv.cues[2].nonSpeechLabel, 'សំឡេងសើច');
  assert.equal(parsedCsv.cues[3].keepOriginal, true);
  assert.equal(parsedCsv.cues[3].keepOriginalAutoMarked, undefined);
  for (const idx of [4, 5, 6, 7]) {
    assert.equal(parsedCsv.cues[idx].keepOriginal, false);
    assert.equal(parsedCsv.cues[idx].skipTts, false);
  }

  const importedCsv = applyGenderCsvSliceToSegments([], parsedCsv.cues, 'male');
  assert.equal(importedCsv.keepOriginalCount, 4);
  assert.equal(importedCsv.keepOriginalAutoMarkedCount, 3);
  assert.equal(importedCsv.mixedCueCount, 2);
  assert.equal(importedCsv.segments[0].ttsStatus, 'skipped_non_speech');
  assert.equal(importedCsv.segments[4].keepOriginal, false);
  assert.equal(importedCsv.segments[4].skipTts, false);

  // Direct matched_existing with manual cue objects lacking skip flags must still auto-mark interjections
  const existingSegs = [
    { id: 1, startSec: 1, endSec: 2, originalChineseText: '嘿嘿', khmerText: 'ហ៊ឹហ៊ឹ', audioUrl: '/old1.mp3' },
    { id: 2, startSec: 2, endSec: 3, originalChineseText: 'Okay', khmerText: 'អូខេ', keepOriginal: true, skipTts: true, ttsStatus: 'skipped_non_speech' },
    { id: 3, startSec: 3, endSec: 5, originalChineseText: '咳咳，我没事', khmerText: 'ខក់ៗ ខ្ញុំមិនអីទេ' },
  ];
  const matchedCsv = applyGenderCsvSliceToSegments(existingSegs, [
    { startSec: 1, endSec: 2, gender: 'male', text: 'ហ៊ឹហ៊ឹ', chineseText: '' },
    { startSec: 2, endSec: 3, gender: 'female', text: 'អូខេ', chineseText: 'Okay' },
    { startSec: 3, endSec: 5, gender: 'male', text: 'ខក់ៗ ខ្ញុំមិនអីទេ', chineseText: '咳咳，我没事' },
  ], 'male');
  assert.equal(matchedCsv.mode, 'matched_existing');
  assert.equal(matchedCsv.keepOriginalCount, 1);
  assert.equal(matchedCsv.keepOriginalAutoMarkedCount, 1);
  assert.equal(matchedCsv.mixedCueCount, 1);
  assert.equal(matchedCsv.segments[0].keepOriginal, true);
  assert.equal(matchedCsv.segments[0].skipTts, true);
  assert.equal(matchedCsv.segments[0].ttsStatus, 'skipped_non_speech');
  assert.equal(matchedCsv.segments[0].nonSpeechLabel, 'សំឡេងសើច');
  assert.equal(matchedCsv.segments[1].keepOriginal, false);
  assert.equal(matchedCsv.segments[1].skipTts, false);
  assert.notEqual(matchedCsv.segments[1].ttsStatus, 'skipped_non_speech');

  // SRT matched_existing without skip flags auto-marks pure interjection & counts mixed cue
  const srtMatched = applySrtSegmentsToExisting(existingSegs, [
    { startSec: 1, endSec: 2, khmerText: 'ហ៊ឹហ៊ឹ' },
    { startSec: 2, endSec: 3, khmerText: 'អូខេ', originalChineseText: 'Okay', keepOriginal: true, skipTts: true },
    { startSec: 3, endSec: 5, khmerText: 'ខ្ញុំមិនអីទេ', originalChineseText: '咳咳，我没事' },
  ]);
  assert.equal(srtMatched.keepOriginalCount, 1);
  assert.equal(srtMatched.keepOriginalAutoMarkedCount, 1);
  assert.equal(srtMatched.mixedCueCount, 1);
  assert.equal(srtMatched.segments[0].ttsStatus, 'skipped_non_speech');
  assert.equal(srtMatched.segments[1].keepOriginal, false);

  // SRT full import counts mixed + keepOriginal
  const parsedSrt = parseSrtContent([
    '1',
    '00:00:01,000 --> 00:00:02,000',
    '哈哈哈',
    '',
    '2',
    '00:00:02,500 --> 00:00:04,500',
    'He is lying hahaha',
  ].join('\n'));
  assert.equal(parsedSrt.keepOriginalCount, 1);
  assert.equal(parsedSrt.keepOriginalAutoMarkedCount, 1);
  assert.equal(parsedSrt.mixedCueCount, 1);
  const srtFull = applySrtSegmentsToExisting([], parsedSrt.segments);
  assert.equal(srtFull.mode, 'imported_full');
  assert.equal(srtFull.keepOriginalCount, 1);
  assert.equal(srtFull.keepOriginalAutoMarkedCount, 1);
  assert.equal(srtFull.mixedCueCount, 1);

  // JSON import auto-marks pure interjections even with Khmer filled & no skip mark, clears Yeah stale skip, counts mixed cues
  const parsedJson = parseJsonContent([
    { startSec: 1, endSec: 2, chineseText: '啊', khmerText: 'អា!' },
    { startSec: 2, endSec: 3, chineseText: 'Yeah.', khmerText: 'បាទ', keepOriginal: true, skipTts: true, ttsStatus: 'skipped_non_speech' },
    { startSec: 3, endSec: 5, chineseText: '咳咳，我没事', khmerText: 'ខ្ញុំមិនអីទេ' },
    { startSec: 5, endSec: 7, chineseText: 'He is lying hahaha', khmerText: 'គាត់កុហក' },
    { startSec: 7, endSec: 8, chineseText: '自定义', khmerText: '', keepOriginal: true },
  ]);
  assert.equal(parsedJson.success, true);
  assert.equal(parsedJson.keepOriginalCount, 2);
  assert.equal(parsedJson.keepOriginalAutoMarkedCount, 1);
  assert.equal(parsedJson.mixedCueCount, 2);
  assert.equal(parsedJson.segments[0].keepOriginal, true);
  assert.equal(parsedJson.segments[0].skipTts, true);
  assert.equal(parsedJson.segments[0].ttsStatus, 'skipped_non_speech');
  assert.equal(parsedJson.segments[0].khmerText, '');
  assert.equal(parsedJson.segments[1].keepOriginal, false);
  assert.equal(parsedJson.segments[1].skipTts, false);
  assert.notEqual(parsedJson.segments[1].ttsStatus, 'skipped_non_speech');
  assert.equal(parsedJson.segments[1].khmerText, 'បាទ');
});
