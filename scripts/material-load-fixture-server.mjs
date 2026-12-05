/** Isolated generated server for test-material-load-ui; no live provider or personal data. */
import {readFileSync,writeFileSync,renameSync,appendFileSync,realpathSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {dirname,join,resolve,relative} from 'node:path';
import fixtureHelpers from './material-load-fixture.cjs';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../apps/server/dist/app.js';
import {Conversations} from '../apps/server/dist/conversations.js';
import {readOperationProgress} from '../apps/server/dist/operation-projection.js';
const {config,fixturePath,ready,recoveryOnly}=JSON.parse(readFileSync(process.argv[2],'utf8'));
const fixture=JSON.parse(readFileSync(fixturePath,'utf8')),interactive=fixture.profile==='interactive-400',calls=[],ticks=[];
// Provider code receives only this explicit factory. Fail closed for all outbound fetches.
const actualFetch=globalThis.fetch;
globalThis.fetch=(input,init)=>{const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw Error('Non-loopback request prohibited in generated fixture');return actualFetch(input,init);};
let node,sample,recoveryDeadline,closing=false;
async function shutdown(code){if(closing)return;closing=true;clearInterval(sample);clearTimeout(recoveryDeadline);const hard=setTimeout(()=>process.exit(code||1),3000);try{await node?.app.close();}finally{clearTimeout(hard);process.exit(code);}}
let recovery;
if(recoveryOnly){
 assert.ok(interactive,'Recovery requires frozen interactive fixture');
 assert.ok(relative(resolve('.'),resolve(config.dataDir)).startsWith('..'),'Recovery vault must be outside repository');
 assert.ok(realpathSync(config.dataDir)!==realpathSync(recoveryOnly.originalVault),'Never start the preserved original vault');
 const db=new DatabaseSync(join(config.dataDir,'mote.sqlite'),{readOnly:true});
 try{
  const rows=db.prepare('SELECT id,json FROM model_usage').all();assert.ok(rows.every(r=>JSON.parse(r.json).status==='completed'));
  const settings=JSON.parse(db.prepare('SELECT json FROM memory_lifecycle_effective').get().json);
  for(const key of ['extraction','consolidation','insights','working'])assert.equal(settings[key].enabled,key==='extraction','Recovery preserves continuous extraction and optional automation policy');
  const jobs=db.prepare('SELECT id,json FROM memory_jobs').all();assert.equal(jobs.length,1);assert.equal(jobs[0].id,recoveryOnly.jobId);assert.equal(JSON.parse(jobs[0].json).status,'waiting_for_input');
  const memories=db.prepare('SELECT id,json FROM memories').all();assert.deepEqual(Object.fromEntries(memories.map(r=>[r.id,fixtureHelpers.sha(r.json)])),recoveryOnly.memoryHashes);
  const log=join(config.dataDir,'recovery-query-attempts.jsonl');writeFileSync(log,'',{mode:0o600,flag:'wx'});
  recovery=fixtureHelpers.recoveryGuard({historicalUsageIds:rows.map(r=>r.id),expectedUsageIds:recoveryOnly.usageIds,jobId:recoveryOnly.jobId,recordAttempt:event=>appendFileSync(log,JSON.stringify(event)+'\n'),onViolation:()=>setImmediate(()=>void shutdown(1))});
 }finally{db.close();}
 recoveryDeadline=setTimeout(()=>{writeFileSync(join(config.dataDir,'recovery-deadline.json'),JSON.stringify({failed:true,reason:'120-second recovery deadline'}),{mode:0o600});void shutdown(1);},120000);
}

const configuration={
 path:join(dirname(process.argv[2]),'mote.yaml'),
 privateCredential:{token:config.token,tokenPath:config.tokenPath},
 initialDocument:{version:1,revision:0,server:{profile:'test',host:'127.0.0.1',port:0,allowedOrigins:[]},storage:{dataDir:config.dataDir,maxExportBytes:1000000},
  execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1/v1',apiKey:'',allowUnauthenticatedLocal:false},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent',traceEnabled:false}},
};
node=await buildApp(configuration,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:interactive,close:async()=>{},query:async input=>{
 if(recovery)return recovery.query();
 if(!interactive||!input.traceContext?.jobId)throw Error('Unexpected query in generated UI fixture');
 if(calls.length>=fixture.expectations.stubCallLimit)throw Error('Frozen stub call budget exceeded');
 const job=node.memoryPipeline.get(input.traceContext.jobId),batch=job.batches.find(b=>b.id===input.traceContext.batchId);
 const recipe=batch?.strategy.recipe.id;
 if(!['fixture.body-memory','fixture.transcript-memory'].includes(recipe))throw Error('Unexpected recipe');
 const visible=await reader.evidence({ids:input.evidenceIds});if(visible.length!==input.evidenceIds.length)throw Error('Fixture input unreadable');
 const evidence=node.memories.readEvidence(input.evidenceIds)[0],id=evidence.id;
 calls.push({recipe,jobId:job.id,phase:input.traceContext.phase,evidenceIds:input.evidenceIds,at:Date.now()});
 return {answer:JSON.stringify({memories:[{domain:'personal',title:'合成正文记忆',statement:'Generated body records a preference for written checklists. ['+id+']',uncertainty:'Generated fixture only.',admission:{layer:'memory',reason:'Generated explicit owner preference',scope:'Generated fixture',attribution:'user'},evidenceIds:[id],evidence:[{id,quote:evidence.ocrText.trim()}]}]}),citations:[{id,capturedAt:evidence.capturedAt,appName:evidence.appName,excerpt:''}],trace:[],runId:randomUUID()};
}})});
// Model selection is a separate provider capability from query(); keep both local and generated.
node.app.addHook('onRequest',async(req,reply)=>{if(recovery&&!recovery.allows(req.method,new URL(req.url,'http://127.0.0.1').pathname))return reply.code(403).send({error:'recovery_only_write_forbidden'});if(req.method==='GET'&&/^\/api\/model-settings\/profiles\/[^/?]+\/models$/.test(req.url))return reply.send({items:[{id:'fixture',name:'Generated fixture'}]});});
const lifecycle=node.lifecycle.settings();for(const key of ['extraction','consolidation','insights','working']){if(recovery)assert.equal(lifecycle[key].enabled,key==='extraction');else lifecycle[key].enabled=key==='extraction';}if(!recovery)await node.lifecycle.save({revision:node.configService.revision,settings:lifecycle});
let peakRss=0,controlRecord,controlState='pending';sample=setInterval(()=>peakRss=Math.max(peakRss,process.memoryUsage().rss),100);
function controlDraft(record){const c=fixture.control;return {id:c.materialId,kind:'mote.message',schemaVersion:1,title:c.title,origin:{sourceId:c.sourceId,externalId:c.externalId,deviceId:c.deviceId,firstAt:c.observedAt,lastAt:c.observedAt},members:[{id:'original',kind:'capture',ref:'capture:'+record.id}],blocks:[{id:'body',kind:'text',format:'plain',text:c.body,memberIds:['original']},...(controlState==='ready'?[{id:'transcript',kind:'text',format:'transcript',text:c.transcript,memberIds:['original']}]:[])],artifacts:[{key:'source-body',state:'ready',revision:'body-v1',blockIds:['body']},{key:'extracted-text',state:controlState,revision:controlState+'-v1',blockIds:controlState==='ready'?['transcript']:[]}],coverage:{state:controlState==='ready'?'complete':'partial'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}};}
if(interactive){
 const c=fixture.control;
 node.materialOrganizer.registry.register({id:'fixture.ui-controlled',version:'1',slot:'source-item',priority:100,exclusive:true,select:r=>r.provenance?.sourceId===c.sourceId?{sourceId:c.sourceId,externalId:c.externalId}:undefined,identity:()=>c.materialId,build:reader=>{const r=reader.sourceHead();return r?controlDraft(r):undefined;}});
 for(const [id,requires] of [['fixture.body-memory',['source-body']],['fixture.transcript-memory',['extracted-text']]])node.memoryStrategies.registerRecipe({id,version:'1',workContract:'range-evaluation@1',requires,extract:{id:'mote.selected-context-extraction',version:'1'},review:{id:'mote.personal-review',version:'5'}});
 if(recovery){const existing=node.sources.getItem(c.sourceId,c.externalId);assert.ok(existing,'Existing control head required');assert.equal(existing.text,c.body+' '+c.transcript);assert.equal(existing.revision,'1');controlRecord={id:existing.captureId};assert.equal(node.materials.get(c.materialId).artifacts.find(a=>a.key==='extracted-text').state,'pending');}
 else{node.sources.register({id:c.sourceId,name:'生成的受控处理资料',kind:'custom',deviceId:c.deviceId,platform:'import'});
 controlRecord=await node.sources.upsert(c.sourceId,{externalId:c.externalId,revision:'1',observedAt:c.observedAt,title:c.title,kind:'message',layer:'original',text:c.body+' '+c.transcript});}
 await node.materialOrganizer.tick(200);
}
const catalog=()=>node.store.db.prepare('SELECT id FROM material_heads WHERE retired=0').all().map(row=>{const m=node.materials.get(row.id);return {id:m.id,ref:m.ref,title:m.title,kind:m.kind,revision:m.revision};});
const publications=()=>node.store.db.prepare('SELECT material_id AS materialId,revision,created_at AS publishedAt FROM material_revisions ORDER BY created_at,material_id,revision').all();
const state=()=>({...(recovery?{recovery:recovery.snapshot(),historicalUsageIds:recoveryOnly.usageIds,memoryHashes:Object.fromEntries(node.store.db.prepare('SELECT id,json FROM memories').all().map(r=>[r.id,fixtureHelpers.sha(r.json)])),usageCount:Number(node.store.db.prepare('SELECT count(*) AS n FROM model_usage').get().n)}:{}),publications:publications(),count:catalog().length,catalog:catalog(),peakRss,cpuUsage:process.cpuUsage(),calls,ticks,jobs:node.memoryPipeline.list().map(job=>{const progress=readOperationProgress(node.store,'memory:'+job.id);return {...node.memoryPipeline.get(job.id),operation:progress?{state:progress.state}:undefined};}),control:interactive?{recordId:controlRecord.id,material:node.materials.get(fixture.control.materialId)}:undefined});
node.app.post('/api/fixture/configure',async()=>node.sourcePipelines.configure('generated-load',{settleSeconds:0}));
node.app.post('/api/fixture/drain',async()=>{const start=Date.now(),beforeCount=catalog().length;await node.sourcePipelines.tick(100);await node.materialOrganizer.tick(200);ticks.push({start,end:Date.now(),beforeCount,afterCount:catalog().length});return state();});
node.app.get('/api/fixture/state',async()=>state());
node.app.post('/api/fixture/transcript',async()=>{controlState='ready';const prior=node.materials.get(fixture.control.materialId);node.materials.publish(controlDraft(controlRecord),{expectedRevision:prior.revision});node.memoryPipeline.wakeInputs([fixture.control.materialId]);await node.memoryPipeline.tickInputs();return state();});
node.app.post('/api/fixture/conversation',async req=>{
 const record=fixture.records.find(r=>r.index===req.body.index&&r.long);if(!record)throw Error('Unknown generated long source');
 const material=node.materials.get(record.materialId);if(!material)throw Error('Material missing');
 const conversations=new Conversations(node.store);
 const result=conversations.append(conversations.get(conversations.main().id),{question:'合成引用对话',timeZone:'UTC'},{answer:'生成资料的完整原文有来源可查。['+material.ref+']',citations:[{id:material.ref,capturedAt:record.item.observedAt,appName:record.title,excerpt:record.item.text.slice(0,180)}],trace:[],runId:randomUUID()});
 return {materialRef:material.ref,recordId:node.store.db.prepare('SELECT capture_id FROM source_heads WHERE source_id=? AND external_id=?').get(record.sourceId,record.item.externalId)?.capture_id,conversation:result};
});
await node.app.listen({host:'127.0.0.1',port:0});writeFileSync(ready+'.tmp',JSON.stringify({url:node.app.listeningOrigin}),{mode:0o600});renameSync(ready+'.tmp',ready);
process.once('SIGTERM',()=>void shutdown(0));
