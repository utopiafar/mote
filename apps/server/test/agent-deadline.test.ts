import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {getEventListeners} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentTimeoutError,type QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {durableUsage} from './fixtures/usage-recovery.js';
import {buildApp} from '../src/app.js';
import {agentDeadline} from '../src/plugins/query-runtime.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {hostRun} from './fixtures/host-run.js';
import {runQuery} from './helpers/query-run.js';

async function fixture(t:TestContext,query:(input:QueryInput)=>Promise<QueryResult>){
  const directory=mkdtempSync(join(tmpdir(),'mote-host-deadline-'));
  const agentTimeoutMs=5000;
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-host-deadline-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-fixture',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'',allowUnauthenticatedLocal:true,agentTimeoutMs,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  // The generated Agent owns its actual execution budget after host admission.
  // The real host propagates its typed failure and owns the usage receipt.
  const firstTerminal=Promise.withResolvers<void>();
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input,lease)=>{
    lease?.onFinalizer?.('host');
    const call=agentDeadline(input.signal,agentTimeoutMs);
    try{
      const result=await query({...input,signal:call.signal});
      call.signal?.throwIfAborted();hostRun(input);return result;
    }catch(error){
      hostRun(input,{terminal:call.signal?.aborted?'cancelled':'failed'});
      throw error;
    }finally{call.dispose();firstTerminal.resolve();}
  }}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  return {...node,headers:{authorization:'Bearer '+config.privateCredential!.token},firstTerminal:firstTerminal.promise,receipts:async()=>{
    await node.observabilityAssembly.usage.drain();
    return durableUsage(node.store);
  }};
}

function untilAborted(signal:AbortSignal){
  if(signal.aborted)return Promise.resolve();
  return new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
}
const answer=():QueryResult=>({answer:'Generated answer.',citations:[],trace:[],runId:randomUUID()});

test('host review deadline reaches the Memory pipeline as provider_timeout without a commit',async t=>{
  let calls=0,reviewReason:unknown;
  const f=await fixture(t,async input=>{
    calls++;
    if(input.traceContext?.phase==='review'){
      await untilAborted(input.signal!);reviewReason=input.signal!.reason;
      // A consumer preserving the host reason exercises the same public signal
      // boundary as an outer deadline racing the Agent's own rejection.
      throw reviewReason;
    }
    const id=input.evidenceIds![0];
    return {answer:generatedMemoryOutput(input,[{title:'Generated experience',statement:`A generated activity was proposed [${id}]`,uncertainty:'Outcome unknown',admission:{layer:'observation',attribution:'user',reason:'Generated source record',scope:'Generated activity'},evidenceIds:[id],evidence:[{id,quote:'Generated activity proposed.'}]}]),citations:[{id,capturedAt:'2026-01-01T00:00:00Z',appName:'Generated',excerpt:'Generated activity proposed.'}],trace:[],runId:randomUUID()};
  });
  const id=randomUUID();await f.store.ingest({id,deviceId:'generated-device',deviceName:'Generated device',platform:'import',capturedAt:'2026-01-01T00:00:00Z',source:'note',ocrText:'Generated activity proposed.',durationMs:0});
  // This deadline regression keeps its original pinned extraction contract;
  // selection and target accounting are covered by the public Memory journeys.
  const failed=await withFixtureOwnerModelWork(f,async()=>{const job=await f.memoryPipeline.create({evidenceIds:[id],recipes:[{id:'mote.personal-memory',version:'5'}]});return f.memoryPipeline.run(job.id);});
  assert.equal(calls,2);assert.equal(failed.status,'failed');assert.equal(failed.batches[0].phase,'review');
  assert.equal(failed.batches[0].errorCode,'provider_timeout');assert.ok(reviewReason instanceof AgentTimeoutError);
  assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
  assert.equal((await f.store.db.get('SELECT count(*) n FROM memories'))!.n,0);
  const receipts=await f.receipts();assert.equal(receipts.length,2);assert.deepEqual(receipts.map(row=>row.status),['completed','failed']);
  assert.equal(receipts[1].tokens,undefined);assert.equal(receipts[1].estimatedCost,null);
});

