import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import test from 'node:test';
import sharp from 'sharp';
import {createServer} from 'node:http';
import {sha256,EvidenceStore as Store} from '../src/evidence-store.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ModelAgentFactory} from '../src/model-agent.js';
import {readAgentCredential} from './login-fixture.js';
async function fixture(t:import('node:test').TestContext,factory:ModelAgentFactory,embedding:Partial<import('../src/model-settings.js').ModelDomain['embedding']>={},limits?:Parameters<typeof Store.open>[1]){
 const directory=await mkdtemp(join(tmpdir(),'mote-authorization-http-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-owner-only',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://fixture.invalid',apiKey:'generated-key',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 Object.assign((config.initialDocument!.models as {embedding:object}).embedding,embedding);
 let fixtureStore=limits?await openTestStore(directory,limits):undefined;
 let node=await buildApp(config,{backgroundWorker:false,createModelAgent:factory,store:fixtureStore});const headers={authorization:'Bearer '+config.privateCredential!.token};
 t.after(async()=>{await node.app.close();await fixtureStore?.close();await rm(directory,{recursive:true,force:true});});
 return {get node(){return node;},headers,async restart(){await node.app.close();await fixtureStore?.close();fixtureStore=limits?await openTestStore(directory,limits):undefined;node=await buildApp(config,{backgroundWorker:false,createModelAgent:factory,store:fixtureStore});},
 async intake(text:string){const id=randomUUID();const response=await node.app.inject({method:'POST',url:'/api/captures',headers,payload:{id,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'note',capturedAt:new Date().toISOString(),durationMs:0,ocrText:text}});assert.equal(response.statusCode,201,response.body);return id;},
 async get(){return (await node.app.inject({url:'/api/model-authorization',headers})).json();},
 async raw(payload:unknown){return node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers,payload});},
 async command(action:'on'|'off'|'stop'|'exclude',excludedSourceIds?:string[]){const view=await this.get();const response=await this.raw({revision:view.authorization.revision,operationId:randomUUID(),action,...(action==='exclude'?{excludedSourceIds:excludedSourceIds??[]}:{})});assert.equal(response.statusCode,200,response.body);return response.json();}};
}

test('A1-01/A1-36: a new vault exposes only the switch and installs the receipt columns without connection usage',async t=>{
 let calls=0;
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{calls++;throw Error('No model call expected');}}));
 const view=await f.get();assert.deepEqual(Object.keys(view.authorization).sort(),['excludedSourceIds','revision','state']);
 assert.equal(view.authorization.state,'on');assert.equal(view.authorization.revision,0);assert.deepEqual(view.authorization.excludedSourceIds,[]);assert.equal('connections' in view,false);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='background_model_connections_used'"))!.n,0);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='background_model_authorization'"))!.n,0);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname IN ('background_model_receipts','background_model_lineage','background_model_work','background_model_trigger_claims','background_model_step_authority')"))!.n,0);
 assert.equal((await f.node.memoryAutomation.view()).desired,true);
 await f.command('off');
 // Epoch 8 stores one switch in runtime state, independent of receipts.
 assert.deepEqual(await f.node.store.db.all("SELECT value::jsonb->>'state' AS state FROM runtime_state WHERE key='background-model-authorization'"),[{state:'off'}]);
 await f.intake('Generated closed intake');await f.node.processing.tick();await f.node.executor.tick();await f.node.lifecycle.tick();
 assert.equal(calls,0,'an explicitly closed vault sends nothing to a model');
});

test('A1-02: on accepts only the revision and operation id, advances once and survives restart',async t=>{
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No model call expected');}}));
 const before=await f.get();const command=await f.raw({revision:before.authorization.revision,operationId:randomUUID(),action:'on'});
 assert.equal(command.statusCode,200,command.body);const after=command.json();assert.equal(after.state,'on');assert.equal(after.revision,before.authorization.revision+1);
 await f.restart();const restored=await f.get();assert.equal(restored.authorization.state,'on');assert.equal(restored.authorization.revision,after.revision);
});

