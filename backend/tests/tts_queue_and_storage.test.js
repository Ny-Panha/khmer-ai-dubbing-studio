const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTtsQueue } = require('../services/ttsQueue');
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
  const q = createTtsQueue(clock());
  const order = [];
  let release;
  const a = q.run(() => { order.push('active batch'); return new Promise(r => release = r); }, {interactive:false});
  const b = q.run(() => { order.push('waiting batch'); return 'batch'; }, {interactive:false});
  const c = q.run(() => { order.push('interactive'); return 'single'; });
  await flush();
  assert.deepEqual(order, ['active batch']);
  assert.deepEqual(q.stats(), {active:1,pending:2});
  release('done');
  assert.deepEqual(await Promise.all([a,b,c]), ['done','batch','single']);
  await flush();
  assert.deepEqual(order, ['active batch','interactive','waiting batch']);
  assert.deepEqual(q.stats(), {active:0,pending:0});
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
  const q = createTtsQueue({...time,interactiveWaitMs:8000});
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
