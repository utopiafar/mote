import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {originalEvidenceReceipt,parseAnswer} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {buildApp,type QueryAgent} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ModelAgentFactory} from '../src/model-agent.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {createQueryRunsPlatform,type QueryRunDependencies} from '../src/plugins/query-runs.js';

const token='generated-query-runs-owner',headers={authorization:`Bearer ${token}`};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,llmConcurrency:1},models:{deployment:{model:'generated-fixture',apiKey:'',allowUnauthenticatedLocal:false,agentTimeoutMs:30000,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}});
const modelConfig=(dataDir:string):ConfigurationPlatformOptions=>(((sourceInput:ConfigurationPlatformOptions)=>({...sourceInput,initialDocument:{...sourceInput.initialDocument!,models:{...((sourceInput.initialDocument! as Record<string,unknown>)["models"] as Record<string,unknown>),deployment:{...(((sourceInput.initialDocument! as Record<string,unknown>)["models"] as Record<string,unknown>)["deployment"] as Record<string,unknown>),model:'original-fixture',baseUrl:'https://model.example.invalid/v1',apiKey:'synthetic-original-key',provider:'custom',protocol:'openai-completions',reasoningEffort:'auto'}}}}))(config(dataDir)));
const plain=(model='Generated answer'):QueryResult=>({answer:model,citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}});
const original={id:'00000000-0000-4000-8000-000000000201',deviceId:'generated-query-run-device',deviceName:'Generated fixture',platform:'import',source:'note' as const,capturedAt:'2026-09-20T01:00:00Z',durationMs:0,ocrText:'Generated original: the sample project selected a durable receipt.'};
async function until<T>(read:()=>T|undefined|Promise<T|undefined>,describe?:()=>unknown|Promise<unknown>):Promise<T>{for(let attempt=0;attempt<240;attempt++){const value=await read();if(value!==undefined)return value;await new Promise(resolve=>setTimeout(resolve,50));}throw Error('Generated fixture did not settle'+(describe?': '+JSON.stringify(await describe()):''));}

test('the query-runs plugin quiesces, stops and reopens the same durable receipts without remounting routes',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-query-runs-plugin-'));
  let node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>plain()}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const first=randomUUID(),accepted=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:first,input:{question:'Generated durable receipt'}}});
  assert.equal(accepted.statusCode,202,accepted.body);
  const completed=await until(async ()=>{const run=await node.queryRuns.get(first);return run.status==='completed'?run:undefined;});
  assert.equal(completed.id,first);
  // [K] The HTTP producer validates a real request; this plugin consumes it and
  // exposes the saved receipt. A mismatched replay of the same ID is refused.
  const mismatch=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:first,input:{question:'Generated different question'}}});
  assert.equal(mismatch.statusCode,409,mismatch.body);
  const malformed=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:randomUUID(),input:{}}});
  assert.equal(malformed.statusCode,400,malformed.body);
  assert.equal((await node.app.inject({url:'/api/query-runs/'+first,headers})).statusCode,200);

  await node.queryRunServices.quiesce('disabled');
  const rejected=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:randomUUID(),input:{question:'Generated refused while quiescing'}}});
  assert.equal(rejected.statusCode,503,rejected.body);
  assert.equal((await node.app.inject({url:'/api/query-runs/'+first,headers})).statusCode,200,'accepted receipts stay readable while quiescing');

  await node.queryRunServices.stop('disabled');
  await assert.rejects(async ()=>await node.queryRunServices.port.get(first),{statusCode:503});
  assert.equal((await node.app.inject({url:'/api/query-runs/'+first,headers})).statusCode,503,'a stopped activation answers 503 without remounting');

  await node.queryRunServices.start();
  const second=randomUUID(),reopened=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:second,input:{question:'Generated after re-enable'}}});
  assert.equal(reopened.statusCode,202,reopened.body);
  await until(async ()=>{const run=await node.queryRuns.get(second);return run.status==='completed'?run:undefined;});
  assert.equal((await node.queryRuns.get(first)).status,'completed','the same activation reads the earlier receipt');
  const list=(await node.app.inject({url:'/api/query-runs',headers})).json() as {items:{id:string;status:string}[]};
  assert.deepEqual(new Set(list.items.map(run=>run.id)),new Set([first,second]));

  await node.app.close();
  node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>plain()}});
  const restarted=(await node.app.inject({url:'/api/query-runs/'+first,headers})).json() as {id:string;status:string};
  assert.equal(restarted.id,first);assert.equal(restarted.status,'completed');
});