test('A1-03: non-owner credentials cannot read or change the switch',async t=>{
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No model call expected');}}));
 const restricted=await readAgentCredential(f.node.connections);
 for(const method of ['GET','POST'] as const){const url='/api/model-authorization'+(method==='POST'?'/commands':'');assert.equal((await f.node.app.inject({method,url,payload:method==='POST'?{}:undefined})).statusCode,401);assert.equal((await f.node.app.inject({method,url,headers:{authorization:'Bearer '+restricted.token},payload:method==='POST'?{}:undefined})).statusCode,403);}
 const view=await f.get();assert.equal(view.authorization.state,'on');assert.equal(view.authorization.revision,0);
});

test('A1-04: stale revisions reject every action without changing the switch',async t=>{
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No model call expected');}}));
 await f.command('on');const current=await f.get();
 for(const payload of [
  {revision:0,operationId:randomUUID(),action:'on'},
  {revision:0,operationId:randomUUID(),action:'off'},
  {revision:0,operationId:randomUUID(),action:'stop'},
  {revision:0,operationId:randomUUID(),action:'exclude',excludedSourceIds:['generated-source']},
 ])assert.equal((await f.raw(payload)).statusCode,409,JSON.stringify(payload));
 const after=await f.get();assert.equal(after.authorization.state,'on');assert.equal(after.authorization.revision,current.authorization.revision);
});

test('A1-05: replaying an operation is idempotent but reusing its id for a different request conflicts',async t=>{
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No model call expected');}}));
 const revision=(await f.get()).authorization.revision,payload={revision,operationId:randomUUID(),action:'on' as const};
 const first=await f.raw(payload);assert.equal(first.statusCode,200,first.body);
 const replay=await f.raw(payload);assert.equal(replay.statusCode,200,replay.body);assert.equal(replay.json().revision,first.json().revision);
 assert.equal((await f.raw({...payload,action:'off'})).statusCode,409);
 const exclude={revision:replay.json().revision,operationId:randomUUID(),action:'exclude' as const,excludedSourceIds:['generated-a']};
 assert.equal((await f.raw(exclude)).statusCode,200);
 assert.equal((await f.raw({...exclude,excludedSourceIds:['generated-b']})).statusCode,409);
 assert.equal((await f.get()).authorization.revision,exclude.revision+1);
});

test('A1-06: old actions, old fields and misplaced exclusion lists are rejected as invalid input',async t=>{
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No model call expected');}}));
 const revision=(await f.get()).authorization.revision;
 for(const payload of [
  {revision,operationId:randomUUID(),action:'authorize',connections:[]},
  {revision,operationId:randomUUID(),action:'pause'},
  {revision,operationId:randomUUID(),action:'on',excludedSourceIds:['generated-a']},
  {revision,operationId:randomUUID(),action:'off',excludedSourceIds:['generated-a']},
  {revision,operationId:randomUUID(),action:'stop',excludedSourceIds:['generated-a']},
  {revision,operationId:randomUUID(),action:'on',connections:[]},
  {revision,operationId:randomUUID(),action:'on',scope:{sourceIds:null}},
  {revision,operationId:randomUUID(),action:'exclude',excludedSourceIds:'generated-a'},
 ])assert.equal((await f.raw(payload)).statusCode,400,JSON.stringify(payload));
 const after=await f.get();assert.equal(after.authorization.state,'on');assert.equal(after.authorization.revision,revision);
});

test('A1-07: two concurrent commands on one revision admit exactly one',async t=>{
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No model call expected');}}));
 const revision=(await f.get()).authorization.revision;
 const results=await Promise.all([f.raw({revision,operationId:randomUUID(),action:'on'}),f.raw({revision,operationId:randomUUID(),action:'on'})]);
 assert.deepEqual(results.map(result=>result.statusCode).sort(),[200,409]);
 assert.equal((await f.get()).authorization.revision,revision+1);
});

