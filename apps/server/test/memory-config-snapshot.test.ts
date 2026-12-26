import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryPipeline} from './fixtures/memory-result.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {modelConfiguration} from '../src/model-configuration.js';
import {deploymentModelSettingsSchema} from '../src/model-settings.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
const empty=()=>({answer:'{"memories":[]}',citations:[],trace:[],runId:'generated-config-run'});
const snapshot=(fingerprint='one',revision=1)=>({owner:'models' as const,fingerprint,revision,profileId:'generated-profile',provider:'generated',model:'generated-model'});
async function fixture(t:any){
 const dir=mkdtempSync(join(tmpdir(),'mote-memory-config-')),store=await openTestStore(dir),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);
 await sources.register({id:'generated',name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
 const a=await publishMemorySource(sources,'generated',{externalId:'long',revision:'1',observedAt:'2024-01-01T00:00:00Z',title:'Generated note',kind:'file',layer:'original',text:'文'.repeat(600)});
 const close=async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});};return {close,store,memories,admission:materialAdmission,id:a.id};
}
for(const changed of [false,true])test(`Memory configuration ${changed?'blocks changed extraction before review and rebases only on retry':'ignores an unrelated saved revision'}`,async t=>{
 const f=await fixture(t);let config=snapshot(),calls=0,reviews=0;
 const pipeline=fixtureMemoryPipeline({...f,batchCharacters:256,models:{model:()=>config.model,configured:()=>true,configuration:()=>config},phases:{query:async()=>{calls++;if(calls===1)config=snapshot(changed?'two':'one',2);return empty();},review:async(_input,result)=>{reviews++;return result;}}} as ConstructorParameters<typeof MemoryPipeline>[0]);t.after(async()=>{await pipeline.close();await f.close();});
 const job=await pipeline.create({evidenceIds:[f.id]}),first=await pipeline.run(job.id);
 if(changed){assert.equal(first.status,'waiting_for_model');assert.equal(first.errorCode,'configuration_changed');assert.equal(first.completedBatches,0);assert.equal(reviews,0);assert.equal(calls,1);assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);assert.equal((await pipeline.retry(job.id)).status,'completed');assert.equal(calls,4);}
 else {assert.equal(first.status,'completed');assert.equal(calls,3);}
 const done=await pipeline.get(job.id);assert.equal(reviews,3);assert.ok(done.batches.every(b=>(b as any).configuration.fingerprint===(changed?'two':'one')));
});

test('Memory recovery preserves configuration and completed checkpoints until explicit rebase',async t=>{
 const f=await fixture(t);let config=snapshot(),available=true,missing=false,calls=0;
 const options={...f,batchCharacters:256,models:{model:()=>config.model,configured:()=>available,configuration:()=>{if(missing)throw Error('Generated missing profile');return config;}},phases:{query:async()=>{calls++;if(calls===1)available=false;return empty();}}};
 let pipeline=fixtureMemoryPipeline(options);const job=await pipeline.create({evidenceIds:[f.id]});assert.equal((await pipeline.run(job.id)).completedBatches,1);await pipeline.close();
 config=snapshot('two',2);available=true;pipeline=fixtureMemoryPipeline(options);t.after(async()=>{await pipeline.close();await f.close();});
 const blocked=await pipeline.run(job.id);assert.equal(blocked.status,'waiting_for_model');assert.equal(blocked.errorCode,'configuration_changed');assert.equal(calls,1);
 assert.equal(await pipeline.configurationStillChanged(job.id),true);missing=true;assert.equal(await pipeline.configurationStillChanged(job.id),true,'a missing pinned profile is not a restored configuration');missing=false;
 config=snapshot('one',3);assert.equal(await pipeline.configurationStillChanged(job.id),false);config=snapshot('two',2);
 const done=await pipeline.retry(job.id);assert.equal(done.status,'completed');assert.equal(calls,3);assert.equal((done.batches[0] as any).configuration.fingerprint,'one');assert.equal((done.batches[1] as any).configuration.fingerprint,'two');
});


