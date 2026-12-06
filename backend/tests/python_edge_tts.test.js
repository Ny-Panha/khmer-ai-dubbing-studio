const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { runPythonEdgeTts } = require('../services/pythonEdgeTts');
const fs = require('node:fs');
const path = require('node:path');
const input = {text:'សួស្តី & hello',voiceId:'km-KH-PisethNeural',rate:'+0%',pitch:'+0Hz',outputPath:'C:\\temp\\speech.mp3'};
function fixture() {
  let args, opts, executable, timeout, kills=0;
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => { kills++; };
  const pending = runPythonEdgeTts(input,{
    executable:'edge-tts',
    spawnProcess:(exe,a,o)=>{ executable=exe;args=a;opts=o;return child; },
    setTimer:(fn,ms)=>{ assert.equal(ms,14000); timeout=fn; return 1; },
    clearTimer:()=>{},
  });
  return { child,pending,args,opts,executable,expire:()=>timeout(),kills:()=>kills };
}
test('Python CLI receives exact Khmer text and requested voice without shell interpolation',async()=>{
  const f=fixture();
  assert.equal(f.executable,'edge-tts');
  assert.equal(f.opts.shell,false);
  assert.deepEqual(f.args,['--voice',input.voiceId,'--rate=+0%','--pitch=+0Hz','--text='+input.text,'--write-media',input.outputPath]);
  f.child.emit('close',0);
  assert.equal(await f.pending,input.outputPath);
});
test('Python CLI propagates 429 and missing installation',async()=>{
  const f=fixture();
  const check=assert.rejects(f.pending,{status:429});
  f.child.stderr.emit('data','aiohttp.WSServerHandshakeError: 429, message=Too Many Requests');
  f.child.emit('close',1);
  await check;
  const g=fixture();
  const missing=assert.rejects(g.pending,{code:'TTS_PYTHON_MISSING'});
  g.child.emit('error',Object.assign(Error('spawn ENOENT'),{code:'ENOENT'}));
  await missing;
  const h=fixture();
  const closed=assert.rejects(h.pending,(err)=>err.code==='TTS_EMPTY_STREAM' && err.status!==429);
  h.child.stderr.emit('data','edge_tts.exceptions.ConnectionClosedBeforeAudio: close code 1006 ... or rate limiting');
  h.child.emit('close',1);
  await closed;
});
test('superseded Python CLI synthesis kills its child and returns TTS_CANCELLED', async () => {
  const controller = new AbortController();
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  let killed = 0;
  child.kill = () => { killed++; };
  const pending = runPythonEdgeTts({ ...input, signal: controller.signal }, {
    executable: 'edge-tts',
    spawnProcess: () => child,
    setTimer: () => 1,
    clearTimer: () => {},
  });
  controller.abort();
  await assert.rejects(pending, { code: 'TTS_CANCELLED' });
  assert.equal(killed, 1);
});
test('timeout kills child and waits for close before releasing provider slot',async()=>{
  const f=fixture();
  let finished=false;
  const check=assert.rejects(f.pending,{code:'TTS_TIMEOUT'});
  f.pending.catch(()=>{finished=true;});
  f.expire();
  await Promise.resolve();
  assert.equal(f.kills(),1);
  assert.equal(finished,false);
  f.child.emit('close',null);
  await check;
});
test('interactive single-clip and batch both use fast synthesizeInteractivePreferred under shared gate',async()=>{
  const src=fs.readFileSync(path.resolve(__dirname,'../services/ttsService.js'),'utf8');
  const start=src.indexOf('async function synthesizeWithEdgeNeural(');
  const end=src.indexOf('\n/**',start);
  let preferredCalls=[], queueModes=[];
  const run=new Function('cleanTextForTts','fs','path','edgeQueue','synthesizeEditedTextWithPython','synthesizeInteractivePreferred','let edgeRateLimitStreak=0, edgeTtsRateLimitCooldownUntil=0;\n'+src.slice(start,end)+'\nreturn synthesizeWithEdgeNeural;')(
    s=>s,{mkdirSync:()=>{}},path,{run:async (fn, qOpts)=>{queueModes.push(qOpts?.interactive);return fn();}},
    async()=>{throw new Error('should not bypass synthesizeInteractivePreferred');},
    async(_t,_v,_o,_r,_p,opts)=>{preferredCalls.push({batch:opts?.batch===true,budget:opts?.interactiveBudgetMs});return 'preferred';});
  assert.equal(await run('test','voice','/tmp/out.mp3','+0%','+0Hz',{interactive:true}),'preferred');
  assert.equal(await run('test','voice','/tmp/out.mp3','+0%','+0Hz',{interactive:true,batch:true}),'preferred');
  assert.equal(await run('test','voice','/tmp/out.mp3'),'preferred');
  assert.deepEqual(queueModes,[true,false,true]);
  assert.deepEqual(preferredCalls,[
    {batch:false,budget:5000},
    {batch:true,budget:undefined},
    {batch:false,budget:5000},
  ]);
});
test('Python synthesized file is validated before publication and scratch is always cleaned',async()=>{
  const src=fs.readFileSync(path.resolve(__dirname,'../services/ttsService.js'),'utf8');
  const start=src.indexOf('async function synthesizeEditedTextWithPython(');
  const end=src.indexOf('async function synthesizeWithEdgeNeural(',start);
  let calls=[],fail=false;
  const run=new Function('createTtsTempWorkspace','runPythonEdgeTts','validateTtsAudioFile','atomicCommitFile','normalizeEdgeError','console','let edgeTtsRateLimitCooldownUntil=0;\n'+src.slice(start,end)+'\nreturn synthesizeEditedTextWithPython;')(
    ()=>({tempPath:'/tmp/private.mp3',cleanup:()=>calls.push('cleanup')}),
    async()=>{calls.push('python');if(fail)throw Error('429');},
    async()=>calls.push('validate'),()=>calls.push('publish'),e=>e,{log:()=>{}});
  const meta={};
  assert.equal(await run('text','voice','/tmp/out.mp3','+0%','+0Hz',{_synthesisMeta:meta}),'/tmp/out.mp3');
  assert.equal(meta.actualVoiceId,'voice');
  assert.deepEqual(calls,['python','validate','publish','cleanup']);
  calls=[];fail=true;
  await assert.rejects(run('text','voice','/tmp/out.mp3','+0%','+0Hz'),/429/);
  assert.deepEqual(calls,['python','cleanup']);

  const controller = new AbortController();
  calls = [];
  const abortDuringValidation = new Function(
    'createTtsTempWorkspace','runPythonEdgeTts','validateTtsAudioFile','atomicCommitFile','normalizeEdgeError','console',
    'let edgeTtsRateLimitCooldownUntil=0;\n'+src.slice(start,end)+'\nreturn synthesizeEditedTextWithPython;'
  )(
    ()=>({tempPath:'/tmp/private.mp3',cleanup:()=>calls.push('cleanup')}),
    async()=>calls.push('python'),
    async()=>{calls.push('validate');controller.abort();},
    ()=>calls.push('publish'),
    e=>e,
    {log:()=>{}}
  );
  await assert.rejects(
    abortDuringValidation('text','voice','/tmp/out.mp3','+0%','+0Hz',{signal:controller.signal}),
    {code:'TTS_CANCELLED'}
  );
  assert.deepEqual(calls,['python','validate','cleanup']);
});
test('Python transport retries punctuated Khmer on 1006/timeout within budget and never retries 429',async()=>{
  const src=fs.readFileSync(path.resolve(__dirname,'../services/ttsService.js'),'utf8');
  const start=src.indexOf('async function synthesizeEditedTextWithPython(');
  const end=src.indexOf('async function synthesizeWithEdgeNeural(',start);
  const makeRunner=(impl)=>new Function('createTtsTempWorkspace','runPythonEdgeTts','validateTtsAudioFile','atomicCommitFile','normalizeEdgeError','console','let edgeTtsRateLimitCooldownUntil=0;\n'+src.slice(start,end)+'\nreturn synthesizeEditedTextWithPython;')(
    ()=>({tempPath:'/tmp/private.mp3',cleanup:()=>{}}),
    impl,
    async()=>{},()=>{},e=>e,{log:()=>{},warn:()=>{}});

  // Punctuated Khmer sentence getting 1006 on attempt 1 MUST still retry and succeed
  let attempts=0, seenTexts=[];
  const run1006=makeRunner(async({text})=>{
    attempts++; seenTexts.push(text);
    if(attempts===1) throw Object.assign(new Error('Python Edge TTS connection closed before audio (1006)'),{code:'TTS_EMPTY_STREAM'});
  });
  assert.equal(await run1006('គ្រួសារឯងទារប្រាក់ច្រើនពេកហើយ។','km-KH-PisethNeural','/tmp/out.mp3','+0%','+0Hz'),'/tmp/out.mp3');
  assert.equal(attempts,2);
  assert.deepEqual(seenTexts,['គ្រួសារឯងទារប្រាក់ច្រើនពេកហើយ។','គ្រួសារឯងទារប្រាក់ច្រើនពេកហើយ។']);

  // Timeout on attempt 1 retries once (5000ms cap) and succeeds within budget
  let tAttempts=0, seenTimeouts=[];
  const runTimeout=makeRunner(async({timeoutMs})=>{
    tAttempts++; seenTimeouts.push(timeoutMs);
    if(tAttempts===1) throw Object.assign(new Error('Python Edge TTS timed out'),{code:'TTS_TIMEOUT',status:504});
  });
  assert.equal(await runTimeout('ចុះសៅឯណា?','km-KH-SreymomNeural','/tmp/out.mp3','+0%','+0Hz'),'/tmp/out.mp3');
  assert.equal(tAttempts,2);
  assert.equal(seenTimeouts[0],5000);

  // Interactive caps at 2 attempts (1 initial + 1 quick retry) when consecutive timeouts occur
  let maxTimeoutAttempts=0;
  const runAlwaysTimeout=makeRunner(async()=>{
    maxTimeoutAttempts++;
    throw Object.assign(new Error('Python Edge TTS timed out'),{code:'TTS_TIMEOUT',status:504});
  });
  await assert.rejects(runAlwaysTimeout('ចុះសៅឯណា?','km-KH-SreymomNeural','/tmp/out.mp3','+0%','+0Hz'),{code:'TTS_TIMEOUT'});
  assert.equal(maxTimeoutAttempts,2);

  // Unpunctuated Khmer appends ។ on 1006 retry
  let uAttempts=0, uTexts=[];
  const runUnpunct=makeRunner(async({text})=>{
    uAttempts++; uTexts.push(text);
    if(uAttempts===1) throw Object.assign(new Error('Python Edge TTS connection closed before audio (1006)'),{code:'TTS_EMPTY_STREAM'});
  });
  await runUnpunct('សួស្តី','km-KH-PisethNeural','/tmp/out.mp3','+0%','+0Hz');
  assert.deepEqual(uTexts,['សួស្តី','សួស្តី។']);

  // Confirmed 429 must NEVER retry
  let rAttempts=0;
  const run429=makeRunner(async()=>{
    rAttempts++;
    throw Object.assign(new Error('Python Edge TTS returned 429'),{status:429});
  });
  await assert.rejects(run429('សួស្តី។','km-KH-PisethNeural','/tmp/out.mp3','+0%','+0Hz'),/429/);
  assert.equal(rAttempts,1);
});

