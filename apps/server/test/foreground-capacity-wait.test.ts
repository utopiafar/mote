import {durableUsage,foregroundPublications,succeededJobs} from './fixtures/usage-recovery.js';
import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import {AgentYieldError} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {hostRun} from './fixtures/host-run.js';

const answer=(insight:boolean):QueryResult=>({answer:insight?JSON.stringify({title:'Generated review',markdown:'Generated review.',html:'<p>Generated review.</p>'}):'Generated answer.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}});
const configuration=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-capacity-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'generated-not-live',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>resolve=done);return {promise,resolve};};
async function until<T>(read:()=>T|Promise<T>,ready:(value:T)=>boolean){const deadline=Date.now()+4000;for(;;){const value=await read();if(ready(value))return value;if(Date.now()>=deadline)assert.fail('Generated capacity fixture did not reach its expected state');await delay(10);}}

for(const feature of ['query','insight'] as const)for(const mode of ['worker-busy','host-cooldown'] as const)test(`foreground HTTP ${feature} waits through ${mode} and publishes once after release`,{timeout:15000},async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-foreground-capacity-')),config=configuration(directory);
 let calls=0;
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input,lease)=>{lease?.onFinalizer?.('host');calls++;if(mode==='worker-busy'&&calls===1){hostRun(input,{terminal:'failed'});throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:1000,executionStarted:false});}hostRun(input);return answer(feature==='insight');}}});
 t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 if(mode==='host-cooldown')await assert.rejects(node.featureServices.providerAdmission.run(node.modelSettings.select(feature==='query'?'chat':'insight').settings,async()=>{throw new ProviderFailure({category:'transient',code:'provider_unavailable',retryAfterMs:1000,executionStarted:false});}),ProviderFailure);
 await node.app.listen({host:'127.0.0.1',port:0});
 const headers={connection:'close',authorization:'Bearer '+config.privateCredential!.token,'content-type':'application/json'},queryRunId=randomUUID();let settled=false;
 const response=feature==='query'
  ?fetch(new URL('/api/query-runs',node.app.listeningOrigin),{method:'POST',headers,body:JSON.stringify({id:queryRunId,input:{question:'Generated capacity question'}}),signal:AbortSignal.timeout(12000)})
  :fetch(new URL('/api/insights',node.app.listeningOrigin),{method:'POST',headers,body:JSON.stringify({}),signal:AbortSignal.timeout(12000)}).then(value=>{settled=true;return value;});
 if(feature==='query'){const accepted=await response;assert.equal(accepted.status,202,await accepted.text());}
 const waiting=await until(async ()=>feature==='query'?(await node.queryRuns.list())[0]:(await node.insightRuns.list())[0],run=>Boolean(run?.execution?.status==='retry_wait'));
 assert.ok(waiting);assert.equal(waiting.status,'running');assert.equal(waiting.error,undefined);assert.equal(waiting.execution!.attempts,0);if(feature==='insight')assert.equal(settled,false);
 const before=await foregroundPublications(node.store);
 assert.equal(calls,mode==='worker-busy'?1:0);assert.equal(before.turns,0);assert.equal(before.insights,0);
 const waitingUsage=await durableUsage(node.store);
 assert.equal(waitingUsage.length,calls,'a host cooldown cannot invent a failed model-call receipt');
 assert.deepEqual(waitingUsage.map(row=>row.status),mode==='worker-busy'?['failed']:[]);
 const operationId=waiting.operationId!,code=mode==='worker-busy'?'rate_limited':'provider_unavailable';
 const statusPath=feature==='query'?'/api/query-runs/':'/api/insight-runs/';
 const observed=await fetch(new URL(statusPath+waiting.id,node.app.listeningOrigin),{headers});assert.equal(observed.status,200);
 const live=await observed.json();assert.equal(live.execution.status,'retry_wait');
 if(feature==='insight'){
  const step=(await node.executor.list({operationId})).items.find(step=>step.state==='waiting')!;
  assert.ok(step);assert.equal(step.error,code);assert.equal((await node.executor.failure(step.id))!.availableAt,step.availableAt);
  await delay(Math.max(0,step.availableAt-Date.now())+20);await node.executor.tick();
  const completed=await response;assert.equal(completed.status,200,await completed.clone().text());
  const result=await completed.json();assert.equal(result.artifact.title,'Generated review');
 }else{
  // Interactive queries wait in the live runner. The durable row remains
  // running while the HTTP projection reports the provider countdown.
  assert.equal(live.execution.failure.code,code);
  assert.ok(live.execution.failure.retryAfterMs>0&&live.execution.failure.retryAfterMs<=waiting.execution!.failure!.retryAfterMs!);
  assert.equal(await node.queryRuns.status(waiting.id),'running');
  assert.deepEqual((await node.executor.list({operationId})).items,[]);
  const finished=await until(async()=>{const poll=await fetch(new URL(statusPath+waiting.id,node.app.listeningOrigin),{headers});assert.equal(poll.status,200);return poll.json();},value=>value.status!=='running');
  assert.equal(finished.status,'completed',JSON.stringify(finished));
  const conversation=await fetch(new URL(`/api/conversations/${finished.conversationId}?anchor=${finished.turnId}`,node.app.listeningOrigin),{headers});
  assert.equal(conversation.status,200);
  const turn=(await conversation.json()).turns.find((item:any)=>item.id===finished.turnId);
  assert.equal(turn.result.answer,'Generated answer.');
 }
 const run=feature==='query'?await node.queryRuns.get(waiting.id):await node.insightRuns.get(waiting.id);assert.equal(run.status,'completed');assert.equal(run.error,undefined);assert.equal(run.execution!.attempts,1);
 const published=await foregroundPublications(node.store);
 assert.equal(published.conversations,feature==='query'?1:0);
 assert.equal(calls,mode==='worker-busy'?2:1);assert.equal(published.turns,feature==='query'?1:0);assert.equal(published.insights,feature==='insight'?1:0);
 const completedUsage=await durableUsage(node.store);
 assert.equal(completedUsage.length,calls);
 assert.deepEqual(completedUsage.map(row=>row.status),mode==='worker-busy'?['failed','completed']:['completed']);
 await node.executor.tick();assert.equal(calls,mode==='worker-busy'?2:1);if(feature==='insight')assert.equal(await succeededJobs(node.store,operationId),1);
 else assert.equal(await node.queryRuns.status(waiting.id),'completed');
});

