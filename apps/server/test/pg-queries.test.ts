import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {EvidenceStore} from '../src/evidence-store.js';
import {QueryRuns,type QueryRunCallbacks} from '../src/query-runs.js';
import Fastify from 'fastify';
import {registerQueryRunRoutes} from '../src/features/ask/query-runs.js';
import {ConversationQueue} from '../src/conversation-queue.js';
import {Conversations} from '../src/conversations.js';
import {resolveDependencies} from '../src/conversation-lineage.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore} from '../src/materials.js';
import {FileStore} from '../src/files.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {ModelAuthorizationHost} from '../src/model-authorization-host.js';
import {createModelEvidenceAuthority} from '../src/model-evidence-authority.js';
import {defaultModelDomain} from '../src/model-settings.js';
import {JobQueue} from '../src/job-queue.js';
import {WorkingMemory} from '../src/working-memory.js';
import {defaultLifecycleSettings} from '../src/memory-lifecycle.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {createServerLifecycle} from '../src/assembly/lifecycle.js';
import {UsageLedger} from '../src/usage.js';
import {createAdmittedUsage} from '../src/plugins/observability-platform.js';
import {ConfigService} from '../src/config-service.js';
import {ModelSettingsStore,modelDomainSchema} from '../src/model-settings.js';
import {createQueryRuntime} from '../src/plugins/query-runtime.js';
import {createQueryRunsPlatform} from '../src/plugins/query-runs.js';

const request={question:'Generated question'};
const result={runId:randomUUID(),answer:'Generated reply',trace:[],citations:[]};
const receipt={conversationId:randomUUID(),turnId:randomUUID()};
async function setup(t:import('node:test').TestContext,overrides:Partial<QueryRunCallbacks>={}){
  const dir=await mkdtemp('/tmp/mote-pg-query-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  let runs:QueryRuns|undefined;
  t.after(async()=>{try{await runs?.stop();}finally{await store.close();await rm(dir,{recursive:true,force:true});}});
  runs=new QueryRuns(store,{prepare:async()=>request,query:async()=>result,commit:async()=>receipt,...overrides});
  await runs.initialize();
  return {store,runs};
}

test('query admission is idempotent and durable progress precedes the committed answer',async t=>{
  const gate=Promise.withResolvers<void>(),id=randomUUID();
  let calls=0;
  const {runs,store}=await setup(t,{query:async input=>{
    calls++;await gate.promise;
    input.onProgress?.({stage:'model',step:1});
    input.onProgress?.({stage:'validating',step:2});
    return result;
  }});
  const [first,replay]=await Promise.all([runs.start(id,request),runs.start(id,request)]);
  assert.deepEqual(first.id,replay.id);
  await assert.rejects(runs.start(id,{question:'Changed'}),/different request/);
  const events:string[]=[];
  const off=await runs.subscribe(id,event=>events.push(event.type));
  gate.resolve();
  const settled=await runs.waitForSettlement(id);
  await runs.close();
  off();
  assert.equal(calls,1);
  assert.equal(settled.status,'completed');
  assert.equal(settled.turnId,receipt.turnId);
  assert.deepEqual(settled.events.map(event=>event.step),[1,2]);
  assert.deepEqual(events,['snapshot','progress','progress','done']);
  assert.equal((await runs.list())[0]?.status,'completed');
  const row=await store.db.get<{json:unknown}>('SELECT json FROM query_runs WHERE id=$1',[id]);
  assert.doesNotMatch(JSON.stringify(row),/Generated (reply|question)/);
});

test('late authority rejection rolls back a query participant and its publication',async t=>{
  const id=randomUUID();
  let allowed=true,published=false;
  const {runs,store}=await setup(t,{
    assertModelWork:async()=>{if(!allowed)throw Error('revoked');},
    commit:async()=>{
      await store.db.run('INSERT INTO synthetic_receipts VALUES ($1)',[id]);
      store.db.afterCommit(()=>{published=true;});
      allowed=false;
      return receipt;
    }
  });
  await store.db.exec('CREATE TABLE synthetic_receipts(id text primary key)');
  await runs.start(id,request);
  const settled=await runs.waitForSettlement(id);
  assert.equal(settled.status,'failed');
  assert.equal((await runs.get(id)).status,'failed');
  assert.equal(published,false);
  assert.deepEqual(await store.db.all('SELECT * FROM synthetic_receipts'),[]);
});

test('cancellation wins over a delayed generated response and interrupted orphan runs recover',async t=>{
  const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),id=randomUUID();
  let committed=false;
  const {runs,store}=await setup(t,{query:async()=>{started.resolve();await gate.promise;return result;},commit:async()=>{committed=true;return receipt;}});
  await runs.start(id,request);
  await started.promise;
  const settled=runs.waitForSettlement(id);
  assert.equal((await runs.cancel(id)).status,'cancelled');
  gate.resolve();
  assert.equal((await settled).status,'cancelled');
  await runs.close();
  assert.equal(committed,false);
  await store.db.run("UPDATE query_runs SET json=json || $1::jsonb WHERE id=$2",[JSON.stringify({status:'running'}),id]);
  const next=new QueryRuns(store,{prepare:async()=>request,query:async()=>result,commit:async()=>receipt});
  try{await next.initialize();assert.equal((await next.get(id)).error?.code,'interrupted');}
  finally{await next.stop();}
});