test('a prepare failure releases the delegation timer and leaves no transaction or facade behind',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-query-runs-prepare-')),store=await openTestStore(directory),engine=new ExecutionEngine(store);
  const originalSetInterval=globalThis.setInterval,originalClearInterval=globalThis.clearInterval;
  let created=0,cleared=0;const timers=new Set<ReturnType<typeof setInterval>>();
  globalThis.setInterval=((handler:TimerHandler,timeout?:number,...args:unknown[])=>{const handle=originalSetInterval(handler,timeout,...args);timers.add(handle);created++;return handle;}) as typeof setInterval;
  globalThis.clearInterval=((handle:ReturnType<typeof setInterval>)=>{if(timers.delete(handle))cleared++;return originalClearInterval(handle);}) as typeof clearInterval;
  const dependencies={
    store,executor:engine,runtimeSettings:{execution:()=>({interactiveConcurrency:1,llmConcurrency:1,memoryConcurrency:1})},
    evidenceReader:{},sourceContexts:{},assertModelEvidence(){},files:{},conversations:{},working:{},lifecycleSettings:()=>({}),archiveReader:{},agent:{configured:true},
    modelEvidenceAuthority:{},modelSettings:{select(){throw Error('unused');},view(){throw Error('unused');}},queryRuntime:()=>({}) as never,usageLedger:{operation(){return {items:[],modelDurationMs:0} as never;}},
  } as unknown as QueryRunDependencies;
  const platform=createQueryRunsPlatform(dependencies);
  // Schema installation now precedes plugin prepare. Fail the native
  // interrupted-run recovery query against the isolated store instead.
  await store.db.exec('ALTER TABLE query_runs RENAME TO unavailable_runs');
  try{
    await assert.rejects(platform.prepare(),{code:'42P01',message:/query_runs/});
    assert.equal(store.db.inTransaction,false,'a failed prepare leaves no open transaction');
    assert.throws(()=>platform.queryRuns,{statusCode:503});
    assert.equal(created,cleared,'no stray timers remain after a failed prepare');
  }finally{
    globalThis.setInterval=originalSetInterval;globalThis.clearInterval=originalClearInterval;
    await platform.close();await engine.close();await store.close();rmSync(directory,{recursive:true,force:true});
  }
});

test('an accepted run keeps its original model while later runs use the saved model',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-query-model-pin-')),calls:{model:string;question:string}[]=[];
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const agent:ModelAgentFactory=async settings=>({configured:true,close:async()=>{},query:async input=>{
    calls.push({model:settings.model,question:input.question});
    if(input.question==='Generated pinned run'){entered();await held;}
    return plain(settings.model);
  }});
  const node=await buildApp(modelConfig(directory),{createModelAgent:agent,backgroundWorker:false});
  t.after(async()=>{release?.();await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const id=randomUUID();
  const accepted=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id,input:{question:'Generated pinned run'}}});
  assert.equal(accepted.statusCode,202,accepted.body);
  await started;
  assert.equal(calls.filter(call=>call.question==='Generated pinned run').at(-1)?.model,'original-fixture');
  const view=(await node.app.inject({url:'/api/model-settings',headers})).json() as {revision:number;settings:Record<string,unknown>};
  const {apiKeyConfigured:_key,headersConfigured:_headers,extraBodyConfigured:_body,...settings}=view.settings;
  const saved=await node.app.inject({method:'PUT',url:'/api/model-settings',headers,payload:{revision:view.revision,settings:{...settings,model:'next-fixture'}}});
  assert.equal(saved.statusCode,200,saved.body);
  assert.equal(node.modelSettings.select('chat').settings.model,'next-fixture');
  release();
  await until(async ()=>{const run=await node.queryRuns.get(id);return run.status==='completed'?run:undefined;},async ()=>await node.queryRuns.get(id));
  const prepared=(node.queryRuns.payload<{prepared?:{modelProfileId?:string;modelOverride?:string}}>('query:'+id).prepared);
  assert.equal(prepared?.modelOverride,'original-fixture');
  const receipt=await node.queryRuns.get(id);
  const conversation=(await node.app.inject({url:'/api/conversations/'+receipt.conversationId,headers})).json() as {turns:{result:{configuration:{model:string}}}[]};
  assert.equal(conversation.turns[0]!.result.configuration.model,'original-fixture','the public receipt keeps the pinned model');

  const next=randomUUID(),acceptedNext=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:next,input:{question:'Generated new run'}}});
  assert.equal(acceptedNext.statusCode,202,acceptedNext.body);
  await until(async ()=>{const run=await node.queryRuns.get(next);return run.status==='completed'?run:undefined;});
  assert.equal(calls.filter(call=>call.question==='Generated new run').at(-1)?.model,'next-fixture','a new run uses the saved model');
  assert.equal((await node.queryRuns.get(id)).status,'completed');
});