test('opening the switch backfills query work received while off and survives restart',async t=>{
 const observed:string[][]=[];
 const f=await fixture(t,async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{const records=await reader.evidence({ids:input.evidenceIds??[]});observed.push(records.map(record=>record.ocrText));return {answer:'Generated answer',citations:[],trace:[],runId:'generated'};}}));
 await f.command('off');
 const old=await f.intake('Generated historical context');
 const query=(ids:string[])=>f.node.featureServices.queryAgent({question:'Generated task',evidenceIds:ids,traceContext:{operationId:randomUUID()}},'query','working');
 await assert.rejects(query([old]));assert.equal(observed.length,0,'closed switch admits no foreground model work');
 await f.command('on');await query([old]);assert.deepEqual(new Set(observed[0]),new Set(['Generated historical context']));
 const fresh=await f.intake('Generated accepted trigger');await query([old,fresh]);assert.deepEqual(new Set(observed[1]),new Set(['Generated historical context','Generated accepted trigger']));
 await f.command('off');const gap=await f.intake('Generated close gap');await assert.rejects(query([gap]));
 await f.restart();assert.equal((await f.node.modelAuthorization.view()).state,'off');
 await f.command('on');await query([gap]);
 const next=await f.intake('Generated after restart');await query([old,next]);assert.equal(observed.length,4);
});

test('HTTP stop aborts an executing model and rejects its late response, without discarding original intake',async t=>{
 let enter!:()=>void,release!:()=>void;const started=new Promise<void>(r=>enter=r),held=new Promise<void>(r=>release=r);let signal:AbortSignal|undefined;
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async input=>{signal=input.signal;enter();await held;return {answer:'Late generated answer',citations:[],trace:[],runId:'generated'};}}));
 await f.command('on');const id=await f.intake('Generated original retained');
 const running=f.node.featureServices.queryAgent({question:'Generated task',evidenceIds:[id],traceContext:{operationId:randomUUID()}},'query','working');
 await started;await f.command('stop');assert.equal(signal?.aborted,true);release();await assert.rejects(running);
 assert.equal((await f.node.store.evidence([id]))[0].ocrText,'Generated original retained');await f.restart();assert.equal((await f.node.modelAuthorization.view()).state,'off');
 await f.command('on');const next=await f.intake('Generated after stop restart');
 await f.node.featureServices.queryAgent({question:'Generated resumed task',evidenceIds:[next],traceContext:{operationId:randomUUID()}},'query','working');
});

