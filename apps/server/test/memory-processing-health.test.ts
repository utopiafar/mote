import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {disposeChildVault} from './helpers/pg-test-harness.js';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

test('Central serves health throughout 51 recording/note Memory jobs and preserves every original',{timeout:120000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mote-memory-processing-health-'));
  const child=spawn(process.execPath,['--import','tsx',fileURLToPath(new URL('./fixtures/memory-processing-health.ts',import.meta.url)),directory],{
    stdio:['ignore','pipe','pipe','ipc'],env:{PATH:process.env.PATH,HOME:directory,TMPDIR:tmpdir()},
  });
  assert.ok(child.stderr&&child.stdout);
  let errors='';child.stderr.on('data',chunk=>{errors=(errors+chunk.toString()).slice(-8000);});child.stdout.resume();
  const closed=once(child,'close'),messages:{type:string;port?:number;durationMs?:number;creationMs?:number;selected?:number;creating?:{sql:number};processing?:{sql:number};jobs?:number;batches?:number;originals?:number;dispatches?:Record<string,number>;followupCalls?:number;error?:string}[]=[];
  child.on('message',message=>messages.push(message as typeof messages[number]));
  t.after(async()=>{
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await closed;await disposeChildVault(directory);
  });
  const next=async(type:string)=>{
    while(!messages.some(message=>message.type===type)){
      assert.equal(child.exitCode,null,errors);assert.equal(child.signalCode,null,errors);
      await Promise.race([once(child,'message'),closed.then(()=>assert.fail(errors||'Memory health fixture exited early'))]);
    }
    return messages.find(message=>message.type===type)!;
  };
  const creating=await next('creating'),url=`http://127.0.0.1:${creating.port}/api/health`;
  const health=async()=>{
    const began=performance.now();
    // The independent parent's deadline still fires while Central is busy in
    // synchronous admission, model callbacks or publication validation.
    const response=await fetch(url,{signal:AbortSignal.timeout(1500)}).catch(error=>assert.fail(messages.find(message=>message.type==='failed')?.error??`Health request failed within the 1500 ms check (${error.name}); last progress: ${JSON.stringify(messages.at(-1))}`));
    assert.equal(response.status,200);assert.equal((await response.json() as {ok:boolean}).ok,true);
    return performance.now()-began;
  };
  const latencies:number[]=[];
  function stats(values:number[]){
    const samples=[...values].sort((a,b)=>a-b);
    const percentile=(p:number)=>Math.round(samples[Math.ceil(p*samples.length)-1]);
    return {samples:samples.length,p50Ms:percentile(.50),p95Ms:percentile(.95),p99Ms:percentile(.99),maxMs:percentile(1)};
  }
  const probe=async(until:string)=>{
    const reads:number[]=[],offset=latencies.length;
    const read=async()=>{
      const start=performance.now();
      const response=await fetch(new URL('/api/captures?limit=1',url),{headers:{authorization:'Bearer generated-memory-health-owner'},signal:AbortSignal.timeout(1500)});
      assert.equal(response.status,200);
      assert.ok(Array.isArray((await response.json() as {items:unknown[]}).items));
      reads.push(performance.now()-start);
    };
    const finished=()=>messages.some(message=>message.type===until);
    await Promise.all([(async()=>{
      do{
        latencies.push(await health());await delay(25);
        const failure=messages.find(message=>message.type==='failed');assert.equal(failure,undefined,failure?.error);
      }while(!finished());
    })(),(async()=>{do{await read();await delay(250);}while(!finished());})()]);
    t.diagnostic(JSON.stringify({phase:until==='ready'?'creation':'execution',health:stats(latencies.slice(offset)),captures:stats(reads)}));
  };
  await health();child.send('create');await probe('ready');
  t.diagnostic(JSON.stringify(await next('ready')));
  child.send('process');await next('processing');await probe('done');
  const done=await next('done');
  t.diagnostic(JSON.stringify(done));
  assert.equal(done.selected,236,'one plan and checkpoint read per job, one recheck and publication per batch');
  assert.equal(done.jobs,51);assert.equal(done.batches,67);assert.equal(done.originals,2712);assert.deepEqual(done.dispatches,{extract:67,review:67});
  // Total driver traffic, including transactions and independent HTTP probes.
  // The four counters above alone miss per-note reads inside permission checks.
  assert.ok(done.creating&&done.creating.sql<15500,`creation issued ${done.creating?.sql} queries`);
  assert.ok(done.processing&&done.processing.sql<230000,`processing issued ${done.processing?.sql} queries`);
  child.send('finish');const [code]=await closed;assert.equal(code,0,errors);
  t.diagnostic(`${latencies.length} HTTP health probes; max ${Math.max(...latencies).toFixed(0)} ms; ${done.durationMs?.toFixed(0)} ms processing; ${done.originals} exact originals; ${done.followupCalls} independent assistant checks`);
});
