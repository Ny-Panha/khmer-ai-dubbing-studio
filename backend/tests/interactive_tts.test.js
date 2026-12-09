const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const read = p => fs.readFileSync(path.resolve(__dirname, '../..', p), 'utf8');
function extract(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
test('interactive frontend coalesces identical requests and clears failed requests', async () => {
  let calls = 0, fail = false, release;
  const source = read('frontend/src/services/api/audioApi.js');
  const request = vm.runInNewContext(extract(source, 'const interactiveTtsInFlight', '/**') + '\nrequestInteractiveTts;', {
    AbortController, setTimeout, clearTimeout,
    fetch: async () => { calls++; if (fail) throw Error('network'); await new Promise(r => { release = r; }); return {}; },
    parseResponseJson: async () => ({segment:{id:1}}),
  });
  const first = request('payload');
  const duplicate = request('payload');
  assert.equal(calls, 1);
  release();
  assert.equal((await first).id, 1);
  assert.equal((await duplicate).id, 1);
  fail = true;
  await assert.rejects(request('payload'), /network/);
  await assert.rejects(request('payload'), /network/);
  assert.equal(calls, 3);
});
test('interactive frontend keeps a shared synthesis alive until every same-payload caller is superseded', async () => {
  let calls = 0, transportSignal;
  const request = vm.runInNewContext(
    extract(read('frontend/src/services/api/audioApi.js'), 'const interactiveTtsInFlight', '/**') + '\nrequestInteractiveTts;',
    {
      AbortController, setTimeout, clearTimeout,
      fetch: async (_url, { signal }) => {
        calls++;
        transportSignal = signal;
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })));
        });
      },
      parseResponseJson: async () => ({ segment: { id: 1 } }),
    }
  );
  const firstCaller = new AbortController();
  const secondCaller = new AbortController();
  const first = request('same-payload', firstCaller.signal);
  const second = request('same-payload', secondCaller.signal);
  await Promise.resolve();
  assert.equal(calls, 1);

  firstCaller.abort();
  await assert.rejects(first, { code: 'TTS_CANCELLED' });
  assert.equal(transportSignal.aborted, false, 'A duplicate live caller must keep the shared request running');

  secondCaller.abort();
  await assert.rejects(second, { code: 'TTS_CANCELLED' });
  assert.equal(transportSignal.aborted, true, 'The last superseded caller must abort the network request');
});
test('interactive frontend abort does not retry POST', async () => {
  let calls = 0, deadline;
  const request = vm.runInNewContext(extract(read('frontend/src/services/api/audioApi.js'), 'const interactiveTtsInFlight', '/**') + '\nrequestInteractiveTts;', {
    AbortController, setTimeout: (cb, ms) => { assert.equal(ms, 45000); deadline = cb; return 1; }, clearTimeout: () => {},
    fetch: async (_url, {signal}) => { calls++; await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('abort'), {name:'AbortError'})))); },
  });
  const pending = request('payload');
  deadline();
  await assert.rejects(pending, {code:'TTS_TIMEOUT'});
  assert.equal(calls, 1);
});
test('server single flight shares active synthesis and allows retry after failure', async () => {
  const run = vm.runInNewContext(
    extract(read('backend/routes/audio/audioHelpers.js'), 'const interactiveSingleJobs', 'function countUniqueSegmentMp3s') + '\nsingleFlightInteractiveTts;',
    { AbortController }
  );
  let calls=0, release;
  const work=()=>{calls++;return new Promise(r=>{release=r;});};
  const a=run('clip',work), b=run('clip',work);
  assert.equal(a,b);
  await Promise.resolve();
  assert.equal(calls,1);
  release(42);
  assert.equal(await a,42);
  await assert.rejects(run('clip',()=>{throw Error('failed');}),/failed/);
  assert.equal(await run('clip',()=>7),7);
});
test('server single flight cancels shared synthesis only after all requesters disconnect', async () => {
  const run = vm.runInNewContext(
    extract(read('backend/routes/audio/audioHelpers.js'), 'const interactiveSingleJobs', 'function countUniqueSegmentMp3s') + '\nsingleFlightInteractiveTts;',
    { AbortController }
  );
  let calls = 0, release, sharedSignal;
  const generate = (signal) => {
    calls++;
    sharedSignal = signal;
    return new Promise((resolve, reject) => {
      release = resolve;
      signal.addEventListener('abort', () => reject(Object.assign(Error('cancelled'), { code: 'TTS_CANCELLED' })));
    });
  };
  const firstRequest = new AbortController();
  const secondRequest = new AbortController();
  const first = run('same-job', generate, firstRequest.signal);
  const second = run('same-job', generate, secondRequest.signal);
  await Promise.resolve();
  assert.equal(calls, 1);

  firstRequest.abort();
  await assert.rejects(first, { code: 'TTS_CANCELLED' });
  assert.equal(sharedSignal.aborted, false);

  release('audio');
  assert.equal(await second, 'audio');
  secondRequest.abort();
  assert.equal(sharedSignal.aborted, false, 'Settled synthesis must not be aborted after success');
});
test('provider timeout closes stream and never publishes a late clip', async () => {
  let expire, finishMetadata, closed = 0, published = 0, streamed = 0;
  class FakeTts {
    setMetadata() {return new Promise(r=>{finishMetadata=r;});}
    toStream(){streamed++;throw Error('late stream');}
    close(){closed++;}
  }
  const source = read('backend/services/ttsService.js');
  const generate = vm.runInNewContext(extract(source, 'async function synthesizeInteractiveEdge(', 'async function synthesizeWithEdgeNeural(') + '\nsynthesizeInteractiveEdge;', {
    MsEdgeTTS:FakeTts, OUTPUT_FORMAT:{AUDIO_24KHZ_96KBITRATE_MONO_MP3:'mp3'}, path,
    crypto:{randomBytes:()=>Buffer.from('unique')},
    setTimeout:(cb,ms)=>{assert.equal(ms,5000);expire=cb;return 1;}, clearTimeout:()=>{},
    createTtsTempWorkspace:()=>({tempPath:'/tmp/speech.mp3',cleanup:()=>{}}), atomicCommitFile:()=>{published++;},
    validateTtsAudioFile:async()=>{},
  });
  const pending=generate('សួស្តី','km-KH-PisethNeural','/tmp/target.mp3','+0%','+0Hz');
  expire();
  await assert.rejects(pending,{code:'TTS_TIMEOUT'});
  finishMetadata();
  await Promise.resolve();await Promise.resolve();
  assert.ok(closed>0);
  assert.equal(streamed,0);
  assert.equal(published,0);
});
test('single clip regeneration uses verified cache, preserves trim and avoids eager episode mix', () => {
  const source=extract(read('frontend/src/hooks/audio-dubbing/useSingleSegmentRegen.js'), 'const handleRegenerateSingleSegment', '// Update Voice Settings');
  assert.match(source,/forceRegen: false/);
  assert.match(source,/preserveTrim: true/);
  assert.match(source,/interactive: true/);
  assert.match(source,/updatedSeg\.audioEndSec/);
  assert.match(source,/if \(!\(seriesId && episodeId\)/);
  assert.match(source,/if \(!isCurrent\(\)\)/);
});

test('server remains authoritative for rate limits; cached audio can still be fetched', async () => {
  let calls=0;
  const request=vm.runInNewContext(extract(read('frontend/src/services/api/audioApi.js'),'const interactiveTtsInFlight','/**')+'\nrequestInteractiveTts;',{
    AbortController,setTimeout,clearTimeout,
    fetch:async()=>({index:++calls}),
    parseResponseJson:async res=>{
      if(res.index===1) throw Object.assign(Error('rate limited'),{status:429,data:{code:'TTS_RATE_LIMIT',retryAfterSec:30}});
      return {segment:{audioUrl:'/cached.mp3'}};
    }
  });
  await assert.rejects(request('new text'),{status:429});
  assert.equal((await request('cached text')).audioUrl,'/cached.mp3');
  assert.equal(calls,2);
});
test('preferred provider uses fast Node WebSocket primary (3.5s), falls back to Python on timeout/429, and honors Retry-After', async () => {
  const source=read('backend/services/ttsService.js');
  let now=1000, wsCalls=0, pyCalls=0, wsMode='ok', pyMode='ok', pythonInstalled=true, seenBudgets=[];
  const make=vm.runInNewContext('let edgeTtsRateLimitCooldownUntil=0, msEdgeRateLimitCooldownUntil=0, msEdgeConsecutiveFailures=0, interactiveEdgeActive=false, edgeRateLimitStreak=0;\n'+extract(source,'function isRateLimit429Error(', '/**')+'\n'+extract(source,'function parseEdgeRetryAfterMs(', 'async function synthesizeEditedTextWithPython(')+'\nsynthesizeInteractivePreferred;',{
    Date:{now:()=>now,parse:Date.parse}, path, crypto:{randomBytes:()=>Buffer.from('test')}, setTimeout, clearTimeout, console:{warn:()=>{},log:()=>{}},
    isTransientTtsError:(e)=>Boolean(e && (e.code==='TTS_TIMEOUT'||e.code==='ECONNRESET')),
    isEdgeTtsCliAvailable:()=>pythonInstalled,
    synthesizeInteractiveEdge:async(_t,_v,_o,_r,_p,opts)=>{
      wsCalls++; seenBudgets.push(opts?.interactiveBudgetMs);
      if(wsMode==='ok') return '/tmp/node-ws.mp3';
      if(wsMode==='429') throw Object.assign(Error('429'),{headers:{'retry-after':'45'}});
      if(wsMode==='timeout') throw Object.assign(Error('timed out'),{code:'TTS_TIMEOUT',status:504});
      throw Object.assign(Error('socket hang up'),{code:'ECONNRESET'});
    },
    synthesizeEditedTextWithPython:async(_t,_v,_o,_r,_p,opts)=>{
      pyCalls++;
      if(pyMode==='429') throw Object.assign(Error('429'),{headers:{'retry-after':'45'}});
      return '/tmp/python-fallback.mp3';
    },
    createTtsTempWorkspace:()=>({tempPath:'/tmp/speech.mp3',cleanup:()=>{}}),validateTtsAudioFile:async()=>{},atomicCommitFile:()=>{}
  });
  const runInteractive = (...args) => make(...args, { interactive: true });
  // Non-interactive single TTS keeps its existing 5s budget.
  assert.equal(await make('text','voice','/tmp/target.mp3','+0%','+0Hz'),'/tmp/node-ws.mp3');
  assert.deepEqual([wsCalls,pyCalls,seenBudgets[0]],[1,0,5000]);

  // Interactive voice switch uses the shorter 3500ms budget.
  assert.equal(await runInteractive('text','voice','/tmp/target.mp3','+0%','+0Hz'),'/tmp/node-ws.mp3');
  assert.deepEqual([wsCalls,pyCalls,seenBudgets[1]],[2,0,3500]);

  // Timeout on Node WebSocket immediately falls back once to Python.
  wsMode='timeout';
  assert.equal(await runInteractive('text','voice','/tmp/target.mp3','+0%','+0Hz'),'/tmp/python-fallback.mp3');
  assert.deepEqual([wsCalls,pyCalls],[3,1]);

  // Node WebSocket 429 rescues via Python (different host) and skips Node WS during 45s cooldown.
  wsMode='429';
  assert.equal(await runInteractive('text','voice','/tmp/target.mp3','+0%','+0Hz'),'/tmp/python-fallback.mp3');
  assert.deepEqual([wsCalls,pyCalls],[4,2]);
  assert.equal(await runInteractive('text','voice','/tmp/target.mp3','+0%','+0Hz'),'/tmp/python-fallback.mp3');
  assert.deepEqual([wsCalls,pyCalls],[4,3]); // Node WS skipped while in cooldown

  // 4. If Python ALSO returns 429, global cooldown activates and honors Retry-After without calling either transport
  pyMode='429';
  await assert.rejects(runInteractive('text','voice','/tmp/target.mp3','+0%','+0Hz'),{code:'TTS_RATE_LIMIT',retryAfterSec:45});
  await assert.rejects(runInteractive('text','voice','/tmp/target.mp3','+0%','+0Hz'),{code:'TTS_RATE_LIMIT',retryAfterSec:45});
  assert.deepEqual([wsCalls,pyCalls],[4,4]);

  // 5. After cooldown expires and Python is unavailable, Node WS 429 enters global cooldown immediately
  now+=46000; pythonInstalled=false;
  await assert.rejects(runInteractive('text','voice','/tmp/target.mp3','+0%','+0Hz'),{code:'TTS_RATE_LIMIT',retryAfterSec:45});
  assert.deepEqual([wsCalls,pyCalls],[5,4]);
});

test('interactive transient failures trip a 15s Node WebSocket circuit breaker and a later success resets it', async () => {
  const source = read('backend/services/ttsService.js');
  let now = 1000;
  const state = { wsCalls: 0, pyCalls: 0, wsMode: 'timeout', pyMode: 'ok' };
  const make = vm.runInNewContext(
    'let edgeTtsRateLimitCooldownUntil=0, msEdgeRateLimitCooldownUntil=0, msEdgeConsecutiveFailures=0, edgeRateLimitStreak=0;\n' +
      extract(source, 'function isRateLimit429Error(', '/**') + '\n' +
      extract(source, 'function parseEdgeRetryAfterMs(', 'async function synthesizeEditedTextWithPython(') +
      '\nsynthesizeInteractivePreferred;',
    {
      Date: { now: () => now, parse: Date.parse },
      path,
      crypto: { randomBytes: () => Buffer.from('test') },
      Error,
      setTimeout,
      clearTimeout,
      console: { warn: () => {}, log: () => {} },
      isTransientTtsError: (err) => ['TTS_TIMEOUT', 'TTS_EMPTY_STREAM', 'ECONNRESET'].includes(err?.code),
      isEdgeTtsCliAvailable: () => true,
      synthesizeInteractiveEdge: async () => {
        state.wsCalls += 1;
        if (state.wsMode === 'timeout') throw Object.assign(Error('timed out'), { code: 'TTS_TIMEOUT' });
        if (state.wsMode === 'empty') throw Object.assign(Error('empty stream'), { code: 'TTS_EMPTY_STREAM' });
        if (state.wsMode === 'reset') throw Object.assign(Error('socket reset'), { code: 'ECONNRESET' });
        return '/tmp/node-ws.mp3';
      },
      synthesizeEditedTextWithPython: async () => {
        state.pyCalls += 1;
        if (state.pyMode === 'empty') {
          throw Object.assign(Error('TTS empty stream'), { code: 'TTS_EMPTY_STREAM' });
        }
        return '/tmp/python-fallback.mp3';
      },
      createTtsTempWorkspace: () => ({ tempPath: '/tmp/speech.mp3', cleanup: () => {} }),
      validateTtsAudioFile: async () => {},
      atomicCommitFile: () => {},
    }
  );
  const runInteractive = (...args) => make(...args, { interactive: true });

  await runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz');
  state.wsMode = 'empty';
  await runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz');
  assert.deepEqual([state.wsCalls, state.pyCalls], [2, 2]);

  now += 14999;
  state.pyMode = 'empty';
  await assert.rejects(runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz'), /TTS empty stream/);
  assert.deepEqual([state.wsCalls, state.pyCalls], [2, 3], 'Node transport stays parked until cooldown expires');

  now += 1;
  state.pyMode = 'ok';
  state.wsMode = 'ok';
  await runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz');
  state.wsMode = 'timeout';
  await runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz');
  state.wsMode = 'reset';
  await runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz');
  state.wsMode = 'timeout';
  await runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz');
  await runInteractive('text', 'voice', '/tmp/target.mp3', '+0%', '+0Hz');
  assert.deepEqual([state.wsCalls, state.pyCalls], [7, 7], 'Only consecutive timeouts/empty streams trip the breaker; Node success resets it');
});


test('edited clip retries confirmed 429 once and succeeds without a second click', async () => {
  const src=read('frontend/src/hooks/audio-dubbing/audioDubbingHelpers.js');
  const retry=vm.runInNewContext(extract(src,'export async function retryEditedClipTts(', 'const isCustomClipSpeed').replace('export async function','async function')+'\nretryEditedClipTts;');
  let now=0, calls=0, deadlines=[];
  const result=await retry(async()=>{
    calls++;
    if(calls===1) throw Object.assign(Error('rate limit'),{status:429,data:{code:'TTS_RATE_LIMIT',retryAfterSec:2}});
    return {audioUrl:'/new.mp3'};
  },{isCurrent:()=>true, onCooldown:v=>deadlines.push(v), now:()=>now,sleep:async ms=>{now+=ms;}});
  assert.equal(result.audioUrl,'/new.mp3');
  assert.equal(calls,2);
  assert.equal(now,2250);
  assert.equal(deadlines[0],2250);
  assert.equal(deadlines.at(-1),null);
});
test('edited clip cancels stale queued work and never retries ambiguous timeout', async () => {
  const retry=vm.runInNewContext(extract(read('frontend/src/hooks/audio-dubbing/audioDubbingHelpers.js'),'export async function retryEditedClipTts(', 'const isCustomClipSpeed').replace('export async function','async function')+'\nretryEditedClipTts;');
  let now=0,calls=0,current=true;
  const rate=()=>{calls++;throw Object.assign(Error('rate limit'),{code:'TTS_RATE_LIMIT',retryAfterSec:60});};
  const result=await retry(rate,{isCurrent:()=>current,now:()=>now,sleep:async ms=>{now+=ms;current=false;}});
  assert.equal(result,null);
  assert.equal(calls,1);
  calls=0;
  await assert.rejects(retry(()=>{calls++;throw Object.assign(Error('timeout'),{code:'TTS_TIMEOUT'});},{isCurrent:()=>true}),{code:'TTS_TIMEOUT'});
  assert.equal(calls,1);
});
test('edited clip stops after the second confirmed rejection or long cooldown', async () => {
  const retry=vm.runInNewContext(extract(read('frontend/src/hooks/audio-dubbing/audioDubbingHelpers.js'),'export async function retryEditedClipTts(', 'const isCustomClipSpeed').replace('export async function','async function')+'\nretryEditedClipTts;');
  let now=0,calls=0;
  const rate=seconds=>()=>{calls++;throw Object.assign(Error('rate limit'),{code:'TTS_RATE_LIMIT',retryAfterSec:seconds});};
  const options={isCurrent:()=>true,now:()=>now,sleep:async ms=>{now+=ms;}};
  await assert.rejects(retry(rate(1),options),{code:'TTS_RATE_LIMIT'});
  assert.equal(calls,2);
  calls=0;
  await assert.rejects(retry(rate(180),options),{code:'TTS_RATE_LIMIT'});
  assert.equal(calls,1);
});
test('edited clip retries confirmed 1006 empty-stream 503 once and succeeds', async () => {
  const retry=vm.runInNewContext(extract(read('frontend/src/hooks/audio-dubbing/audioDubbingHelpers.js'),'export async function retryEditedClipTts(', 'const isCustomClipSpeed').replace('export async function','async function')+'\nretryEditedClipTts;');
  let now=0,calls=0;
  const res=await retry(async()=>{
    calls++;
    if(calls===1) throw Object.assign(Error('1006'),{status:503,data:{code:'TTS_EMPTY_STREAM',retryAfterSec:2}});
    return {audioUrl:'/ok.mp3'};
  },{isCurrent:()=>true,now:()=>now,sleep:async ms=>{now+=ms;}});
  assert.equal(res.audioUrl,'/ok.mp3');
  assert.equal(calls,2);
  assert.equal(now,2250);
});