test('assembled media host admits audio received while off and keeps explicit owner retry and restart idempotent',async t=>{
 const bodies:Buffer[]=[];
 const service=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));bodies.push(Buffer.concat(chunks));res.setHeader('Content-Type','application/json');res.setHeader('X-Mote-Execution','local');res.end(JSON.stringify({durationMs:1000,segments:[{startMs:0,endMs:1000,text:'Generated assembled transcript'}]}));});
 await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));const address=service.address();assert.ok(address&&typeof address!=='string');
 t.after(async()=>{service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));});
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No language model call expected');}}));
 await f.command('off');
 const settings={...f.node.processing.currentSettings(),enabled:true,audioProcessor:'audio.http',endpoint:'http://127.0.0.1:'+address.port+'/transcribe',summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 await f.node.sources.register({id:'generated-audio',name:'Generated audio',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 const upload=async()=>{const bytes=Buffer.from('Generated audio '+randomUUID()),begun=await f.node.files.begin({sourceId:'generated-audio',item:{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),title:'Generated audio',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});await f.node.files.part(begun.uploadId,0,bytes,()=>{});return {id:(await f.node.files.commit(begun.uploadId,()=>{})).id,bytes};};
 const old=await upload();await f.node.processing.tick();assert.equal(bodies.length,0);assert.equal((await f.node.files.detail(old.id)).hasOriginal,true);
 await f.command('on');await f.node.store.db.run("UPDATE jobs SET available_at=0 WHERE operation_id=$1 AND kind LIKE 'files.%'", ['file:'+old.id]);await f.node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job' AND item_id=$1", [old.id]);await f.node.processing.tick();
 assert.equal(bodies.length,1,JSON.stringify((await f.node.files.detail(old.id)).job));assert.deepEqual(bodies[0],old.bytes);assert.equal((await f.node.files.chunks(old.id))[0].ocrText,'Generated assembled transcript');
 const fresh=await upload();await f.node.processing.tick();assert.equal(bodies.length,2);assert.deepEqual(bodies[1],fresh.bytes);
 const retried=await f.node.app.inject({method:'POST',url:'/api/files/'+old.id+'/retry',headers:f.headers,payload:{stage:'transcribe'}});assert.equal(retried.statusCode,200,retried.body);
 await f.node.store.db.run("UPDATE jobs SET available_at=0 WHERE operation_id=$1 AND kind LIKE 'files.%'", ['file:'+old.id]);await f.node.processing.tick();
 assert.equal(bodies.length,3);assert.deepEqual(bodies[2],old.bytes);
 await f.restart();await f.node.processing.tick();assert.equal(bodies.length,3,'restart repeats no completed work');
});

test('historical audio batch confirmation authorizes only previewed originals across restart',async t=>{
 const bodies:Buffer[]=[];
 const service=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));bodies.push(Buffer.concat(chunks));res.setHeader('Content-Type','application/json');res.setHeader('X-Mote-Execution','local');res.end(JSON.stringify({durationMs:1000,segments:[{startMs:0,endMs:1000,text:'Generated batch transcript'}]}));});
 await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));const address=service.address();assert.ok(address&&typeof address!=='string');
 t.after(async()=>{service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));});
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No language model call expected');}}));
 await f.command('off');
 const settings={...f.node.processing.currentSettings(),enabled:true,audioProcessor:'audio.http',endpoint:'http://127.0.0.1:'+address.port+'/transcribe',summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 await f.node.sources.register({id:'generated-audio',name:'Generated audio',kind:'local-files',deviceId:'generated-device',platform:'android',retention:'archive'});
 const upload=async()=>{const bytes=Buffer.from('Generated audio '+randomUUID()),begun=await f.node.files.begin({sourceId:'generated-audio',item:{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),title:'Generated audio',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});await f.node.files.part(begun.uploadId,0,bytes,()=>{});return {id:(await f.node.files.commit(begun.uploadId,()=>{})).id,bytes};};
 const first=await upload(),second=await upload();await f.node.processing.tick();assert.equal(bodies.length,0);
 const preview=await f.node.app.inject({method:'POST',url:'/api/file-processing/preview',headers:f.headers,payload:{revision:f.node.processing.view().revision,scope:{kind:'selection',sourceIds:['generated-audio']},type:'audio/*'}});assert.equal(preview.statusCode,200,preview.body);assert.equal(preview.json().count,2);
 const later=await upload();
 // Neither preview nor a partial scope may authorize a mixed batch; the
 // rejected attempt must leave the preview usable and roll back all intents.
 await assert.rejects(async ()=>await f.node.processing.reprocess({token:preview.json().token}),{statusCode:409});
 await assert.rejects(f.node.featureServices.withMediaOwnerBatch([first.id],async ()=>await f.node.processing.reprocess({token:preview.json().token})),{statusCode:409});
 for(const file of [first,second,later])assert.equal(await f.node.processing.modelIntent(file.id,'pipeline'),undefined);
 assert.equal(bodies.length,0);
 // Freeze this process's scheduled execution at the queued boundary. An
 // interrupted, already-issued request has unknown outcome and must wait for
 // explicit confirmation; this case exercises the saved, unsent work.
 t.mock.method(f.node.executor,'tick',async()=>{});
 const confirmed=await f.node.app.inject({method:'POST',url:'/api/file-processing/reprocess',headers:f.headers,payload:{token:preview.json().token}});assert.equal(confirmed.statusCode,200,confirmed.body);assert.equal(confirmed.json().queued,2);
 const duplicate=await f.node.app.inject({method:'POST',url:'/api/file-processing/reprocess',headers:f.headers,payload:{token:preview.json().token}});assert.equal(duplicate.statusCode,200,duplicate.body);assert.deepEqual(duplicate.json(),confirmed.json());
 for(const file of [first,second])assert.equal((await f.node.files.detail(file.id)).job?.state,'waiting');
 assert.equal(bodies.length,0,'neither authorized original has been sent before restart');
 await f.restart();await assert.doesNotReject(async ()=>await f.node.processing.reprocessTargets({token:preview.json().token}));const afterRestart=await f.node.app.inject({method:'POST',url:'/api/file-processing/reprocess',headers:f.headers,payload:{token:preview.json().token}});assert.equal(afterRestart.statusCode,200,afterRestart.body);assert.deepEqual(afterRestart.json(),confirmed.json());
 const deadline=Date.now()+5000,ids=[first.id,second.id];
 for(;;){
  await f.node.processing.tick();
  const jobs=await Promise.all(ids.map(async id=>(await f.node.files.detail(id)).job));
  if(jobs.every(job=>job?.state==='succeeded'))break;
  assert.ok(Date.now()<deadline,'Both previewed files must finish after restart: '+JSON.stringify(jobs));
  await delay(10);
 }
 assert.equal(bodies.length,2);assert.deepEqual(new Set(bodies.map(body=>body.toString())),new Set([first.bytes.toString(),second.bytes.toString()]));
 for(const file of [first,second])assert.equal((await f.node.files.chunks(file.id))[0].ocrText,'Generated batch transcript');
 assert.equal((await f.node.files.chunks(later.id)).length,0);assert.equal((await f.node.modelAuthorization.view()).state,'off');
});

