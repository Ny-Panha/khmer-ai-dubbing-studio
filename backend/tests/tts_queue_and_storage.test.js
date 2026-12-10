const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTtsQueue, getConfiguredTtsConcurrency } = require('../services/ttsQueue');
const { createUploadWorkspace } = require('../utils/uploadWorkspace');

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function clock() {
  let time = 0, next = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, ms) => { timers.set(++next, { fn, at: time + ms }); return next; },
    clearTimer: id => timers.delete(id),
    advance: async ms => {
      const end = time + ms;
      while (true) {
        const item = Array.from(timers.entries()).filter(([, t]) => t.at <= end).sort((a,b) => a[1].at - b[1].at)[0];
        if (!item) break;
        timers.delete(item[0]);
        time = item[1].at;
        item[1].fn();
        await flush();
      }
      time = end;
      await flush();
    },
  };
}
test('single and batch share one provider slot; interactive takes priority over waiting batch', async () => {
  const q = createTtsQueue({...clock(),concurrency:1});
  const order = [];
  let release;
  const a = q.run(() => { order.push('active batch'); return new Promise(r => release = r); }, {interactive:false});
  const b = q.run(() => { order.push('waiting batch'); return 'batch'; }, {interactive:false});
  const c = q.run(() => { order.push('interactive'); return 'single'; });
  await flush();
  assert.deepEqual(order, ['active batch']);
  assert.deepEqual(q.stats(), {active:1,pending:2,limit:1,maxConcurrency:1});
  release('done');
  assert.deepEqual(await Promise.all([a,b,c]), ['done','batch','single']);
  await flush();
  assert.deepEqual(order, ['active batch','interactive','waiting batch']);
  assert.deepEqual(q.stats(), {active:0,pending:0,limit:1,maxConcurrency:1});
});

test('background work can detect active or queued interactive TTS requests', async () => {
  const q = createTtsQueue({...clock(),concurrency:1});
  let releaseBatch;
  const batch = q.run(() => new Promise(resolve => { releaseBatch = resolve; }), {interactive:false});
  await flush();
  assert.equal(q.hasInteractiveWork(), false);

  const interactive = q.run(() => 'interactive');
  await flush();
  assert.equal(q.hasInteractiveWork(), true);
  releaseBatch('batch');
  assert.deepEqual(await Promise.all([batch, interactive]), ['batch', 'interactive']);
  await flush();
  assert.equal(q.hasInteractiveWork(), false);

  let releaseInteractive;
  const activeInteractive = q.run(() => new Promise(resolve => { releaseInteractive = resolve; }));
  await flush();
  assert.equal(q.hasInteractiveWork(), true);
  releaseInteractive('done');
  assert.equal(await activeInteractive, 'done');
  await flush();
  assert.equal(q.hasInteractiveWork(), false);
});

test('batch retries one confirmed 429 after shared cooldown and interactive never opens a socket during it', async () => {
  const time = clock();
  let until = 0, calls = 0;
  const error = () => Object.assign(Error('429'), {code:'TTS_RATE_LIMIT', retryAfterSec:Math.ceil((until-time.now())/1000)});
  const q = createTtsQueue({...time, getCooldownError:()=>until>time.now()?error():null});
  const batch = q.run(() => {
    if (++calls === 1) { until=time.now()+10000; throw error(); }
    return 'ok';
  }, {interactive:false});
  await flush();
  await assert.rejects(q.run(()=>{calls++;}), {code:'TTS_RATE_LIMIT'});
  await time.advance(9999);
  assert.equal(calls,1);
  await time.advance(1);
  assert.equal(await batch,'ok');
  assert.equal(calls,2);
});

test('queued cancellation and timeout never start discarded work', async () => {
  const time = clock();
  const q = createTtsQueue({...time,concurrency:1,interactiveWaitMs:8000});
  let release,calls=0;
  const active=q.run(()=>new Promise(r=>release=r),{interactive:false});
  const aborter=new AbortController();
  const cancelled=q.run(()=>{calls++;},{signal:aborter.signal});
  const timedOut=q.run(()=>{calls++;});
  const cancelCheck=assert.rejects(cancelled,{code:'TTS_CANCELLED'});
  const timeoutCheck=assert.rejects(timedOut,{code:'TTS_BUSY'});
  aborter.abort();
  await time.advance(8000);
  await Promise.all([cancelCheck,timeoutCheck]);
  release('ok');
  await active;
  await flush();
  assert.equal(calls,0);
});

