import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import type {QueryInput,ContextReader} from '@mote/agent';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {buildApp} from '../src/app.js';
import {onExecutionJobsDeleted} from '../src/memory-phase-outputs.js';
import {ExecutionFailure} from '../src/execution-engine.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {RecordingProvider} from '../src/connectors/recordings.js';
import {feishuTranscript} from '../src/connectors/recording-formats.js';
import {dingtalkTranscript} from '../src/connectors/dingtalk-recordings.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {planGeneratedMemory,generatedMemoryOutput} from './fixtures/memory-planning.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

type Mode='read'|'skip'|'empty-wire'|'revoke'|'bad-proof'|'deferred'|'late-audio';
async function fixture(t:TestContext,providerId:'feishu'|'dingtalk',mode:Mode){
 const dataDir=await mkdtemp(join(tmpdir(),'mote-recording-integration-')),token='generated-integration-owner',headers={authorization:'Bearer '+token};
 const original='Owner 00:00:00.000\nI prefer quiet mornings for focused work.\n';
 let audioAvailable=mode!=='late-audio';
 const provider:RecordingProvider={id:providerId,version:'generated@1',account:async()=>({id:'generated-owner',name:'Generated owner'}),discover:async()=>({ids:['generated-recording']}),
  metadata:async()=>({id:'generated-recording',title:'Generated recording',recordedAt:'2026-09-20T00:00:00Z',durationMs:5000}),transcript:async()=>providerId==='feishu'?{rawText:original,transcript:feishuTranscript(original,5000)}:dingtalkTranscript({taskUuid:'generated-recording',complete:true,paragraphList:[{nickName:'Owner',paragraph:'I prefer quiet mornings for focused work.',sentenceList:[{sentence:'I prefer quiet mornings for focused work.'}]}]},5000),media:async()=>{
   if(!audioAvailable)throw new ExecutionFailure('permanent','generated_backup_unavailable');
   return {mimeType:'audio/wav',bytes:Buffer.concat([Buffer.from('RIFF0000WAVE'),Buffer.alloc(200)])};
  }};
 const cfg:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:2_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let node!:Awaited<ReturnType<typeof buildApp>>,rawId='';const calls:{skill?:string;phase?:string}[]=[],wire:{items:number;evidence:number;sourceEvidence:number}[]=[],seedDeliveries:number[]=[];let transportDenied=false;
 const dependencies:NonNullable<Parameters<typeof buildApp>[1]>={backgroundWorker:false,connectorTesting:{recordings:[provider]},createModelAgent:async(_settings,reader,host)=>({configured:true,close:async()=>{},query:async(input:QueryInput)=>{
  if(await planGeneratedMemory(input))return {answer:'Generated packages submitted.',citations:[],trace:[],runId:randomUUID()};
  calls.push({skill:input.skill,phase:input.traceContext?.phase});
  if(input.skill==='memory-integration'){
   const ids=JSON.parse(input.question.slice(input.question.lastIndexOf('\n')+1)) as string[];
   assert.deepEqual(await reader.evidence({ids:[rawId]}),[],'reading the derived card must not mint raw recording JSON access');
   if(mode==='skip')return {answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()};
   const actual:ContextReader=mode==='empty-wire'?{...reader,memories:async()=>({items:[],nextCursor:null})}:reader;
   const bridge=await startBridge(actual,input,24);
   try{
    for(const id of ids){const response=await fetch(bridge.url+'/memories',{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify({id,includeEvidence:true})});const body:any=await response.json();assert.equal(response.status,200,JSON.stringify(body));wire.push({items:body.data.items.length,evidence:body.data.evidence.length,sourceEvidence:body.data.sourceEvidence.length});}
    if(mode==='revoke'){await node.store.delete(rawId);await assert.rejects(async()=>host!.authorizeModelRequest!());transportDenied=true;}
    return {answer:'{"memories":[]}',citations:[],trace:bridge.trace,runId:randomUUID(),evidenceDependencies:bridge.evidenceDependencies};
   }finally{await bridge.close();}
  }
  const records=await reader.evidence({ids:input.evidenceIds!});seedDeliveries.push(records.length);assert.equal(records.length,input.evidenceIds!.length);
  const record=records.find(value=>value.ocrText.includes('quiet mornings'))!;assert.ok(record);
  const candidate={domain:'personal',title:'Generated focused work preference',statement:`The generated owner prefers quiet mornings for focused work [${record.id}]`,uncertainty:'Generated fixture only',admission:{layer:'memory',reason:'Explicit generated preference',scope:'Generated fixture',attribution:'user'},evidenceIds:[record.id],evidence:[{id:record.id,quote:'I prefer quiet mornings for focused work.'}]};
  return {answer:generatedMemoryOutput(input,[candidate]),citations:[{id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:''}],trace:[],runId:randomUUID()};
 }})};
 node=await buildApp(cfg,dependencies);
 t.after(async()=>{await node.app.close();await rm(dataDir,{recursive:true,force:true});});
 const settings=node.lifecycle.settings();for(const id of ['consolidation','insights','working'] as const)settings[id].enabled=false;await node.lifecycle.save({revision:node.configService.revision,settings});await node.app.ready();
 const api=async(method:'GET'|'POST'|'PUT',url:string,payload?:unknown)=>{const response=await node.app.inject({method,url,headers,...(payload?{payload}:{})});assert.equal(response.statusCode,200,response.body);return response.json();};
 const authorization=(await node.app.inject({url:'/api/model-authorization',headers:{authorization:'Bearer '+token}})).json();
 const consent=await node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers:{authorization:'Bearer '+token},payload:{revision:authorization.authorization.revision,operationId:randomUUID(),action:'on'}});assert.equal(consent.statusCode,200,consent.body);
 await api('PUT','/api/memory-integration-settings',{recipe:{id:'mote.memory-integration',version:'2'}});
 const drainRecordings=async()=>{
  for(let n=0;n<30;n++){const rows=await node.store.db.all("SELECT id FROM jobs WHERE kind LIKE $1 AND state IN ('waiting','running') AND available_at<=$2 LIMIT 100", ['recording.'+providerId+'.%',Date.now()]);if(!rows.length)break;await node.executor.drain(rows.map(row=>String(row.id)));}
 };
 await api('POST',`/api/connectors/${providerId}-recordings/connect`);await api('PUT',`/api/connectors/${providerId}-recordings/selection`,{enabled:true,start:'2026-09-01T00:00:00Z',end:'2026-10-01T00:00:00Z',autoSync:false,backupAudio:true});
 await drainRecordings();
 await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);await node.sourcePipelines.drainMemory(node.memoryPipeline,true,100);await Promise.all((await node.memoryPipeline.list()).filter(job=>['queued','running'].includes(job.status)).map(job=>node.memoryPipeline.run(job.id)));
 const source=await api('GET',`/api/connectors/${providerId}-recordings`);rawId=(await node.sources.getItem(source.sourceId,'generated-recording'))!.captureId;
 const cards=(await Promise.all((await node.memories.list()).map(async card=>await node.memories.get(card.id)))).filter(card=>card.status==='published'&&card.admission?.layer==='memory');assert.equal(cards.length,1);assert.deepEqual(seedDeliveries,[1,1]);
 const originalDependencies=(await node.store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='memory' AND owner_id=$1 AND role='evidence'", [cards[0].id])).map(row=>String(row.evidence_id));assert.ok(originalDependencies.includes(rawId));
 if(mode==='late-audio'){
  const anchor=cards[0].evidenceIds[0],pin=(await node.store.db.get("SELECT item_id AS material_id,revision FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'", [anchor]))!;
  assert.equal(source.counts.audio,0);audioAvailable=true;
  await api('POST',`/api/connectors/${providerId}-recordings/retry`);
  await drainRecordings();await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);
  assert.equal((await api('GET',`/api/connectors/${providerId}-recordings`)).counts.audio,1);
  const current=(await node.materials.get(String(pin.material_id)))!;
  assert.notEqual(current.revision,pin.revision,'late backup audio publishes a new Material revision');
  assert.ok(await node.materials.isCurrentEvidence(anchor),'the original transcript anchor remains current');
  assert.equal((await node.memories.get(cards[0].id)).status,'published');
  const request=await node.store.db.get("SELECT (metadata_json#>>'{revision}') AS revision FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [current.id]);
  assert.equal(request?.revision,current.revision,'recipe work moved to the current Material revision');
 }
 if(mode==='bad-proof')await node.store.db.run("UPDATE memories SET json=jsonb_set(json,'{evidence,0,contentHash}',to_jsonb($1::text)) WHERE id=$2", ['0'.repeat(64),cards[0].id]);
 if(mode==='deferred'){const current=(await node.app.inject({url:'/api/model-authorization',headers:{authorization:'Bearer '+token}})).json();const closed=await node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers:{authorization:'Bearer '+token},payload:{revision:current.authorization.revision,operationId:randomUUID(),action:'off'}});assert.equal(closed.statusCode,200,closed.body);}
 const next=node.lifecycle.settings();next.consolidation.enabled=true;next.consolidation.minChanges=1;await node.lifecycle.save({revision:node.configService.revision,settings:next});
 const view=async ()=>(await node.lifecycle.view()).extensions.find(item=>item.id==='consolidation')!;const before=await view();await node.lifecycle.tick();
 return {get node(){return node;},cards,rawId,sourceId:source.sourceId,calls,wire,before,view,headers:{authorization:'Bearer '+token},get transportDenied(){return transportDenied;},async restart(){await node.app.close();node=await buildApp(cfg,dependencies);await node.app.ready();},receipts:async ()=>(await node.store.db.all("SELECT metadata_json::text AS json FROM memory_control_state WHERE kind='mem_int_delivery'")).map(row=>JSON.parse(String(row.json)))};
}