test('denied audio stays pending without repeatedly rebuilding materials, while explicit retry still processes it',async t=>{
 const bodies:Buffer[]=[];
 const service=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));bodies.push(Buffer.concat(chunks));res.setHeader('Content-Type','application/json');res.setHeader('X-Mote-Execution','local');res.end(JSON.stringify({durationMs:1000,segments:[{startMs:0,endMs:1000,text:'Generated transcription'}]}));});
 await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));const address=service.address();assert.ok(address&&typeof address!=='string');
 t.after(async()=>{service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));});
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No language model call expected');}}));
 await f.command('off');
 const settings={...f.node.processing.currentSettings(),enabled:true,audioProcessor:'audio.http',endpoint:'http://127.0.0.1:'+address.port+'/transcribe',summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 await f.node.sources.register({id:'generated-audio',name:'Generated audio',kind:'local-files',deviceId:'generated-device',platform:'android',retention:'archive'});
 const upload=async()=>{const bytes=Buffer.from('Generated audio '+randomUUID()),begun=await f.node.files.begin({sourceId:'generated-audio',item:{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),title:'Generated audio',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});await f.node.files.part(begun.uploadId,0,bytes,()=>{});return {id:(await f.node.files.commit(begun.uploadId,()=>{})).id,bytes};};
 const old=await upload();await f.node.processing.tick();assert.equal(bodies.length,0);
 const changed=async ()=>Number((await f.node.store.db.get('SELECT count(*) n FROM changes WHERE id=$1', [old.id]))!.n),baseline=await changed();
 for(let n=0;n<3;n++){await f.node.store.db.run("UPDATE jobs SET available_at=0 WHERE operation_id=$1 AND kind='files.pipeline'", ['file:'+old.id]);await f.node.processing.tick();}
 assert.equal(await changed(),baseline,'authorization rechecks must not produce new material change events');
 assert.equal((await f.node.files.detail(old.id)).job?.error,'background_model_authorization_required');assert.equal(bodies.length,0);
 await f.restart();await f.command('on');
 await f.node.store.db.run("UPDATE jobs SET available_at=0 WHERE operation_id=$1 AND kind='files.pipeline'", ['file:'+old.id]);await f.node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job' AND item_id=$1", [old.id]);await f.node.processing.tick();
 assert.equal(bodies.length,1,JSON.stringify({job:(await f.node.files.detail(old.id)).job,steps:await f.node.store.db.all('SELECT kind,attempts,error,state,available_at FROM jobs WHERE operation_id=$1',['file:'+old.id])}));assert.deepEqual(bodies[0],old.bytes);assert.equal((await f.node.files.chunks(old.id))[0].ocrText,'Generated transcription');
 const fresh=await upload();await f.node.processing.tick();assert.equal(bodies.length,2);assert.deepEqual(bodies[1],fresh.bytes);
 const retried=await f.node.app.inject({method:'POST',url:'/api/files/'+old.id+'/retry',headers:f.headers,payload:{stage:'transcribe'}});assert.equal(retried.statusCode,200,retried.body);
 await f.node.store.db.run("UPDATE jobs SET available_at=0 WHERE operation_id=$1 AND kind='files.pipeline'", ['file:'+old.id]);await f.node.processing.tick();
 assert.equal(bodies.length,3);assert.deepEqual(bodies[2],old.bytes);
});

