import {AsyncLocalStorage} from 'node:async_hooks';
import {seedFileChunk} from './fixtures/file-chunk.js';
import {authorizeFixtureModels,withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import {materialId,type MaterialDraft} from '../src/materials.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {FileAttachments} from '../src/file-attachments.js';
import {createModelAgent} from '../src/model-agent.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ModelSettingsView} from '@mote/shared/models';
import {runQuery} from './helpers/query-run.js';

const mutations=['unchanged','deleted-original','owner-declaration','formal-input','after-admission'] as const;
for(const adapter of ['http','codex'] as const)for(const mutation of mutations.filter(value=>adapter==='http'||value!=='after-admission'))test(`${adapter} Memory model transport revalidates a delivered seed after ${mutation}`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-transport-')),token='generated-memory-transport';
 let providerStarts=0,wireHadOriginal=false,node!:Awaited<ReturnType<typeof buildApp>>,changed=false,assembled=false;
 const endpoint=createServer(async(req,res)=>{let body='';for await(const bytes of req)body+=bytes;providerStarts++;wireHadOriginal=body.includes('GENERATED_TRANSPORT_ORIGINAL');
  // A terminal fake response makes transport counting independent of output
  // repair or successful publication. No real provider is contacted.
  res.writeHead(401,{'Content-Type':'application/json'}).end('{"error":{"message":"Generated refusal"}}');
 });await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-provider',provider:'custom',protocol:'openai-completions',baseUrl:`http://127.0.0.1:${(endpoint.address() as {port:number}).port}/v1`,apiKey:'generated-only',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const turns=join(directory,'generated-turns.ndjson'),executable=join(directory,'generated-codex.mjs');let hooksReceived=false;
 if(adapter==='codex'){
  writeFileSync(join(directory,'auth.json'),JSON.stringify({OPENAI_API_KEY:'generated-unused'}),{mode:0o600});
  writeFileSync(executable,`#!${process.execPath}
// Protocol fixture only; the real native send gate has separate coverage.
if(process.argv[2]==='--mote-context-budget-version'){process.stdout.write('mote-context-budget-v1\\n');process.exit(0);}
import readline from 'node:readline';import {appendFileSync} from 'node:fs';
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 else if(m.method==='account/read')send({id:m.id,result:{account:{type:'apiKey'}}});
 else if(m.method==='thread/start')send({id:m.id,result:{thread:{id:'generated-thread',model:null},model:m.params.model,serviceTier:m.params.serviceTier,approvalPolicy:'never',sandbox:{type:'readOnly'}}});
 else if(m.method==='turn/start'){appendFileSync(${JSON.stringify(turns)},JSON.stringify({hadOriginal:m.params.input[0].text.includes('GENERATED_TRANSPORT_ORIGINAL')})+'\\n');send({id:m.id,result:{turn:{id:'generated-turn'}}});send({method:'turn/completed',params:{threadId:'generated-thread',turn:{status:'failed',error:{codexErrorInfo:'unauthorized'}}}});}
});
`,{mode:0o700});
  config.initialDocument!.models={deployment:{provider:'codex',protocol:'codex-app-server',model:'generated-provider'},codex:{executable,home:directory}};
 }
 // Trace callbacks are synchronous. Hold the real adapter at the next
 // async boundary so the PostgreSQL mutation has actually committed when
 // the host rechecks admission and the final transport grant.
 let pending:Promise<unknown>|undefined;
 node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(settings,reader,host)=>{
  const {runModel,authorizeModelRequest}=host!;
  assert.ok(runModel&&authorizeModelRequest);hooksReceived=true;
  return createModelAgent(settings,reader,adapter==='codex'?{executable,home:directory}:undefined,
    async(task,signal)=>{await pending;return runModel(async()=>{await pending;return task();},signal);},
    async(...args)=>{await pending;return authorizeModelRequest(...args);});
 }});
 await node.app.ready();await authorizeFixtureModels(node);
 t.after(async()=>{await node.app.close();endpoint.closeAllConnections();await new Promise<void>(resolve=>endpoint.close(()=>resolve()));rmSync(directory,{recursive:true,force:true});});
 const id=randomUUID(),sourceId='generated-transport-source';await node.sources.register({id:sourceId,name:'Generated transport source',kind:'custom',deviceId:'generated',platform:'import'});
 await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'GENERATED_TRANSPORT_ORIGINAL generated retained text.'});
 const draft:MaterialDraft={id:materialId(sourceId,'generated-paragraphs'),kind:'mote.note',schemaVersion:1,title:'Generated original',origin:{sourceId,externalId:'generated-paragraphs',deviceId:'generated'},members:[{id,kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text:'GENERATED_TRANSPORT_ORIGINAL generated retained text.',memberIds:[id]}],artifacts:[{key:'source-body',state:'ready',revision:'generated-first',blockIds:['body']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
 const material=await node.materials.publish(draft),pin=(await node.materials.input(material.ref,['source-body']))!;
 const diagnostics=node.featureServices.diagnostics,trace=diagnostics.agentTrace.bind(diagnostics);
 diagnostics.agentTrace=(event,context)=>{
  if(event.type==='context.assembled'){assembled=true;assert.equal((event.payload as {seedEvidence:unknown[]}).seedEvidence.length,1);}
  if(!changed&&mutation!=='unchanged'&&event.type===(mutation==='after-admission'?'model.admitted':'context.assembled')){
   changed=true;
   if(mutation==='deleted-original'||mutation==='after-admission')pending=node.store.delete(id);
   else if(mutation==='owner-declaration')pending=node.materials.correctContext(material.id,material.revision,'third_party');
   else pending=node.materials.publish({...draft,artifacts:[{key:'source-body',state:'ready',revision:'generated-second',blockIds:['body']}]},{expectedRevision:material.revision});
  }
  trace(event,context);
 };
 const created=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers:{authorization:'Bearer '+token},payload:{evidenceIds:pin.evidenceIds,recipes:[{id:'mote.personal-memory',version:'5'}]}});assert.equal(created.statusCode,202,created.body);
 const jobId=created.json().id;
 const result=await node.memoryPipeline.run(jobId);await pending;assert.ok(hooksReceived);assert.equal(assembled,true);assert.notEqual(result.status,'completed');
 if(adapter==='codex'){assert.equal(hooksReceived,true);const native=existsSync(turns)?readFileSync(turns,'utf8').trim().split('\n').map(line=>JSON.parse(line)):[];providerStarts=native.length;wireHadOriginal=native.some(turn=>turn.hadOriginal);}
 assert.equal(providerStarts,mutation==='unchanged'?1:0,'a loaded original is never a retained model permission');assert.equal(wireHadOriginal,mutation==='unchanged');
 if(mutation==='unchanged')assert.equal(result.errorCode,'provider_authentication','the authorized seed reaches the generated provider refusal, not a startup failure');
 assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);assert.equal(result.memoryIds.length,0);
 if(mutation!=='unchanged'){
  assert.equal(changed,true);const step=(await node.store.db.get("SELECT state,error,attempts FROM jobs WHERE kind='memory.batch' AND operation_id=$1", ['memory:'+jobId]))!;
  const frozenInputChanged=mutation==='deleted-original'||mutation==='owner-declaration'||adapter==='http'&&mutation==='after-admission';
  assert.equal(step.error,frozenInputChanged?'input_changed':'context_evidence_restricted',JSON.stringify(step));
  assert.equal(step.attempts,1,'revocation never becomes a network retry');
 }
});