for(const source of ['feishu','dingtalk'] as const)test(`${source} recording reaches actual Memory tools through its exact Material proof without granting raw reads`,async t=>{
 const f=await fixture(t,source,'read'),delivered={items:1,evidence:1,sourceEvidence:1};
 const phases=()=>f.calls.filter(call=>call.skill==='memory-integration').map(call=>call.phase);
 assert.deepEqual(f.wire,[delivered,delivered]);assert.equal((await f.view()).error,undefined);assert.equal((await f.view()).active,undefined);assert.ok((await f.view()).cursor>f.before.cursor);assert.equal((await f.view()).pendingChanges,0);
 assert.deepEqual(phases(),['extract','review'],'a genuine read followed by no useful relation stays a valid reviewed zero result');assert.equal((await f.receipts()).length,1);assert.equal((await f.receipts())[0].memoryIds.length,1);assert.equal((await f.receipts())[0].evidenceIds.length,1);
 await f.restart();await f.node.lifecycle.tick();assert.deepEqual(phases(),['extract','review'],'success does not replay the old paid window after restart');assert.deepEqual(f.wire,[delivered,delivered]);assert.equal((await f.receipts())[0].memoryIds.length,1);
});
test('late recording backup preserves automatic integration for a retained transcript anchor',async t=>{
 const f=await fixture(t,'feishu','late-audio');
 assert.equal((await f.view()).error,undefined);assert.equal((await f.view()).active,undefined);assert.ok((await f.view()).cursor>f.before.cursor);
 assert.deepEqual(f.calls.filter(call=>call.skill==='memory-integration').map(call=>call.phase),['extract','review']);
 const delivered={items:1,evidence:1,sourceEvidence:1};assert.deepEqual(f.wire,[delivered,delivered]);
 assert.equal((await f.receipts()).length,1);assert.deepEqual((await f.receipts())[0].memoryIds,f.cards.map(card=>card.id));
});
test('A1: automatic consolidation waits while the switch is off and completes once after reopening',async t=>{
 const f=await fixture(t,'feishu','deferred');
 const phases=()=>f.calls.filter(call=>call.skill==='memory-integration').map(call=>call.phase);
 assert.deepEqual(phases(),[],'closed switch admits no automatic integration model call');
 const active=(await f.view()).active!;assert.ok(active);assert.equal(active.manual,false);
 const current=(await f.node.app.inject({url:'/api/model-authorization',headers:f.headers})).json();
 const opened=await f.node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers:f.headers,payload:{revision:current.authorization.revision,operationId:randomUUID(),action:'on'}});
 assert.equal(opened.statusCode,200,opened.body);
 await f.node.store.db.run("UPDATE memory_control_state SET metadata_json=metadata_json-'retryAt'-'error'-'failures' WHERE id='mls:consolidation'");await f.node.executor.retry('lifecycle:'+active.id,true);await f.node.lifecycle.tick();
 assert.deepEqual(phases(),['extract','review'],'opening backfills one automatic consolidation with one independent review');
 assert.equal((await f.view()).active,undefined);assert.equal((await f.view()).error,undefined);assert.ok((await f.view()).cursor>f.before.cursor);
 assert.equal((await f.receipts()).length,1);assert.deepEqual((await f.receipts())[0].memoryIds,f.cards.map(card=>card.id));
});