test('assembled embedding transport requires the switch and stop fences its late vector publication',async t=>{
 const inputs:string[]=[];let hold=false,enter!:()=>void,release!:()=>void;const started=new Promise<void>(r=>enter=r),held=new Promise<void>(r=>release=r);
 const service=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input);if(hold){enter();await held;}res.setHeader('Content-Type','application/json');res.end(JSON.stringify({data:[{embedding:[1,0]}]}));});
 await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));const address=service.address();assert.ok(address&&typeof address!=='string');
 t.after(async()=>{release();service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));});
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No language model call expected');}}),{model:'generated-vector',baseUrl:'http://127.0.0.1:'+address.port,apiKey:'generated-vector-key'});
 await f.command('off');
 const old=await f.intake('Generated historical embedding');await f.node.indexer.tick();assert.equal(inputs.length,0);
 await f.command('on');const fresh=await f.intake('Generated approved embedding');await f.node.indexer.tick();assert.equal(inputs.length,1);assert.match(inputs[0],/Generated approved embedding/);
 await f.node.store.db.run("UPDATE jobs SET available_at=0 WHERE kind='embedding.capture' AND (input#>>'{evidenceId}')=$1", [old]);await f.node.indexer.tick();assert.equal(inputs.length,2);assert.equal((await f.node.store.db.get('SELECT index_status FROM items WHERE id=$1', [old]))!.index_status,'indexed','opening backfills the withheld embedding once');
 assert.equal((await f.node.store.db.get('SELECT index_status FROM items WHERE id=$1', [fresh]))!.index_status,'indexed');
 hold=true;const late=await f.intake('Generated late embedding');const running=f.node.indexer.tick();await started;await f.command('stop');release();await running;
 assert.equal(inputs.length,3);assert.notEqual((await f.node.store.db.get('SELECT index_status FROM items WHERE id=$1', [late]))!.index_status,'indexed');assert.ok((await f.node.store.evidence([old,late])).length===2);
});