test('ordinary query host rejects a late successful result with its typed timeout and one failed receipt',async t=>{
  let calls=0,hostReason:unknown;
  const f=await fixture(t,async input=>{
    calls++;await untilAborted(input.signal!);hostReason=input.signal!.reason;
    await new Promise<void>(resolve=>setImmediate(resolve));return answer();
  });
  await assert.rejects(withFixtureOwnerModelWork(f,()=>f.featureServices.queryAgent({question:'Generated deadline question'})),AgentTimeoutError);
  assert.ok(hostReason instanceof AgentTimeoutError);
  // The timeout reaches the caller before the late provider settles. Wait
  // for the durable failure receipt, then check its exact cardinality.
  const deadline=Date.now()+5000;
  while(!(await f.receipts()).length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(calls,1);const receipts=await f.receipts();assert.equal(receipts.length,1);assert.equal(receipts[0].status,'failed');assert.equal(receipts[0].estimatedCost,null);
});

test('HTTP execution timeout fails the query run without committing a late answer or duplicating a receipt',async t=>{
  let calls=0,settled!:()=>void;const finished=new Promise<void>(resolve=>settled=resolve);
  const f=await fixture(t,async input=>{
    calls++;await untilAborted(input.signal!);
    await new Promise<void>(resolve=>setImmediate(resolve));settled();return answer();
  });
  const outcome=await runQuery(f.app,f.headers,{question:'Generated HTTP deadline question'});
  assert.equal(outcome.admitted.statusCode,202,outcome.admitted.body);
  assert.equal(outcome.run?.status,'failed',JSON.stringify(outcome.run));
  assert.equal(outcome.run?.error?.code,'timeout');
  await finished;await f.firstTerminal;
  assert.equal(calls,1);const receipts=await f.receipts();assert.equal(receipts.length,1);assert.equal(receipts[0].status,'failed');
  assert.equal((await f.store.db.get('SELECT count(*) n FROM conversation_turns'))!.n,0);
  assert.equal((await f.queryRuns.list())[0].status,'failed');assert.equal((await f.queryRuns.list())[0].error?.code,'timeout');
});

test('an earlier caller cancellation keeps its exact reason through the real host',async t=>{
  const parent=new AbortController(),reason=new Error('Generated caller cancellation');let observed:AbortSignal|undefined,calls=0;
  // Even a caller-provided error with a timeout-looking name is not reclassified.
  reason.name='TimeoutError';
  const f=await fixture(t,async input=>{
    calls++;observed=input.signal;parent.abort(reason);
    await new Promise<void>(resolve=>setImmediate(resolve));return answer();
  });
  await assert.rejects(withFixtureOwnerModelWork(f,()=>f.featureServices.queryAgent({question:'Generated cancellation question',signal:parent.signal})),error=>error===reason);
  assert.equal(observed!.reason,reason);assert.equal(calls,1);
  assert.equal(getEventListeners(parent.signal,'abort').length,0);
  // Caller cancellation may win before the generated agent reports its terminal.
  await f.firstTerminal;
  const receipts=await f.receipts();assert.equal(receipts.length,1);assert.equal(receipts[0].status,'failed');
});

test('completed host queries detach their caller listener without aborting a successful signal',async t=>{
  const parent=new AbortController();let observed:AbortSignal|undefined;
  const f=await fixture(t,async input=>{observed=input.signal;return answer();});
  await withFixtureOwnerModelWork(f,()=>f.featureServices.queryAgent({question:'Generated success question',signal:parent.signal}));
  assert.equal(getEventListeners(parent.signal,'abort').length,0);assert.equal(observed!.aborted,false);
  parent.abort(new Error('Generated later cancellation'));assert.equal(observed!.aborted,false);
  const receipts=await f.receipts();assert.equal(receipts.length,1);assert.equal(receipts[0].status,'completed');
});

test('host deadline disposal clears timers and listeners on completion or either first abort',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const parent=new AbortController(),deadline=agentDeadline(parent.signal,80);
  assert.equal(getEventListeners(parent.signal,'abort').length,1);
  t.mock.timers.tick(80);assert.ok(deadline.signal!.reason instanceof AgentTimeoutError);
  assert.equal(getEventListeners(parent.signal,'abort').length,0);
  const timeoutReason=deadline.signal!.reason;parent.abort(new Error('Generated late user cancellation'));
  assert.equal(deadline.signal!.reason,timeoutReason);deadline.dispose();

  const cancelled=new AbortController(),firstReason=new Error('Generated user cancellation'),delayed=agentDeadline(cancelled.signal,80);
  cancelled.abort(firstReason);t.mock.timers.tick(120);
  assert.equal(delayed.signal!.reason,firstReason,'later timeout cannot overwrite an earlier user abort, even while a provider is still settling');
  assert.equal(getEventListeners(cancelled.signal,'abort').length,0);delayed.dispose();

  const completed=new AbortController(),disposed=agentDeadline(completed.signal,80);disposed.dispose();disposed.dispose();
  t.mock.timers.tick(120);completed.abort(firstReason);
  assert.equal(disposed.signal!.aborted,false);assert.equal(getEventListeners(completed.signal,'abort').length,0);

  const alreadyCancelled=agentDeadline(cancelled.signal,80);assert.equal(alreadyCancelled.signal!.reason,firstReason);
  const unlimited=agentDeadline(completed.signal,null);assert.equal(unlimited.signal!.reason,completed.signal.reason);unlimited.dispose();
});