test('Memory transport guard checks all 4097 frozen anchors once per call and retains exact output/raw policy',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-full-grant-')),config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-full-grant',tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-unused',baseUrl:'https://generated.invalid',apiKey:'generated-unused',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,level:'silent'}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>{throw Error('No model is authorized by this fixture');}}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.app.ready();
 const id=randomUUID(),sourceId='generated-full-grant';await node.sources.register({id:sourceId,name:'Generated full grant',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
 await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated full grant original.'});
 const draft:MaterialDraft={id:materialId(sourceId,'generated-paragraphs'),kind:'mote.note',schemaVersion:1,title:'Generated long original',origin:{sourceId,externalId:'generated-paragraphs',deviceId:'generated'},members:[{id,kind:'capture',ref:'capture:'+id}],blocks:Array.from({length:4097},(_,index)=>({id:'line-'+index,kind:'text' as const,format:'plain',text:'Generated '+index,memberIds:[id]})),artifacts:[{key:'source-body',state:'ready',blockIds:Array.from({length:4097},(_,index)=>'line-'+index)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
 const material=await node.materials.publish(draft),pin=(await node.materials.input(material.ref,['source-body']))!,reader=node.featureServices.evidenceReader;
 assert.equal(pin.evidenceIds.length,4097);const records=await node.memories.readEvidence(pin.evidenceIds),fingerprints=Object.fromEntries(records.map(record=>[record.id,memoryEvidenceFingerprint(record)]));
 // Publishing also schedules material planning on another async chain.
 // Count only the transport guard's calls, including its awaited children.
 const measuring=new AsyncLocalStorage<boolean>();
 let reads=0,selections=0;
 const read=node.memories.readEvidence,inputs=node.materials.inputs;
 node.memories.readEvidence=async ids=>{
  if(measuring.getStore()){reads++;assert.equal(ids.length,4097);assert.deepEqual(ids,pin.evidenceIds);}
  return await read(ids);
 };
 // Both individual and batched pins now resolve through the same method.
 node.materials.inputs=async requests=>{
  if(measuring.getStore()){
   selections++;
   assert.deepEqual(requests,[{ref:pin.materialId,required:pin.required}]);
  }
  return await inputs.call(node.materials,requests);
 };
 const started=performance.now();assert.equal(await measuring.run(true,()=>reader.processingEvidenceAllowed(pin.evidenceIds,fingerprints,[pin])),true);t.diagnostic('Generated 4097-anchor fresh guard: '+Math.round(performance.now()-started)+' ms');assert.equal(reads,1);assert.equal(selections,1,'one current Formal output selection per pin, not one per anchor');
 const deny=new EvidenceExposurePolicy([{sourceId,representation:'material',operation:'memory',allow:false}]);assert.equal(await reader.processingEvidenceAllowed(pin.evidenceIds,fingerprints,[pin],deny),false);
 const tail=records.at(-1)!;assert.equal(await reader.processingEvidenceAllowed(pin.evidenceIds,{...fingerprints,[tail.id]:'changed'},[pin]),false,'the last actually disclosed context original remains fenced independently of target accounting');
 await node.materials.correctContext(material.id,material.revision,'third_party');assert.equal(await reader.processingEvidenceAllowed(pin.evidenceIds,fingerprints,[pin]),false,'the next call reads the changed owner declaration afresh');
 node.memories.readEvidence=read;node.materials.inputs=inputs;
 const raw=(await node.memories.readEvidence([id]))[0],rawFingerprint={[id]:memoryEvidenceFingerprint(raw)};
 assert.equal(await reader.processingEvidenceAllowed([id],rawFingerprint,undefined),true,'an explicit current raw authored grant stays readable');
 assert.equal(await reader.processingEvidenceAllowed([id],rawFingerprint,undefined,new EvidenceExposurePolicy([{representation:'capture',operation:'memory',allow:false}])),false);
 await node.sources.register({id:'generated-raw-coding',name:'Generated raw Coding',kind:'coding-agent',deviceId:'generated',platform:'import'});
 const codingId=randomUUID();await node.store.ingest({id:codingId,deviceId:'generated',deviceName:'Generated',platform:'import',source:'message',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated historical raw Coding event',provenance:{sourceId:'generated-raw-coding',externalId:'event',revision:'1',layer:'original',document:{coding:{version:1,provider:'codex',projectKey:'generated',sessionId:'generated',eventId:'event',role:'user',attribution:'human',part:0,parts:1}}}});
 const codingRecord=(await node.memories.readEvidence([codingId]))[0];assert.equal(await reader.processingEvidenceAllowed([codingId],{[codingId]:memoryEvidenceFingerprint(codingRecord)},undefined),false,'a frozen fingerprint never overrides the hard raw Coding prohibition');
 const bytes=Buffer.from('Generated attachment original'),file=await node.archivedFiles.put({name:'generated.txt',mimeType:'text/plain',bytes});
 const parent=await node.sources.upsert(sourceId,{externalId:'attachment-parent',revision:'1',observedAt:'2026-10-01T00:00:00Z',text:'Generated attachment caption',kind:'message',layer:'original',document:{attachments:[{id:file.id,name:file.name,mimeType:file.mimeType}]}});await node.archivedFiles.attach(parent.id,[file.id]);
 const child=await new FileAttachments(node.files).prepare(parent.id,file.id,{},()=>{}),artifact=randomUUID(),chunk=randomUUID();
 await seedFileChunk(node.store.db,child.captureId,artifact,chunk,'Generated attachment original','text');
 const attached=(await node.memories.readEvidence([chunk]))[0],attachedFingerprint={[chunk]:memoryEvidenceFingerprint(attached)};assert.equal(await reader.processingEvidenceAllowed([chunk],attachedFingerprint,undefined),false,'the declared source route requires Formal Memory input rather than raw attachment text');
 const attachmentMaterial=await node.materials.publish({id:materialId(sourceId,'generated-attachment-body'),kind:'mote.message',schemaVersion:1,title:'Generated attachment body',origin:{sourceId,externalId:'generated-attachment-body',deviceId:'generated'},members:[{id:child.captureId,kind:'capture',ref:'capture:'+child.captureId}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated attachment original',memberIds:[child.captureId]}],artifacts:[{key:'source-body',state:'ready',blockIds:['body']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}}),attachmentPin=(await node.materials.input(attachmentMaterial.ref,['source-body']))!,attachmentRecords=await node.memories.readEvidence(attachmentPin.evidenceIds),attachmentFingerprints=Object.fromEntries(attachmentRecords.map(record=>[record.id,memoryEvidenceFingerprint(record)]));
 assert.equal(await reader.processingEvidenceAllowed(attachmentPin.evidenceIds,attachmentFingerprints,[attachmentPin]),true);
 const removed=await node.app.inject({method:'DELETE',url:'/api/captures/'+parent.id,headers:{authorization:'Bearer '+config.privateCredential!.token}});assert.equal(removed.statusCode,200);assert.equal(await reader.processingEvidenceAllowed(attachmentPin.evidenceIds,attachmentFingerprints,[attachmentPin]),false,'a prior Formal attachment grant never survives deletion of its parent');
});

test('HTTP Memory transport fences a context-only original actually disclosed by a tool before the next model request',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-context-transport-')),token='generated-context-transport',events:{type:string;tool?:string;status?:string}[]=[];let node!:Awaited<ReturnType<typeof buildApp>>,starts=0,contextRead=false,revoked=false,contextId='',contextParent='';
 const endpoint=createServer(async(req,res)=>{let raw='';for await(const bytes of req)raw+=bytes;starts++;assert.ok(!raw.includes('processingDisclosedEvidenceIds'),'private disclosure tracking never becomes model input');
  if(starts>1){res.writeHead(401,{'Content-Type':'application/json'}).end('{"error":{"message":"Generated unexpected request"}}');return;}
  res.writeHead(200,{'Content-Type':'text/event-stream'});const send=(value:unknown)=>res.write('data: '+JSON.stringify(value)+'\n\n');
  send({id:'generated-context-read',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'generated-context-call',type:'function',function:{name:'context_evidence',arguments:JSON.stringify({id:contextId,offset:0,length:40})}}]},finish_reason:null}]});
  send({id:'generated-context-read',choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});res.end('data: [DONE]\n\n');
 });await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-provider',provider:'custom',protocol:'openai-completions',baseUrl:`http://127.0.0.1:${(endpoint.address() as {port:number}).port}/v1`,apiKey:'generated-only',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 node=await buildApp(config,{backgroundWorker:false});await node.app.ready();await authorizeFixtureModels(node);t.after(async()=>{await node.app.close();endpoint.closeAllConnections();await new Promise<void>(resolve=>endpoint.close(()=>resolve()));rmSync(directory,{recursive:true,force:true});});
 const sourceId='generated-context-transport';await node.sources.register({id:sourceId,name:'Generated context transport',kind:'custom',deviceId:'generated',platform:'import'});
 const inputs=[] as {id:string;offset:number;length:number}[];
 for(const key of ['target','context']){const id=randomUUID(),text='Generated '+key+' independent original.';if(key==='context')contextParent=id;
  await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:text});
  const material=await node.materials.publish({id:materialId(sourceId,'generated-'+key),kind:'mote.note',schemaVersion:1,title:'Generated '+key,origin:{sourceId,externalId:'generated-'+key,deviceId:'generated'},members:[{id,kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[id]}],artifacts:[{key:'source-body',state:'ready',blockIds:['body']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}}),anchor=(await node.materials.input(material.ref,['source-body']))!.evidenceIds[0];inputs.push({id:anchor,offset:0,length:text.length});if(key==='context')contextId=anchor;
 }
 const job=await withFixtureOwnerModelWork(node,async()=>await node.memoryPipeline.create({evidenceIds:[inputs[0].id,inputs[1].id],evidenceRanges:[inputs[0]],contextEvidenceRanges:inputs,recipes:[{id:'mote.personal-memory',version:'5'}]})),diagnostics=node.featureServices.diagnostics,trace=diagnostics.agentTrace.bind(diagnostics);
 diagnostics.agentTrace=async (event,context)=>{events.push({type:event.type,tool:event.tool,status:event.status});if(event.type==='progress'&&event.tool==='context_evidence'&&event.phase==='completed'){contextRead=true;if(!revoked){revoked=true;await node.store.delete(contextParent);}}trace(event,context);};
 const done=await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(job.id));assert.equal(contextRead,true,JSON.stringify({starts,events,execution:await node.store.db.all("SELECT state,error FROM jobs WHERE kind='memory.batch' AND operation_id=$1", ['memory:'+job.id])}));assert.equal(revoked,true);assert.equal(starts,1,'the successful first read revokes the already-loaded context before SDK continuation');assert.equal(done.completedBatches,0);assert.equal(done.memoryIds.length,0);
 assert.deepEqual((await node.store.db.all("SELECT state,error FROM jobs WHERE kind='memory.batch' AND operation_id=$1", ['memory:'+job.id])).map(row=>({state:row.state,error:row.error})),[{state:'blocked',error:'context_evidence_restricted'}]);
});


test('the Memory budget preset changes the actual HTTP allowance on the existing connection',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-request-budget-')),token='generated-budget-owner',requests:number[]=[];
 const endpoint=createServer(async(req,res)=>{
  let raw='';for await(const bytes of req)raw+=bytes;
  requests.push(JSON.parse(raw).max_tokens);
  res.writeHead(401,{'Content-Type':'application/json'}).end('{"error":{"message":"Generated refusal"}}');
 });
 await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{endpoint.closeAllConnections();await new Promise<void>(resolve=>endpoint.close(()=>resolve()));});
 const deployment={model:'generated-provider',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:'+(endpoint.address() as {port:number}).port+'/v1',apiKey:'generated-only',headers:{},extraBody:{},allowUnauthenticatedLocal:false,reasoningEffort:'high',maxTokens:16384,contextWindow:256000,modelRequestTimeoutMs:20000,agentTimeoutMs:20000};
 const config:ConfigurationPlatformOptions={path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment,profiles:[
  {id:'generated-long',name:'Generated long budget',settings:{...deployment,maxTokens:128000,contextWindow:1_000_000}},
  {id:'generated-other',name:'Generated different model',settings:{...deployment,model:'another-generated-model'}},
 ]},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const node=await buildApp(config,{backgroundWorker:false});await node.app.ready();
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+token};
 const view=(await node.app.inject({url:'/api/model-settings',headers})).json<ModelSettingsView>();
 const rejected=await node.app.inject({method:'PUT',url:'/api/model-settings/defaults',headers,payload:{revision:view.revision,defaults:{...view.defaults,memory:'generated-long'},memoryBudgetProfileId:'generated-long'}});
 assert.equal(rejected.statusCode,400,rejected.body);
 const budget=await node.app.inject({method:'PUT',url:'/api/model-settings/defaults',headers,payload:{revision:view.revision,defaults:{...view.defaults,memory:'generated-long'}}});
 assert.equal(budget.statusCode,200,budget.body);
 assert.equal(budget.json<ModelSettingsView>().defaults.memory,'generated-long');
 assert.equal('memoryBudgetProfileId' in (await node.app.inject({url:'/api/model-settings',headers})).json<Record<string,unknown>>(),false,'retired memoryBudgetProfileId is rejected and never exposed on read');
 await authorizeFixtureModels(node);
 const sourceId='generated-request-budget';
 await node.sources.register({id:sourceId,name:'Generated budget source',kind:'custom',deviceId:'generated',platform:'import'});
 await node.sources.upsert(sourceId,{externalId:'example',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original',text:'Generated original for budget transport.'});
 await node.materialOrganizer.tick();
 const material=await node.materials.get(materialId(sourceId,'example'));
 assert.ok(material);
 for(const [modelProfileId,maxTokens] of [[undefined,128000],['generated-other',16384]] as const){
  const created=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:await node.materials.evidenceIds(material.ref),modelProfileId,recipes:[{id:'mote.personal-memory',version:'5'}]}});
  assert.equal(created.statusCode,202,created.body);
  const done=await node.memoryPipeline.run(created.json().id);
  assert.equal(done.errorCode,'provider_authentication','existing authorization must permit the actual send');
  assert.equal(requests.at(-1),maxTokens);
 }
 const settled=await runQuery(node.app,headers,{question:'Generated Chat question'});
 assert.equal(settled.admitted.statusCode,202,settled.admitted.body);assert.equal(settled.run?.status,'failed',JSON.stringify(settled.run));
 assert.deepEqual(requests,[128000,16384,16384],'each profile uses its own maxTokens and contextWindow directly');
});