test('historical image confirmation persists only frozen owner intents and executes after Central restart',async t=>{
 const bodies:Buffer[]=[];const service=createServer(async(req,res)=>{const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));bodies.push(Buffer.concat(chunks));res.setHeader('Content-Type','application/json');res.setHeader('X-Mote-Execution','local');res.end(JSON.stringify({durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated historical OCR'}]}));});
 await new Promise<void>(resolve=>service.listen(0,'127.0.0.1',resolve));const address=service.address();assert.ok(address&&typeof address!=='string');
 t.after(async()=>{service.closeAllConnections();await new Promise<void>(resolve=>service.close(()=>resolve()));});
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No language model expected');}}));
 await f.command('off');
 const settings={...f.node.processing.currentSettings(),enabled:true,imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:'+address.port+'/ocr',summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 await f.node.perception.save({revision:(await f.node.perception.view()).revision,settings:{...f.node.perception.settings(),enabled:true,understandingEnabled:false}});
 await f.node.sources.register({id:'generated-pictures',name:'Generated pictures',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 const upload=async(color:string)=>{const bytes=await sharp({create:{width:4,height:4,channels:3,background:color}}).png().toBuffer(),begun=await f.node.files.begin({sourceId:'generated-pictures',item:{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),title:'Generated picture',kind:'file',layer:'original',text:'',mimeType:'image/png',deleted:false},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});await f.node.files.part(begun.uploadId,0,bytes,()=>{});return {id:(await f.node.files.commit(begun.uploadId,()=>{})).id,bytes};};
 const old=await upload('#ffee00');await f.node.perception.tick();assert.equal(bodies.length,0);
 const preview=await f.node.app.inject({method:'POST',url:'/api/perception/ocr/historical-preview',headers:f.headers,payload:{sourceId:'generated-pictures'}});assert.equal(preview.statusCode,200,preview.body);assert.equal(preview.json().count,1);
 const later=await upload('#00eeff');
 const confirmed=await f.node.app.inject({method:'POST',url:'/api/perception/ocr/historical-process',headers:f.headers,payload:{token:preview.json().token}});assert.equal(confirmed.statusCode,200,confirmed.body);
 const duplicate=await f.node.app.inject({method:'POST',url:'/api/perception/ocr/historical-process',headers:f.headers,payload:{token:preview.json().token}});assert.equal(duplicate.statusCode,409);
 await f.restart();await f.node.perception.tick();assert.equal(bodies.length,1,JSON.stringify({job:(await f.node.files.detail(old.id)).job,steps:await f.node.store.db.all('SELECT kind,attempts,error,state,available_at FROM jobs WHERE operation_id=$1',['file:'+old.id])}));assert.deepEqual(bodies[0],old.bytes);
 assert.ok((await f.node.perception.detail(old.id)).products.some(product=>product.kind==='ocr'));assert.equal((await f.node.perception.detail(later.id)).products.length,0);
 assert.equal((await f.node.modelAuthorization.view()).state,'off','manual batch never enables future background processing');
});

test('assembled image understanding publishes when the switch is on without conversation access',async t=>{
 let calls=0,pixels=0;
 const f=await fixture(t,async(_settings,reader,host)=>({configured:true,close:async()=>{},query:async input=>{
  calls++;await host?.authorizeModelRequest?.();await input.assertContextAuthority?.();
  const image=await reader.readImage!({id:input.directImages![0].id});assert.ok(image.data);pixels++;
  return {answer:JSON.stringify({text:'Generated blue rectangle, attribution unknown.',regions:[]}),citations:[],trace:[],runId:randomUUID()};
 }}));
 await f.node.processing.saveImageDefault({endpoint:'http://127.0.0.1:1/generated-ocr'});
 f.node.processing.runtime.registry.get('image.http').process=async()=>({durationMs:0,segments:[]});
 await f.node.perception.save({revision:(await f.node.perception.view()).revision,settings:{...f.node.perception.settings(),enabled:true,understandingEnabled:true}});
 await f.node.sources.register({id:'generated-vlm',name:'Generated VLM',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 await f.command('on');
 const bytes=await sharp({create:{width:4,height:4,channels:3,background:'#1122aa'}}).png().toBuffer(),begun=await f.node.files.begin({sourceId:'generated-vlm',item:{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),kind:'file',layer:'original',text:'',mimeType:'image/png'},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});await f.node.files.part(begun.uploadId,0,bytes,()=>{});const id=(await f.node.files.commit(begun.uploadId,()=>{})).id;
 await f.node.perception.tick();
 assert.equal(calls,1,JSON.stringify(await f.node.perception.detail(id)));assert.equal(pixels,1);
 assert.ok((await f.node.perception.detail(id)).products.some(product=>product.kind==='understanding'));
});

test('HTTP historical PostgreSQL write failures leave no manual admission or bytes across retry and restart',async t=>{
 const limits={};const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{throw Error('No model expected');}}),{},limits);
 await f.node.sources.register({id:'generated-quota',name:'Generated quota',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'archive'});
 const bytes=await sharp({create:{width:4,height:4,channels:3,background:'#224466'}}).png().toBuffer(),begun=await f.node.files.begin({sourceId:'generated-quota',item:{externalId:randomUUID(),revision:'1',observedAt:new Date().toISOString(),kind:'file',layer:'original',text:'',mimeType:'image/png'},sha256:sha256(bytes),sizeBytes:bytes.length},()=>{});await f.node.files.part(begun.uploadId,0,bytes,()=>{});await f.node.files.commit(begun.uploadId,()=>{});await f.node.perception.prepare();
 const preview=await f.node.app.inject({method:'POST',url:'/api/perception/ocr/historical-preview',headers:f.headers,payload:{sourceId:'generated-quota'}});assert.equal(preview.statusCode,200,preview.body);
 // Finish the generated original's ordinary Material/change-feed preparation
 // before measuring bytes attributable to the confirmed historical command.
 await f.node.materialOrganizer.tick();await f.node.assistantChanges.tick();
 const before=await f.node.store.logicalBytes();
 const recover=await rejectPgWrites(f.node.store,'pipeline_work_queue','INSERT','image_backfill');
 for(let i=0;i<2;i++){const response=await f.node.app.inject({method:'POST',url:'/api/perception/ocr/historical-process',headers:f.headers,payload:{token:preview.json().token}});assert.equal(response.statusCode,500,response.body);assert.equal(await f.node.store.logicalBytes(),before);}
 await recover();await f.restart();assert.equal(await f.node.store.logicalBytes(),before);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='image_backfill'"))!.n,0);
 const next=await f.node.app.inject({method:'POST',url:'/api/perception/ocr/historical-preview',headers:f.headers,payload:{sourceId:'generated-quota'}});const approved=await f.node.app.inject({method:'POST',url:'/api/perception/ocr/historical-process',headers:f.headers,payload:{token:next.json().token}});assert.equal(approved.statusCode,200,approved.body);
});

test('lazy original admission resolves once and retains off, restart and stop fences',async t=>{
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>({answer:'Generated',citations:[],trace:[],runId:'generated'})}));
 await f.command('on');const id=await f.intake('Generated prospective original');let resolutions=0,runs=0;
 const work='generated-lazy-admission';
 const forbidden=():readonly string[]=>{assert.fail('existing admission must not resolve original metadata again');};
 await f.node.modelAuthorizationHost.automatic(work,'memory',async ()=>{resolutions++;return await f.node.modelAuthorizationHost.evidenceTriggers([id]);},async()=>{
  runs++;
  await f.node.modelAuthorizationHost.automatic('generated-dependent','memory',forbidden,async()=>{runs++;});
 });
 assert.equal(resolutions,1);await f.command('off');
 await assert.rejects(f.node.modelAuthorizationHost.automatic(work,'memory',forbidden,async()=>{runs++;}));
 await f.command('on');
 await f.node.modelAuthorizationHost.automatic(work,'memory',forbidden,async()=>{
  runs++;
  await f.node.modelAuthorizationHost.automatic('generated-dependent','memory',forbidden,async()=>{runs++;});
 });
 assert.equal(runs,4);await f.command('stop');await f.restart();
 await assert.rejects(f.node.modelAuthorizationHost.automatic(work,'memory',async ()=>await f.node.modelAuthorizationHost.evidenceTriggers([id]),async()=>{runs++;}));
 assert.equal(runs,4);assert.equal(resolutions,1);
});

