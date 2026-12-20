const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldSkipNonSpeechTts, getNonSpeechLabel, scanEpisodeBrokenSegments, validateKhmerTranslationQuality } = require('../utils/translationQuality');
const { generateBatchSegmentsAudio, generateSingleSegmentAudio } = require('../services/ttsService');
const { parseSrtContent } = require('../utils/subtitleParser');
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