test('workspace recreation after deleting uploads and private cleanup never removes project data', () => {
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'dragondub-storage-'));
  const root=path.join(parent,'uploads');
  try {
    const first=createUploadWorkspace('tests',{root});
    const marker=path.join(first.dir,'test.mp3.meta.json');
    fs.writeFileSync(marker,'{}');
    const real=path.join(root,'projects','series','episodes','ep1','audio');
    fs.mkdirSync(real,{recursive:true});
    const audio=path.join(real,'keep.mp3');
    fs.writeFileSync(audio,'production');
    first.cleanup();
    assert.equal(fs.existsSync(first.dir),false);
    assert.equal(fs.readFileSync(audio,'utf8'),'production');
    fs.rmSync(root,{recursive:true,force:true});
    const second=createUploadWorkspace('tts',{root});
    assert.ok(fs.existsSync(second.dir));
    second.cleanup();
    assert.equal(fs.existsSync(second.dir),false);
  } finally {
    fs.rmSync(parent,{recursive:true,force:true});
  }
});

test('three real scheduler slots with interactive priority; never exceed the configured cap', async () => {
  const q=createTtsQueue({...clock(),concurrency:4});
  const order=[],releases=[];
  const batch=Array.from({length:3},(_,i)=>q.run(()=>{order.push(i);return new Promise(r=>releases[i]=r);},{interactive:false}));
  const waiting=q.run(()=>{order.push('batch');return 'batch';},{interactive:false});
  const single=q.run(()=>{order.push('single');return 'single';});
  await flush();
  assert.deepEqual(order,[0,1,2]);
  assert.equal(q.stats().active,3);
  releases[0](0);
  assert.equal(await single,'single');
  await flush();
  assert.deepEqual(order,[0,1,2,'single','batch']);
  for(let i=1;i<3;i++) releases[i](i);
  await Promise.all([...batch,waiting]);
  await flush();
  assert.equal(q.stats().active,0);
});

test('three rapid interactive clip requests queue ahead of waiting batch work without TTS_BUSY', async () => {
  const q = createTtsQueue({ ...clock(), concurrency: 3 });
  const order = [];
  const releaseBatch = [];
  const activeBatch = [1, 2].map((id) => q.run(() => {
    order.push(`active-batch-${id}`);
    return new Promise((resolve) => { releaseBatch[id] = resolve; });
  }, { interactive: false }));
  const releaseClip = {};
  const clips = [112, 114, 115].map((id) => q.run(() => {
    order.push(id);
    return new Promise((resolve) => { releaseClip[id] = () => resolve(id); });
  }, { interactive: true }));
  const waitingBatch = q.run(() => {
    order.push('waiting-batch');
    return 'batch';
  }, { interactive: false });

  await flush();
  assert.deepEqual(order, ['active-batch-1', 'active-batch-2', 112]);
  releaseBatch[1]('done');
  releaseBatch[2]('done');
  await flush();
  assert.deepEqual(order, ['active-batch-1', 'active-batch-2', 112, 114, 115]);
  releaseClip[112]();
  releaseClip[114]();
  releaseClip[115]();
  assert.deepEqual(await Promise.all(clips), [112, 114, 115]);
  assert.equal(await waitingBatch, 'batch');
  await Promise.all(activeBatch);
  assert.deepEqual(order, ['active-batch-1', 'active-batch-2', 112, 114, 115, 'waiting-batch']);
  assert.equal(q.stats().pending, 0);
});

test('429 drops shared limit to one and recovers only up to the configured cap', async () => {
  const time=clock();
  let until=0,calls=0,fail;
  const remaining=[];
  const q=createTtsQueue({...time,concurrency:4,getCooldownError:()=>until>time.now()?Object.assign(Error('429'),{code:'TTS_RATE_LIMIT',retryAfterSec:Math.ceil((until-time.now())/1000)}):null});
  const first=q.run(()=>new Promise((_,reject)=>{fail=reject;}));
  const check=assert.rejects(first,{code:'TTS_RATE_LIMIT'});
  const running=Array.from({length:2},()=>q.run(()=>new Promise(r=>remaining.push(r)),{interactive:false}));
  const next=q.run(()=>{calls++;return 'ok';},{interactive:false});
  await flush();
  until=10000;
  fail(Object.assign(Error('429'),{code:'TTS_RATE_LIMIT',retryAfterSec:10}));
  await check;
  await flush();
  assert.equal(q.stats().limit,1);
  for(const release of remaining) release('old');
  await Promise.all(running);
  await flush();
  assert.equal(q.stats().limit,1);
  assert.equal(calls,0);
  await time.advance(9999);
  assert.equal(calls,0);
  await time.advance(1);
  assert.equal(await next,'ok');
  await q.run(()=> 'ok');
  await flush();
  assert.equal(q.stats().limit,1);
  await q.run(()=> 'ok');
  await flush();
  assert.equal(q.stats().limit,2);
  for(let i=0;i<3;i++) await q.run(()=> 'ok');
  await flush();
  assert.equal(q.stats().limit,3);
  for(let i=0;i<3;i++) await q.run(()=> 'ok');
  await flush();
  assert.equal(q.stats().limit,3);
});