test('Ask routes await accepted messages, scoped history, query lists and cancellation',async t=>{
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const {store,runs}=await setup(t,{
    query:async()=>{started.resolve();await release.promise;return result;},
  });
  const conversations=new Conversations(store),sources=new SourceStore(store),files=new FileStore(store,sources);
  const evidenceReader=new EvidenceReader(store,sources,files);
  const authorization=new BackgroundModelAuthorization(store,()=>[]);
  const host=new ModelAuthorizationHost(authorization,store,new MaterialStore(store),files);
  const modelEvidenceAuthority=createModelEvidenceAuthority({reader:evidenceReader,conversations,sourceContexts:sources.contexts,
    host,authorization,resolveLineage:value=>resolveDependencies(store,value),readEvidence:ids=>store.evidence(ids)});
  const modelSettings={select:()=>({id:'generated',name:'Generated',settings:{...defaultModelDomain().deployment,model:'generated'}})};
  const deps={store,conversations,files,evidenceReader,modelAuthorizationHost:host,modelEvidenceAuthority,modelSettings,availableModelConnections:()=>[]};
  const queue=new ConversationQueue(deps,runs),app=Fastify();
  registerQueryRunRoutes(app,{...deps,agent:{configured:true},conversationQueue:()=>queue,queryRuns:()=>runs});
  try{
    queue.start();
    const conversationId=(await conversations.main()).id;
    const payload={conversationId,clientRequestId:randomUUID(),question:'Generated task',scope:{kind:'selection',evidenceIds:[]}};
    const post=()=>app.inject({method:'POST',url:'/api/conversations/messages',payload});
    const first=await post();
    assert.equal(first.statusCode,202,first.body);
    const {id}=first.json();
    assert.ok(id);
    await started.promise;
    assert.equal((await post()).json().id,id);
    const url='/api/conversations/'+conversationId+'/messages/'+id;
    assert.equal((await app.inject({url})).json().status,'running');
    const listed=await app.inject({url:'/api/query-runs'});
    assert.equal(listed.json().items[0].id,id,listed.body);
    const cancelled=await app.inject({method:'POST',url:url+'/cancel'});
    assert.equal(cancelled.json().status,'cancelled',cancelled.body);
    release.resolve();
    assert.equal((await runs.waitForSettlement(id)).status,'cancelled');
    const stream=await app.inject({url:'/api/query-runs/'+id+'/stream'});
    assert.match(stream.body,/event: done/);
    assert.doesNotMatch(stream.body,/Generated task/);
  }finally{
    release.resolve();await queue.close();await runs.stop();await app.close();authorization.close();await files.close();
  }
});