test('model receipts exclude credentials, transport headers and timeouts while tracking semantic model changes',()=>{
 const settings=deploymentModelSettingsSchema.parse({model:'generated-model',apiKey:'generated-secret',headers:{first:'one',second:'two'}});
 const first=modelConfiguration('fixture',settings,1),same=modelConfiguration('fixture',{...settings,headers:{second:'two',first:'one'}},2);
 assert.equal(first.fingerprint,same.fingerprint);assert.notEqual(first.revision,same.revision);assert.ok(!JSON.stringify(first).includes('generated-secret'));
 assert.equal(first.fingerprint,modelConfiguration('fixture',{...settings,apiKey:'replacement'},1).fingerprint,'rotating API key must not invalidate in-flight model work');
 assert.equal(first.fingerprint,modelConfiguration('fixture',{...settings,headers:{x:'custom'},extraBody:{trace:1},modelRequestTimeoutMs:90000,agentTimeoutMs:600000},1).fingerprint,'transport headers and timeouts do not change semantic fingerprint');
 assert.notEqual(first.fingerprint,modelConfiguration('fixture',{...settings,model:'another-model'},1).fingerprint);
});

test('a configuration change during Memory review cannot save candidates or checkpoints',async t=>{
 const f=await fixture(t);let config=snapshot(),reviews=0;
 const pipeline=fixtureMemoryPipeline({...f,models:{model:()=>config.model,configuration:()=>config,configured:()=>true},phases:{query:async()=>empty(),review:async()=>{reviews++;config=snapshot('changed',2);return empty();}}});t.after(async()=>{await pipeline.close();await f.close();});
 const job=await pipeline.create({evidenceIds:[f.id]}),done=await pipeline.run(job.id);assert.equal(done.status,'waiting_for_model');assert.equal(done.errorCode,'configuration_changed');assert.equal(reviews,1);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);assert.equal(done.memoryIds.length,0);
});

test('a job-wide configuration_changed blocker immediately blocks all waiting sibling batches and resumes cleanly on retry',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-memory-config-bulk-')),store=await openTestStore(dir),sources=new SourceStore(store),{memories,admission:materialAdmission}=memorySource(sources);

 await sources.register({id:'generated',name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
 const a=await publishMemorySource(sources,'generated',{externalId:'many-batches',revision:'1',observedAt:'2024-01-01T00:00:00Z',title:'Generated long note',kind:'file',layer:'original',text:'文'.repeat(6400)});
 let config=snapshot('v1',1),available=true,calls=0;
 const options={store,memories,admission:materialAdmission,batchCharacters:256,models:{model:()=>config.model,configuration:()=>config,configured:()=>available},phases:{query:async()=>{calls++;if(calls===1)available=false;return empty();}}};
 let pipeline=fixtureMemoryPipeline(options);
 const job=await pipeline.create({evidenceIds:[a.id]});
 assert.equal(job.totalBatches,25);
 const firstPause=await pipeline.run(job.id);
 assert.equal(firstPause.completedBatches,1);
 assert.equal(calls,1);
 await pipeline.close();
 // Reopen under a changed model configuration: the first pending batch's admit()
 // must block all 24 remaining waiting sibling steps together in one pass.
 config=snapshot('v2',2);available=true;
 pipeline=fixtureMemoryPipeline(options);
 t.after(async()=>{await pipeline.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 const paused=await pipeline.run(job.id);
 assert.equal(paused.status,'waiting_for_model');
 assert.equal(paused.errorCode,'configuration_changed');
 assert.equal(paused.completedBatches,1);
 assert.equal(calls,1);
 const blockedSteps=Number((await store.db.get("SELECT count(*) n FROM jobs WHERE operation_id=$1 AND kind='memory.batch' AND state='blocked' AND error='configuration_changed'", ['memory:'+job.id]) as {n:number}).n);
 assert.equal(blockedSteps,24,'all remaining waiting sibling steps must be blocked together');
 const waitingSteps=Number((await store.db.get("SELECT count(*) n FROM jobs WHERE operation_id=$1 AND kind='memory.batch' AND state='waiting'", ['memory:'+job.id]) as {n:number}).n);
 assert.equal(waitingSteps,0);
 // Repeated run() calls while configuration_changed persists must short-circuit without retrying blocked steps.
 const rerunStart=performance.now();
 const rerun=await pipeline.run(job.id);
 assert.equal(rerun.status,'waiting_for_model');
 assert.equal(rerun.errorCode,'configuration_changed');
 assert.ok(performance.now()-rerunStart<500);
 assert.equal(Number((await store.db.get("SELECT count(*) n FROM jobs WHERE operation_id=$1 AND kind='memory.batch' AND state='blocked' AND error='configuration_changed'", ['memory:'+job.id]) as {n:number}).n),24);
 const completed=await pipeline.retry(job.id);
 assert.equal(completed.status,'completed');
 assert.equal(completed.completedBatches,25);
 assert.equal(calls,25);
});