test('A1-33: deleting an original fences its in-flight automatic call and the original is never backfilled',async t=>{
 let enter!:()=>void,release!:()=>void,calls=0;
 const started=new Promise<void>(r=>enter=r),held=new Promise<void>(r=>release=r);
 const f=await fixture(t,async()=>({configured:true,close:async()=>{},query:async()=>{calls++;enter();await held;return {answer:'Generated late deleted answer',citations:[],trace:[],runId:randomUUID()};}}));
 await f.command('on');const id=await f.intake('Generated original to delete');
 const running=f.node.featureServices.queryAgent({question:'Generated task',evidenceIds:[id],traceContext:{operationId:randomUUID()}},'query','working');
 await started;const deleted=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+id,headers:f.headers});assert.equal(deleted.statusCode,200,deleted.body);
 release();await assert.rejects(running);
 const persisted=JSON.stringify(await f.node.store.db.all('SELECT json::text AS json FROM conversations'));
 assert.doesNotMatch(persisted,/Generated late deleted answer/);
 await f.command('stop');await f.command('on');const before=calls;
 await assert.rejects(f.node.featureServices.queryAgent({question:'Generated retry',evidenceIds:[id],traceContext:{operationId:randomUUID()}},'query','working'));
 assert.equal(calls,before,'a deleted original never becomes backfill');
});