test('interactive query plugins prepare, settle and reopen a conversation with generated model responses',async t=>{
  const {store,runs}=await setup(t);
  await runs.close();
  const conversations=new Conversations(store),sources=new SourceStore(store),files=new FileStore(store,sources);
  const evidenceReader=new EvidenceReader(store,sources,files);
  const authorization=new BackgroundModelAuthorization(store,()=>[]);
  const host=new ModelAuthorizationHost(authorization,store,new MaterialStore(store),files);
  const modelEvidenceAuthority=createModelEvidenceAuthority({reader:evidenceReader,conversations,sourceContexts:sources.contexts,
    host,authorization,resolveLineage:value=>resolveDependencies(store,value),readEvidence:ids=>store.evidence(ids)});
  const executor=new JobQueue(store),diagnostics=new ServerDiagnostics({directory:store.directory,enabled:false});
  const usageLedger=new UsageLedger(store);
  const models=defaultModelDomain();
  const configService=new ConfigService({path:store.directory+'/generated.yaml',initialDocument:{version:1,revision:0,models:{
    ...models,deployment:{...models.deployment,provider:'custom',protocol:'openai-completions',model:'generated',baseUrl:'https://generated.invalid/v1',apiKey:randomUUID()}}}});
  configService.register({id:'models',schema:modelDomainSchema,defaultValue:models});
  const modelSettings=new ModelSettingsStore({configService,prepare:async()=>({activate(){},async dispose(){}}),
    probe:async()=>{throw Error('Unexpected model probe');}});
  await modelSettings.initialize();
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  await sources.updateContext('generated',{expectedVersion:0,description:'first'});
  const pin=await sources.contexts.identity('generated');
  assert.ok(pin);
  const calls:string[]=[];
  const agent={configured:true,query:async(input:import('@mote/agent').QueryInput)=>{
    calls.push(input.question);
    input.onProgress?.({stage:'model',step:1});
    if(input.question==='Generated source change'){
      assert.equal(input.isLiveSourceContextPin?.(pin),true);
      input.onSourceContextDependencies?.([pin]);
      await sources.updateContext('generated',{expectedVersion:1,description:'second'});
    }
    if(input.question==='Generated withdrawn'){
      input.onMemoryBodies?.([{id:randomUUID(),fingerprint:'0'.repeat(64)}]);
    }
    return {...result,runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids:[]}};
  }};
  const deps={store,conversations,files,evidenceReader,modelAuthorizationHost:host,modelEvidenceAuthority,modelSettings,
    availableModelConnections:()=>[],agent,executor,diagnostics,sourceContexts:sources.contexts,assertModelEvidence:modelEvidenceAuthority.assert};
  const runtime=createQueryRuntime({...deps,lifecycle:createServerLifecycle(),modelAuthorization:authorization,
    observabilityAssembly:{admittedUsage:createAdmittedUsage(usageLedger)},assistantDrafts:{capabilities:()=>[],issue:()=>{throw Error('Unexpected draft');}}});
  const platform=createQueryRunsPlatform({...deps,usageLedger,archiveReader:evidenceReader.agent({diagnostics}),
    working:new WorkingMemory(store,conversations),lifecycleSettings:()=>defaultLifecycleSettings,queryRuntime:()=>runtime,
    runtimeSettings:{execution:()=>({llmConcurrency:1,interactiveConcurrency:1,memoryConcurrency:1})}});
  try{
    await platform.prepare();await platform.start();
    const run=async(id:string,question:string)=>{await host.manual("owner-query:"+id,[],()=>platform.port.start(id,{question}));return await platform.queryRuns.waitForSettlement(id);};
    const first=await run(randomUUID(),request.question);
    assert.equal(first.status,'completed',JSON.stringify(first));
    const chat=await conversations.get(first.conversationId!);
    assert.equal(chat.turns[0].result?.answer,result.answer);
    assert.equal(chat.turns[0].id,first.turnId);
    await platform.stop();
    await platform.start();
    const queued=await platform.conversationQueue.admit({conversationId:first.conversationId!,question:'Generated follow-up',
      clientRequestId:randomUUID(),scope:{kind:'selection',evidenceIds:[]}});
    await t.waitFor(async()=>assert.equal((await conversations.message(queued.id)).status,'completed'),{timeout:5000});
    assert.equal((await platform.port.get(queued.id)).status,'completed');
    assert.deepEqual(calls,[request.question,'Generated follow-up']);
    const id=randomUUID();
    const withdrawn=await run(id,'Generated withdrawn');
    assert.equal(withdrawn.status,'failed',JSON.stringify(withdrawn));
    assert.equal(withdrawn.error?.code,'context_evidence_restricted');
    assert.equal((await platform.port.get(id)).status,'failed');
    assert.equal(calls.at(-1),'Generated withdrawn');
    const stale=randomUUID();
    const staleRun=await run(stale,'Generated source change');
    assert.equal(staleRun.status,'failed',JSON.stringify(staleRun));
    assert.equal(staleRun.error?.code,'source_context_changed');
    assert.equal((await platform.port.get(stale)).status,'failed');
  }finally{
    await platform.close();await runtime.close();await modelSettings.close();await usageLedger.drain();
    await executor.close();authorization.close();await files.close();
  }
});