test('a cooldown reported while the actual model gate is occupied creates no unissued usage receipt',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-late-model-cooldown-')),config=configuration(directory),release=deferred();let calls=0;
 const node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,_reader,host)=>({configured:true,close:async()=>{},query:async(input,lease)=>{lease?.onFinalizer?.('host');assert.ok(host?.runModel);return host.runModel(async()=>{calls++;hostRun(input);return answer(false);},input.signal);}})});
 t.after(async()=>{release.resolve();await node.app.close();await rm(directory,{recursive:true,force:true});});
 const {llmGate,queryAgent,providerAdmission}=node.featureServices;llmGate.configure(1);
 const occupied=llmGate.run(()=>release.promise),pending=withFixtureOwnerModelWork(node,()=>queryAgent({question:'Generated gate-race question'}));
 const rejection=assert.rejects(pending,(error:unknown)=>error instanceof ProviderFailure&&error.details.admissionWaiting===true);
 await until(()=>llmGate.snapshot().waiting,count=>count===1);
 await assert.rejects(providerAdmission.run(node.modelSettings.select('chat').settings,async()=>{throw new ProviderFailure({category:'transient',code:'provider_unavailable',retryAfterMs:1000});}),ProviderFailure);
 release.resolve();await occupied;await rejection;assert.equal(calls,0);assert.deepEqual(await durableUsage(node.store),[]);
 await delay(Math.max(0,providerAdmission.snapshot().nextEligibleAt!-Date.now())+20);
 await withFixtureOwnerModelWork(node,()=>queryAgent({question:'Generated gate-race question after release'}));assert.equal(calls,1);assert.deepEqual((await durableUsage(node.store)).map(row=>row.status),['completed']);
});

test('cancelling while the actual model gate is occupied creates no unissued usage receipt',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-cancel-model-queue-')),config=configuration(directory),release=deferred(),controller=new AbortController();let calls=0;
 const node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,_reader,host)=>({configured:true,close:async()=>{},query:async(input,lease)=>{lease?.onFinalizer?.('host');assert.ok(host?.runModel);return host.runModel(async()=>{calls++;hostRun(input);return answer(false);},input.signal);}})});
 t.after(async()=>{release.resolve();await node.app.close();await rm(directory,{recursive:true,force:true});});
 const {llmGate,queryAgent}=node.featureServices;llmGate.configure(1);
 const occupied=llmGate.run(()=>release.promise),pending=withFixtureOwnerModelWork(node,()=>queryAgent({question:'Generated cancelled model queue',signal:controller.signal}));
 const rejection=assert.rejects(pending,(error:unknown)=>error instanceof DOMException&&error.name==='AbortError');
 await until(()=>llmGate.snapshot().waiting,count=>count===1);controller.abort();await rejection;
 assert.equal(calls,0);assert.deepEqual(await durableUsage(node.store),[]);
 release.resolve();await occupied;await delay(20);assert.equal(calls,0);assert.equal(llmGate.snapshot().waiting,0);assert.deepEqual(await durableUsage(node.store),[]);
});

