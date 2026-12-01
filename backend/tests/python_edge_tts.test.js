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
test('interactive Python path uses the shared gate and leaves batch transport intact',async()=>{
  const src=fs.readFileSync(path.resolve(__dirname,'../services/ttsService.js'),'utf8');
  const start=src.indexOf('async function synthesizeWithEdgeNeural(');
  const end=src.indexOf('\n/**',start);
  let python=0,node=0,queued=0;
  const run=new Function('cleanTextForTts','fs','path','edgeQueue','synthesizeEditedTextWithPython','synthesizeInteractivePreferred','let edgeRateLimitStreak=0, edgeTtsRateLimitCooldownUntil=0;\n'+src.slice(start,end)+'\nreturn synthesizeWithEdgeNeural;')(
    s=>s,{mkdirSync:()=>{}},path,{run:async fn=>{queued++;return fn();}},
    async()=>{python++;return 'python';},async()=>{node++;return 'node';});
  assert.equal(await run('test','voice','/tmp/out.mp3','+0%','+0Hz',{interactive:true}),'python');
  assert.equal(await run('test','voice','/tmp/out.mp3','+0%','+0Hz',{interactive:true,batch:true}),'node');
  assert.equal(await run('test','voice','/tmp/out.mp3'),'node');
  assert.deepEqual([python,node,queued],[1,2,3]);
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
});