for(const mode of ['skip','empty-wire'] as const)test(`${mode} cannot turn absent actual body delivery into a successful integration window`,async t=>{
 const f=await fixture(t,'feishu',mode);assert.equal((await f.view()).cursor,f.before.cursor);assert.ok((await f.view()).active);assert.equal((await f.view()).error,'memory_integration_no_delivery');assert.equal((await f.view()).manualRetryRequired,true);assert.equal((await f.receipts())[0].memoryIds.length,0);assert.equal((await f.receipts())[0].evidenceIds.length,0);
 await f.restart();await f.node.lifecycle.tick();assert.equal((await f.view()).manualRetryRequired,true);assert.equal(f.calls.filter(call=>call.skill==='memory-integration').length,1,'a host delivery gap never schedules another paid attempt automatically after restart');assert.equal((await f.receipts())[0].memoryIds.length,0);
});
test('exact proof preflight rejects an unreadable selected card before starting an integration model',async t=>{
 const f=await fixture(t,'feishu','bad-proof');assert.equal(f.calls.filter(call=>call.skill==='memory-integration').length,0);assert.equal((await f.view()).cursor,f.before.cursor);assert.equal((await f.view()).error,'memory_integration_unreadable');assert.equal((await f.view()).manualRetryRequired,true);assert.equal((await f.receipts()).length,0);
});
test('revocation after actual card disclosure blocks the next send and final consumption',async t=>{
 const f=await fixture(t,'feishu','revoke');assert.equal(f.transportDenied,true);assert.equal((await f.view()).cursor,f.before.cursor);assert.ok((await f.view()).active);assert.ok((await f.view()).error);assert.equal((await f.node.memories.list({tier:'consolidated'})).length,0);
});

