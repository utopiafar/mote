// Isolated generated operations for renderer validation. Never uses personal data/providers.
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {importJobKey} from '../apps/server/dist/unified-storage.js';
import {publishOperationChange} from '../apps/server/dist/operation-projection.js';
import {buildApp} from '../apps/server/dist/app.js';
if(process.env.MOTE_DATABASE_URL)throw Error('Generated fixtures require private managed PostgreSQL');
const path=process.argv[2];if(!path)throw Error('Private connection output path required');
const directory=await mkdtemp(join(tmpdir(),'mote-operation-fixture-')),token=randomBytes(32).toString('hex');
const {app,executor,store,sources,materials,materialMemoryWork,diagnostics}=await buildApp({path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'unused'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:16*1024*1024},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Fixture does not run models');},close:async()=>{}}});
executor.register({kind:'fixture',pool:'fixture',concurrency:()=>2,validate:()=>true,execute:async()=>null,commit:()=>{}});
let latest;
for(let i=0;i<400;i++)latest=await executor.enqueue('file:generated-'+i,'fixture',{capturedAt:new Date(Date.UTC(2024,0,1+i)).toISOString()},{initial:{state:i===399?'blocked':'succeeded',attempts:0,availableAt:0,error:i===399?'provider_not_configured':undefined}});
if(process.argv.includes('--activity')){
 const {randomUUID}=await import('node:crypto'),{materialId}=await import('../apps/server/dist/materials.js');
 const at=new Date().toISOString();await sources.register({id:'generated-activity-diaries',name:'合成日记',kind:'custom',deviceId:'fixture-diaries',platform:'import'});
 const pins=[],inputKeys=[],inputScopes=[];
 for(let index=0;index<4;index++){
  const capture=await sources.upsert('generated-activity-diaries',{externalId:'diary-'+index,revision:'1',observedAt:at,kind:'file',layer:'original',text:'Generated diary evidence '+index+'; this is a synthetic fixture.'});
  const published=await materials.publish({id:materialId('generated-activity-diaries','diary-'+index),kind:'mote.file',schemaVersion:1,title:'合成日记 '+(index+1),origin:{sourceId:'generated-activity-diaries',externalId:'diary-'+index},members:[{id:'original',kind:'capture',ref:'capture:'+capture.id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated diary evidence '+index+'; this is a synthetic fixture.',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  await store.db.run('UPDATE memory_input_authorizations SET authorized=true WHERE source_id=$1 AND input_key=$2',['generated-activity-diaries',capture.id]);inputKeys.push(capture.id);
  inputScopes.push((await materialMemoryWork.inputs.list('generated-activity-diaries',capture.id)).find(grant=>grant.authorized).scope);
  pins.push(await materials.input(published.ref,['body']));
 }
 const jobId='generated-activity-memory',job={id:jobId,createdAt:at,updatedAt:at,status:'running',evidenceIds:pins.slice(0,3).flatMap(pin=>pin.evidenceIds),materialInputs:pins.slice(0,3),materialRefs:{},memoryIds:[],automaticGrants:pins.slice(0,3).map((_,index)=>({sourceId:'generated-activity-diaries',inputKey:inputKeys[index],scope:inputScopes[index]})),workPackage:{id:'generated-history',goal:'核对合成日记中的经历',instruction:'Generated fixture only',inputs:pins.slice(0,3).map((pin,index)=>({materialId:pin.materialId,ref:'generated-'+index,sourceId:'generated-activity-diaries',inputKey:inputKeys[index],scope:inputScopes[index],contextTime:at,fingerprint:pin.fingerprint}))}};
 await store.db.transaction(async tx=>{
  await tx.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)',[jobId,at,job]);
  if(!await materialMemoryWork.inputs.claimMany(job.automaticGrants,jobId))throw Error('Generated fixture input grants are unavailable');

 for(let index=0;index<2;index++){const selected=index===0?pins.slice(0,1):pins.slice(1,3),batch={id:'generated-activity-branch-'+index,index,status:index===0?'completed':'running',evidenceRanges:selected.flatMap(pin=>pin.evidenceIds.map(id=>({id,offset:0,length:50}))),memoryIds:[],coverage:selected.flatMap(pin=>pin.evidenceIds.map(id=>({id,key:id,offset:0,length:50,fingerprint:pin.fingerprint,state:index===0?'no_candidates':'pending',memoryIds:[]})))};await tx.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)',[batch.id,jobId,index,batch]);}
 });
 const importId='generated-activity-import',importJob={id:importId,name:'合成资料包',sourceId:'generated-activity-diaries',status:'importing',processingStatus:'saving',createdAt:at,updatedAt:at,progress:{total:5,processed:2,imported:2,duplicates:0},captureIds:[],files:[],archive:{files:1,bytes:100,expandedFiles:1}};await store.db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3)',[importJobKey(importId),JSON.stringify(importJob),at]);await executor.enqueue('import:'+importId,'fixture',{}, {initial:{state:'waiting',attempts:0,availableAt:Number.MAX_SAFE_INTEGER}});
 const queryId='generated-activity-query';await store.db.run('INSERT INTO query_runs(id,request_hash,json) VALUES($1,$2,$3)',[queryId,'generated',{id:queryId,status:'running',createdAt:at,updatedAt:at,events:[{stage:'tool',tool:'search_context',phase:'completed',count:7,at},{stage:'validating',at}]}]);await executor.enqueue('query:'+queryId,'fixture',{}, {initial:{state:'waiting',attempts:0,availableAt:Number.MAX_SAFE_INTEGER}});
 // Retain a generated run through the host's normal diagnostics, without invoking a model.
 await diagnostics.configure({enabled:true,debug:false,traceEnabled:true,level:'info'});
 diagnostics.agentTrace({runId:queryId,type:'context.assembled',payload:{prompt:JSON.stringify({
  request:'Generated inspector question',untrustedMemoryLeads:[{id:randomUUID(),title:'Generated memory',statement:'Generated delivered context'}],
 })}});
 diagnostics.agentTrace({runId:queryId,type:'tool.completed',tool:'evidence',status:'succeeded',
  payload:{result:{data:{items:[{id:inputKeys[0],ocrText:'Generated diary evidence 0'}]}}}});
 diagnostics.agentTrace({runId:queryId,type:'model.completed',payload:{response:'Generated candidate'}});
 diagnostics.agentTrace({runId:queryId,type:'run.completed',status:'succeeded',payload:{citations:[inputKeys[0]]}});
 app.post('/api/fixture/activity-complete',async()=>{
  const coverage=pins.slice(1,3).flatMap(pin=>pin.evidenceIds.map(id=>({id,key:id,offset:0,length:50,fingerprint:pin.fingerprint,state:'no_candidates',memoryIds:[]})));
  await store.db.transaction(async tx=>{
   await tx.run(`UPDATE memory_batches SET json=json||jsonb_build_object('status','completed','coverage',$1::jsonb) WHERE id=$2`,[JSON.stringify(coverage),'generated-activity-branch-1']);
   await tx.run(`UPDATE memory_jobs SET json=json||'{"status":"completed"}'::jsonb WHERE id=$1`,[jobId]);
   await publishOperationChange(store,'memory:'+jobId);
  });
  return {ok:true};
 });
}
app.post('/api/fixture/advance',async()=>{await executor.retry(latest);await executor.drain([latest]);return {ok:true};});
await app.listen({host:'127.0.0.1',port:0});await writeFile(path,JSON.stringify({url:app.listeningOrigin,token}),{mode:0o600,flag:'wx'});
let closing=false;async function close(){if(closing)return;closing=true;await app.close();await rm(directory,{recursive:true,force:true});await rm(path,{force:true});process.exit(0);}
process.once('SIGTERM',close);process.once('SIGINT',close);