for(const trigger of ['delete','revoke'] as const)test(`a ${trigger} during a query run rejects the late commit and records a visible failure receipt`,async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-query-run-'+trigger+'-'));
  let node:Awaited<ReturnType<typeof buildApp>>,entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const agent:QueryAgent={configured:true,close:async()=>{},query:async input=>{
    const records=await node.featureServices.archiveReader.evidence({ids:[original.id]});
    const evidence=records.map(record=>originalEvidenceReceipt(record,0,record.ocrText.length));
    input.onEvidence?.(evidence);
    entered();await held;
    return {...parseAnswer(JSON.stringify({answer:`Generated late answer [${original.id}]`,citationIds:[original.id]}),new Map(evidence.map(receipt=>[receipt.id,receipt]))),trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[original.id]}};
  }};
  node=await buildApp(config(directory),{backgroundWorker:false,agent});
  t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.store.ingest(original);
  const conversationId=(await node.app.inject({url:'/api/conversations/main',headers})).json().id as string;
  const admitted=await node.app.inject({method:'POST',url:'/api/conversations/messages',headers,payload:{conversationId,clientRequestId:randomUUID(),question:'Generated fenced question',scope:{kind:'all'}}});
  assert.equal(admitted.statusCode,202,admitted.body);
  const id=admitted.json().id as string;
  await started;
  if(trigger==='delete')await node.store.delete(original.id);else await node.store.invalidateConversationAnswers([original.id]);
  release();
  const failed=await node.queryRuns.waitForSettlement(id);
  assert.equal(failed.status,'failed');
  assert.ok(failed.error?.code,'the failed run keeps a visible error receipt');
  assert.equal(failed.conversationId,conversationId,'the visible failure receipt keeps the foreground question');
  const conversation=(await node.app.inject({url:'/api/conversations/'+failed.conversationId,headers})).json() as {turns:{status:string;error?:{code:string};question:string}[]};
  assert.equal(conversation.turns.length,1);
  assert.equal(conversation.turns[0]!.status,'failed');
  assert.equal(conversation.turns[0]!.question,'Generated fenced question');
  assert.ok(conversation.turns[0]!.error?.code);
});

test('an explicit plugin stop cancels accepted runs, aborts the model and fences its late result',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-query-run-stop-'));
  const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{signal=input.signal;entered();await held;return plain('Generated late answer');}}});
  let release!:()=>void,entered!:()=>void,signal:AbortSignal|undefined;
  const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
  t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const id=randomUUID(),accepted=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id,input:{question:'Generated stopped question'}}});
  assert.equal(accepted.statusCode,202,accepted.body);
  await started;
  const stopping=node.queryRunServices.stop('disabled');
  const cancelled=await until(async ()=>{const run=await node.queryRuns.get(id);return run.status==='cancelled'?run:undefined;},async ()=>await node.queryRuns.get(id));
  assert.equal(signal?.aborted,true);
  assert.equal(cancelled.turnId,undefined,'an explicit stop publishes no conversation turn');
  assert.equal(cancelled.execution?.status,'cancelled');
  release();await stopping;
  assert.equal((await node.queryRuns.get(id)).status,'cancelled','the cancellation receipt stays readable after stop');
  assert.equal((await node.store.db.get('SELECT count(*) n FROM conversation_turns'))!.n,0);
  await assert.rejects(async ()=>await node.queryRuns.start(randomUUID(),{question:'Generated closed query'}),{statusCode:503});
});

test('an interrupted standalone query run settles as interrupted on restart without duplicate turns',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-query-run-resume-'));
  let node:Awaited<ReturnType<typeof buildApp>>=undefined as never;
  t.after(async()=>{await node?.app.close();rmSync(directory,{recursive:true,force:true});});
  let entered!:()=>void;const started=new Promise<void>(resolve=>entered=resolve);
  node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{
    entered();
    await new Promise((_resolve,reject)=>{
      const interrupted=()=>reject(Object.assign(new Error('Generated model interrupted'),{name:'AbortError'}));
      if(input.signal?.aborted)return interrupted();
      input.signal?.addEventListener('abort',interrupted,{once:true});
    });
    return plain('Generated interrupted answer');
  }}});
  const id=randomUUID(),accepted=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id,input:{question:'Generated resumable question'}}});
  assert.equal(accepted.statusCode,202,accepted.body);
  await started;
  assert.equal((await node.queryRuns.get(id)).status,'running');
  await node.app.close();

  node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>plain('Unused')}});
  const interrupted=await node.queryRuns.get(id);
  assert.equal(interrupted.status,'failed');
  assert.equal(interrupted.error?.code,'interrupted');
  assert.equal((await node.store.db.get('SELECT count(*) n FROM conversation_turns'))!.n,0,'an interrupted standalone run publishes no duplicate turn');
});