test('persistent worker drains stderr, guards stdin EPIPE, and kills/respawns on watchdog timeout', () => {
  const pyWorkerSrc = fs.readFileSync(path.resolve(__dirname, '../workers/edge_tts_worker.py'), 'utf8');
  const jsWorkerSrc = fs.readFileSync(path.resolve(__dirname, '../services/pythonEdgeTts.js'), 'utf8');
  const routeSrc =
    fs.readFileSync(path.resolve(__dirname, '../routes/audio/ttsSingleSegmentHandler.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.resolve(__dirname, '../routes/audio/ttsGenerateRoutes.js'), 'utf8');

  // 1. Python worker: explicit stdout flush + line buffering + in-memory buffer before writing file + max_retries=0
  assert.ok(pyWorkerSrc.includes('sys.stdout.flush()'), 'edge_tts_worker.py must flush stdout');
  assert.ok(pyWorkerSrc.includes('line_buffering=True'), 'edge_tts_worker.py must enable stdout line buffering');
  assert.ok(pyWorkerSrc.includes('asyncio.wait_for('), 'edge_tts_worker.py must enforce asyncio.wait_for timeout');
  assert.ok(pyWorkerSrc.includes('max_retries=0'), 'edge_tts_worker.py must set max_retries=0 so Python never stacks multi-second retries');
  assert.ok(pyWorkerSrc.includes('req.get("cmd") == "cancel"'), 'edge_tts_worker.py must cancel superseded synthesis tasks');
  assert.ok(!pyWorkerSrc.includes('comm.save('), 'edge_tts_worker.py must buffer audio bytes before opening outputPath (no locked 0-byte Windows files)');

  // 2. Node pythonEdgeTts: stdin error guard (EPIPE), stderr draining, and kill+recycle on watchdog timeout
  assert.ok(jsWorkerSrc.includes("child.stdin?.on('error'"), 'pythonEdgeTts.js must guard child.stdin error (EPIPE)');
  assert.ok(jsWorkerSrc.includes("child.stderr?.on('data'"), 'pythonEdgeTts.js must drain child.stderr to prevent Windows pipe deadlock');
  assert.ok(jsWorkerSrc.includes('worker.recycle(timeoutErr)'), 'pythonEdgeTts.js must kill/recycle hung worker on timeout');
  assert.ok(jsWorkerSrc.includes("JSON.stringify({ cmd: 'cancel', id })"), 'pythonEdgeTts.js must forward request cancellation to the persistent worker');
  assert.ok(jsWorkerSrc.includes('runViaPersistentWorker({ text, voiceId, rate, pitch, outputPath, timeoutMs, signal })'), 'pythonEdgeTts.js must forward abort signals into the warm worker');

  // 3. audioRoutes single segment: interactive fast-lane default + safe error handling (no unhandled rejection)
  assert.ok(routeSrc.includes('const isInteractiveSingle = req.body.batch !== true && req.body.interactive !== false;'), 'Single-segment /api/generate-audio must default to interactive fast-lane');
  assert.ok(routeSrc.includes('if (req.aborted || res.destroyed || res.headersSent || res.writableEnded || err?.code === "TTS_CANCELLED")'), 'audioRoutes must discard disconnected or superseded requests');
  assert.match(routeSrc, /const generateClip = \(signal\)[\s\S]*?batch: req\.body\.batch === true,\s*signal,/, 'audioRoutes must pass the request signal to segment synthesis');
  assert.ok(routeSrc.includes('Number(upstream.status) ||'), 'audioRoutes catch block must safely default missing HTTP status');
});

test('uploadWorkspace safeRmDir suppresses Windows EBUSY/EPERM without crashing', () => {
  const { safeRmDir } = require('../utils/uploadWorkspace');
  const origRmSync = fs.rmSync;
  let called = 0;
  fs.rmSync = () => {
    called++;
    throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
  };
  try {
    assert.doesNotThrow(() => safeRmDir(path.join(require('node:os').tmpdir(), 'nonexistent-ebusy-dir-' + Date.now())));
    assert.equal(called, 1);
  } finally {
    fs.rmSync = origRmSync;
  }
});

test('synthesizeWithEdgeNeural strips trailing Khmer khan (។) by turn 3 after repeated 1006 in batch mode', async () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../services/ttsService.js'), 'utf8');
  const start = src.indexOf('async function synthesizeWithEdgeNeural(');
  const end = src.indexOf('\n/**', start);
  const seenTexts = [];
  const run = new Function(
    'cleanTextForTts', 'fs', 'path', 'edgeQueue', 'synthesizeEditedTextWithPython', 'synthesizeInteractivePreferred',
    'let edgeRateLimitStreak=0, edgeTtsRateLimitCooldownUntil=0;\n' + src.slice(start, end) + '\nreturn synthesizeWithEdgeNeural;'
  )(
    (s) => s,
    { mkdirSync: () => {} },
    path,
    { run: async (fn) => fn({}) },
    async () => { throw new Error('unused'); },
    async (t) => {
      seenTexts.push(t);
      if (t.endsWith('។')) {
        throw Object.assign(new Error('Python Edge TTS connection closed before audio (1006)'), { code: 'TTS_EMPTY_STREAM' });
      }
      return '/tmp/ok.mp3';
    }
  );

  const out = await run('បាទៗ ឯងគឺជា Qilin។', 'km-KH-PisethNeural', '/tmp/ok.mp3', '+0%', '+0Hz', { batch: true });
  assert.equal(out, '/tmp/ok.mp3');
  assert.deepEqual(seenTexts, [
    'បាទៗ ឯងគឺជា Qilin។',
    'បាទៗ ឯងគឺជា Qilin។',
    'បាទៗ ឯងគឺជា Qilin',
  ]);
});