test('a readable same-source Material cannot authorize an unrelated raw ancestor',async t=>{
 const f=await fixture(t,'feishu','read'),reader=f.node.featureServices.evidenceReader;
 const other=await f.node.sources.upsert(f.sourceId,{externalId:'unrelated',revision:'1',observedAt:'2026-09-20T00:00:00Z',kind:'file',layer:'original',text:'Generated unrelated raw recording export'});
 await f.node.store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [f.cards[0].id,other.id]);
 await assert.rejects(async ()=>await reader.assertMemoryReadable(f.cards),{statusCode:409});
 assert.deepEqual((await reader.memoryPageAsync({id:'memory:'+f.cards[0].id,includeStale:true,level:'detail'},false,{policy:new EvidenceExposurePolicy(),operation:'memory'})).items,[]);
});
test('a mixed direct raw proof still requires its own recording raw permission',async t=>{
 const f=await fixture(t,'feishu','read'),reader=f.node.featureServices.evidenceReader,card=await f.node.memories.get(f.cards[0].id),raw=(await f.node.memories.readEvidence([f.rawId]))[0];
 card.evidenceIds.push(raw.id);card.evidence.push({id:raw.id,deviceId:raw.deviceId,capturedAt:raw.capturedAt,receivedAt:raw.receivedAt,offset:0,length:raw.ocrText.length,quote:raw.ocrText,contentHash:memoryEvidenceFingerprint(raw)});
 await f.node.store.db.run('UPDATE memories SET json=$1 WHERE id=$2', [JSON.stringify(card),card.id]);
 await assert.rejects(async ()=>await reader.assertMemoryReadable([card]),{statusCode:409});
});
test('private ancestors revoke the entire derived Memory while exact Material bodies still exist',async t=>{
 const f=await fixture(t,'feishu','read'),reader=f.node.featureServices.evidenceReader;
 await f.node.store.db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true'::jsonb) WHERE id=$1", [f.rawId]);
 await assert.rejects(async ()=>await reader.assertMemoryReadable(f.cards),{statusCode:409});
});
test('a recording Memory read rechecks current attribution before disclosing its body',async t=>{
 const f=await fixture(t,'feishu','read'),reader=f.node.featureServices.evidenceReader;
 assert.ok(await reader.memoryAsync('memory:'+f.cards[0].id,{},false));
 const material=(await f.node.materials.list({sourceId:f.sourceId})).items[0];await f.node.materials.correctContext(material.id,material.revision,'third_party');
 assert.equal(await reader.memoryAsync('memory:'+f.cards[0].id,{},false),undefined);
});

test('an explicitly retried window replaces its one receipt and deleting its lifecycle step cascades that receipt',async t=>{
 const f=await fixture(t,'feishu','skip'),window=(await f.view()).active!;
 assert.equal((await f.receipts()).length,1);await f.node.lifecycle.retry('consolidation',window.id);await f.node.lifecycle.tick();
 assert.equal(f.calls.filter(call=>call.skill==='memory-integration').length,2);assert.equal((await f.receipts()).length,1,'attempts do not append unbounded receipt rows');
 const row=(await f.node.store.db.get("SELECT content_text AS step_id FROM memory_control_state WHERE kind='mem_int_delivery'"))!;assert.equal(row.step_id,'lifecycle:'+window.id);
 const removed=await f.node.store.db.all('DELETE FROM jobs WHERE id=$1 RETURNING id', [String(row.step_id)]);
 assert.equal(removed.length,1);
 await onExecutionJobsDeleted(f.node.store.db,removed.map(step=>String(step.id)));
 assert.equal((await f.receipts()).length,0,'receipts share the durable lifecycle step lifetime');
});
