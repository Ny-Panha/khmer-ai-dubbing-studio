const path=require('path'), fs=require('fs');
const svc=require('../backend/services/selectiveCleanBgmService');
const ff=require('../backend/services/ffmpegService');
const d=require('../backend/uploads/projects/SS2/episodes/ep_6/episode-data.json'), segments=d.scriptData.segments;
const dir=path.resolve('backend/uploads/cache/separation/0e340f7363e45454c439e06a3ded3837');
const separatedBgAudioPath=path.join(dir,'selective_clean_bgm.wav');
(async()=>{
const {protectedIntervals}=svc.extractProtectedNonSpeechIntervals(segments);
const speechIntervals=svc.extractSelectiveDialogueIntervals(segments);
console.log(await svc.synthesizeSelectiveCleanBgm({originalAudioPath:d.videoPath,noVocalsPath:path.join(dir,'no_vocals_full.wav'),speechIntervals,protectedIntervals}));
const filter=ff.buildDynamicDuckingFilter(segments,.15,1,[],{cleanBgmMode:'smart'});
fs.writeFileSync('.agents/ep6-filter.txt',filter);
const {buildSpeakingIntervals}=await import('../frontend/src/utils/speechIntervals.js');
const preview=buildSpeakingIntervals(segments,{padBeforeSeconds:0,padAfterSeconds:0,mergeGapSeconds:0,protectNonSpeech:true,preferSourceTiming:true});
const exp=Array.from(filter.matchAll(/gte\(t,([\d.]+)\)\*lt\(t,([\d.]+)\)/g),m=>({start:+m[1],end:+m[2]}));
console.log('parity',JSON.stringify(preview)===JSON.stringify(exp),preview.length,exp.length);
await ff.renderDubbedVideoWithDucking({inputVideoPath:d.videoPath,segments,outputVideoPath:path.resolve('.agents/ep6-step4-export.mp4'),separatedBgAudioPath,enableDemucs:true,cleanBgmMode:'smart',bgVolume:.15,soundMode:'ducking'});
})().catch(e=>{console.error(e.message);process.exitCode=1});