test('transient network errors preserve the three-call provider ceiling', async()=>{
  const q=createTtsQueue({...clock(),concurrency:4,isNetworkError:err=>err.code==='ECONNRESET'});
  for(let i=0;i<2;i++) await assert.rejects(q.run(()=>{throw Object.assign(Error('network'),{code:'ECONNRESET'});}),{code:'ECONNRESET'});
  await flush();
  assert.equal(q.stats().limit,3);
  for(let i=0;i<2;i++) await q.run(()=> 'ok');
  assert.equal(q.stats().limit,3);
  await q.run(()=> 'ok');
  await flush();
  assert.equal(q.stats().limit,3);
});

test('provider concurrency remains capped at three and keeps 429 throttling at one', async () => {
  const q = createTtsQueue({ ...clock(), concurrency: 10, isNetworkError: (err) => err.code === 'ECONNRESET' });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      q.run(() => { throw Object.assign(Error('network'), { code: 'ECONNRESET' }); }),
      { code: 'ECONNRESET' }
    );
  }
  await flush();
  assert.equal(q.stats().limit, 3);

  const singleSlot = createTtsQueue({
    ...clock(),
    concurrency: 1,
    isNetworkError: (err) => err.code === 'ECONNRESET',
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      singleSlot.run(() => { throw Object.assign(Error('network'), { code: 'ECONNRESET' }); }),
      { code: 'ECONNRESET' }
    );
  }
  assert.equal(singleSlot.stats().limit, 1, 'Network throttling must not exceed the configured cap');

  const rateLimited = createTtsQueue({
    ...clock(),
    concurrency: 10,
    isNetworkError: (err) => err.code === 'ECONNRESET',
  });
  const first = rateLimited.run(() => {
    throw Object.assign(Error('429'), { code: 'TTS_RATE_LIMIT', retryAfterSec: 1 });
  }, { interactive: false });
  await assert.rejects(first, { code: 'TTS_RATE_LIMIT' });
  assert.equal(rateLimited.stats().limit, 1);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      rateLimited.run(() => { throw Object.assign(Error('network'), { code: 'ECONNRESET' }); }),
      { code: 'ECONNRESET' }
    );
  }
  assert.equal(rateLimited.stats().limit, 1);
});

test('timed-out transport retains its provider slot until actual settlement', async()=>{
  const q=createTtsQueue({...clock(),concurrency:1});
  let release,calls=0;
  const first=q.run(({holdUntil})=>{
    holdUntil(new Promise(r=>release=r));
    throw Object.assign(Error('timeout'),{code:'TTS_TIMEOUT'});
  });
  const second=q.run(()=>{calls++;return 'ok';},{interactive:false});
  await assert.rejects(first,{code:'TTS_TIMEOUT'});
  await flush();
  assert.equal(q.stats().active,1);
  assert.equal(calls,0);
  release();
  assert.equal(await second,'ok');
  await flush();
  assert.equal(q.stats().active,0);
});

test('configured provider cap accepts 1 through 3 and safely clamps invalid inputs',()=>{
  for(const [input,expected] of [[1,1],[2,2],[3,3],[4,3],[5,3],[8,3],[10,3],[12,3],[99,3],[0,3],['bad',3],[3.8,3]]){
    assert.equal(createTtsQueue({...clock(),concurrency:input}).stats().limit,expected);
  }
});

test('TTS_CONCURRENCY defaults to 3, supports the legacy env name, and caps overrides',()=>{
  const previousTts = process.env.TTS_CONCURRENCY;
  const previousEdgeTts = process.env.EDGE_TTS_CONCURRENCY;
  try {
    delete process.env.TTS_CONCURRENCY;
    delete process.env.EDGE_TTS_CONCURRENCY;
    assert.equal(getConfiguredTtsConcurrency(),3);
    process.env.EDGE_TTS_CONCURRENCY='8';
    assert.equal(getConfiguredTtsConcurrency(),3);
    process.env.TTS_CONCURRENCY='11';
    assert.equal(getConfiguredTtsConcurrency(),3);
    process.env.TTS_CONCURRENCY='99';
    assert.equal(getConfiguredTtsConcurrency(),3);
  } finally {
    if (previousTts === undefined) delete process.env.TTS_CONCURRENCY;
    else process.env.TTS_CONCURRENCY=previousTts;
    if (previousEdgeTts === undefined) delete process.env.EDGE_TTS_CONCURRENCY;
    else process.env.EDGE_TTS_CONCURRENCY=previousEdgeTts;
  }
});

test('default TTS queue starts at most three provider calls concurrently',async()=>{
  const q=createTtsQueue({...clock()});
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  let started=0;
  const jobs=Array.from({length:12},()=>q.run(async()=>{
    started++;
    await gate;
    return 'ok';
  }));
  await flush();
  assert.equal(started,3);
  assert.equal(q.stats().active,3);
  assert.equal(q.stats().pending,9);
  release();
  assert.deepEqual(await Promise.all(jobs),Array(12).fill('ok'));
});