for(const terminal of ['failed','yielded'] as const)test(`a ${terminal} Host attempt settles its own usage before the caller can resume`,async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-host-settlement-')),entered=deferred(),release=deferred();
 const cause=terminal==='yielded'?new AgentYieldError():new ProviderFailure({category:'transient',code:'provider_unavailable',admissionWaiting:true,executionStarted:false,retryAfterMs:1000});
 const operationId=randomUUID();
 const node=await buildApp(configuration(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input,lease)=>{
  lease?.onFinalizer?.('host');
  hostRun(input,{terminal,usage:{measurement:'thread_cumulative',complete:false,requests:0,reportedRequests:0,inputTokens:19,outputTokens:3,totalTokens:22}});
  throw cause;
 }}});
 t.after(async()=>{release.resolve();await node.app.close();await rm(directory,{recursive:true,force:true});});
 const ledger=node.observabilityAssembly.usage,start=ledger.start.bind(ledger);
 let finalized=0,settled=false;
 ledger.start=(...args)=>{
  const meter=start(...args),finish=meter.finish;
  meter.finish=async status=>{finalized++;entered.resolve();await release.promise;return finish(status);};
  return meter;
 };
 const pending=withFixtureOwnerModelWork(node,()=>node.featureServices.queryAgent({question:'Generated partial attempt',traceContext:{operationId}}));
 const rejection=assert.rejects(pending,error=>terminal==='yielded'?error===cause:
  error instanceof ProviderFailure&&error.details.code==='provider_unavailable'&&error.details.admissionWaiting===true&&error.details.executionStarted===false).finally(()=>{settled=true;});
 try{
  await Promise.race([entered.promise,rejection.then(()=>assert.fail('missing Host receipt'))]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(settled,false,'the caller must not retry while this attempt is still being recorded');
 }finally{release.resolve();await rejection;}
 const {items}=await ledger.operation(operationId);
 assert.equal(finalized,1);assert.equal(items.length,1);assert.equal(items[0].status,terminal==='yielded'?'completed':'failed');
 assert.equal(items[0].tokens?.totalTokens,22);assert.equal(items[0].tokens?.complete,false);
});

test('admission waiting preserves already reported partial usage, while a file-analysis cooldown invents none',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-partial-admission-')),config=configuration(directory);let calls=0,partial=true;
 const query:NonNullable<Parameters<typeof buildApp>[1]>['agent']={configured:true,close:async()=>{},query:async(input,lease)=>{
  lease?.onFinalizer?.('host');
  calls++;
  if(partial){
    const usage={measurement:'thread_cumulative' as const,complete:false,requests:0,reportedRequests:0,inputTokens:19,outputTokens:3,totalTokens:22};
    input.onUsage?.(usage);hostRun(input,{usage,terminal:'failed'});
    throw new ProviderFailure({category:'transient',code:'provider_unavailable',admissionWaiting:true,executionStarted:false,retryAfterMs:1000});
  }
  hostRun(input);return answer(false);
 }};
 const node=await buildApp(config,{backgroundWorker:false,agent:query,createModelAgent:async()=>query!});t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 await assert.rejects(withFixtureOwnerModelWork(node,()=>node.featureServices.queryAgent({question:'Generated partial model operation'})),ProviderFailure);
 const receipts=await durableUsage(node.store);
 assert.equal(receipts.length,1);
 const partialReceipt=receipts[0];
 assert.equal(partialReceipt.status,'failed');
 assert.equal(partialReceipt.tokens?.totalTokens,22);
 assert.equal(partialReceipt.tokens?.complete,false);
 partial=false;
 const fileId=randomUUID();
 await node.store.ingest({id:fileId,deviceId:'generated-file',deviceName:'Generated',platform:'import',source:'file',capturedAt:new Date().toISOString(),durationMs:0,ocrText:'Generated file review evidence'});
 await assert.rejects(node.featureServices.providerAdmission.run(node.modelSettings.select('file').settings,async()=>{throw new ProviderFailure({category:'transient',code:'provider_unavailable',retryAfterMs:1000});}),ProviderFailure);
 await assert.rejects(node.featureServices.withMediaOwnerIntent(fileId,()=>node.processing.analyze(fileId,[],'Generated file analysis')),ProviderFailure);
 assert.equal(calls,1);
 assert.deepEqual(await durableUsage(node.store),receipts);
 await delay(Math.max(0,node.featureServices.providerAdmission.snapshot().nextEligibleAt!-Date.now())+20);
 await node.featureServices.withMediaOwnerIntent(fileId,()=>node.processing.analyze(fileId,[],'Generated file analysis after release'));
 assert.equal(calls,2);
 const after=await durableUsage(node.store);
 assert.equal(after.length,2);
 assert.deepEqual(after.find(row=>row.id===partialReceipt.id),partialReceipt);
 assert.deepEqual(after.filter(row=>row.operation==='file-analysis').map(row=>row.status),['completed']);
});
