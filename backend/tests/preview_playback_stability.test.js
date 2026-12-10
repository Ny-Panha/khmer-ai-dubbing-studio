const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = p => fs.readFileSync(path.resolve(__dirname, '../..', p), 'utf8');
function extract(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b).replace(/^export /gm, '');
}
test('live-to-proxy promotion and invalidation cannot change a playing source or audio mode', () => {
  const select = new Function(extract(read('frontend/src/hooks/useProxyPreview.js'), 'export function selectProxyPlaybackSnapshot(', 'export function useProxyPreview(') + '\nreturn selectProxyPlaybackSnapshot;')();
  const live = {sourceKey:'ep10',base:'/ep10',value:{state:'queued'},media:null};
  const fresh = {...live,value:{state:'fresh'},media:{outputVideoUrl:'/proxy-new.mp4'}};
  const stale = {...live,value:{state:'queued'},media:null};
  assert.equal(select(live,fresh,true),live);
  assert.equal(select(live,fresh,false),fresh);
  assert.equal(select(fresh,stale,true),fresh);
  assert.equal(select(fresh,stale,false),stale);
  const other = {...fresh,sourceKey:'ep11',base:'/ep11'};
  assert.equal(select(fresh,other,true),other);
  const explicitLive = {...live,base:null};
  assert.equal(select(fresh,explicitLive,true),explicitLive);
});
test('normal buffer underrun never seeks; only one prolonged explicit seek is recoverable', () => {
  const recover = new Function(extract(read('frontend/src/hooks/useVideoPlayback.js'), 'export function shouldRecoverHungSeek(', '/**') + '\nreturn shouldRecoverHungSeek;')();
  const video = {paused:false,ended:false,seeking:false,readyState:1};
  assert.equal(recover(video,null,12000,0),false);
  assert.equal(recover(video,15,12000,0),false);
  video.seeking = true;
  assert.equal(recover(video,15,7999,0),false);
  assert.equal(recover(video,15,8000,0),true);
  assert.equal(recover(video,15,9000,1),false);
  assert.equal(recover({...video,paused:true},15,9000,0),false);
  assert.equal(recover(video,null,9000,0),false);
});
test('waiting event suspends external sound once and playing resumes once', () => {
  const video = {paused:false,seeking:false}, ref = {current:false};
  let stops=0, starts=0, cancels=0, aborts=0;
  const source = extract(read('frontend/src/components/player/usePlayerAudioSync.js'), '    const handleWaiting = () => {', '    // Single idempotent play listener');
  const h = new Function('v','videoBufferingRef','handlePause','handlePlay','webAudioSchedulerRef','leadingSilenceInflightRef',source+'\nreturn {handleWaiting,handlePlaying};')(
    video, ref, ()=>stops++, ()=>starts++, {current:{lruCache:{cancelPending:()=>cancels++}}}, {current:new Map([['probe',{abort:()=>aborts++}]])});
  h.handleWaiting(); h.handleWaiting();
  assert.equal(ref.current,true); assert.equal(stops,1); assert.equal(cancels,1); assert.equal(aborts,1);
  h.handlePlaying(); h.handlePlaying();
  assert.equal(ref.current,false); assert.equal(starts,1);
});
test('all audio cache callers share a maximum of two in-flight loads', async () => {
  const source=read('frontend/src/utils/webAudioScheduler.js');
  const start=source.indexOf('export class AudioBufferLRUCache'), end=source.indexOf('\nexport class ',start+1);
  assert.ok(start>=0 && end>start);
  let calls=0, releases=[];
  const cacheClass=new Function('AbortController','fetch','performance',source.slice(start,end).replace('export class','class')+'\nreturn AudioBufferLRUCache;')(
    AbortController,()=>{calls++;return new Promise(resolve=>releases.push(()=>resolve({ok:false,status:503})));},performance);
  const cache=new cacheClass(40,{maxConcurrent:2});
  const a=cache.loadAndDecode('a',{}), b=cache.loadAndDecode('b',{});
  assert.equal(await cache.loadAndDecode('c',{}),null);
  assert.equal(calls,2);
  releases.forEach(release=>release());
  await Promise.all([a,b]);
  assert.equal(cache.inflight.size,0);
});
test('preview modes avoid competing new encodes and preserve previous proxy revisions', () => {
  const app=read('frontend/src/App.jsx');
  assert.match(app,/active: !isHomeRoute && previewMode === 'proxy', videoRef/);
  const proxy=read('frontend/src/hooks/useProxyPreview.js');
  assert.match(proxy,/if \(isPlayingLive \|\| \(videoRef\?\.current && !videoRef\.current\.paused\)\)/);
  const source=read('frontend/src/hooks/useSourceProxy.js');
  assert.match(source,/if \(window\.__timelineIsPlaying \|\| \(videoRef\?\.current && !videoRef\.current\.paused\)\)/);
  const server=read('backend/services/proxyPreviewService.js');
  const watchdog=extract(server,'  // Watchdog:',"  if (job.state === 'fresh'");
  assert.doesNotMatch(watchdog,/busy\s*=\s*false/);
  assert.match(server,/stats\.slice\(1\)/);
  assert.match(server,/24 \* 60 \* 60 \* 1000/);
});
