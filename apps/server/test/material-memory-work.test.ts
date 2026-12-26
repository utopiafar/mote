import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';
import {MaterialMemoryWork,type MaterialMemoryRunner} from '../src/material-memory-work.js';

async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-material-memory-')),store=await openTestStore(directory),materials=new MaterialStore(store);
  let now=1000;const work=new MaterialMemoryWork(store,materials,()=>now);
  await new SourceStore(store).register({id:'generated-source',name:'Generated',kind:'custom',deviceId:'fixture',platform:'import'});
  const receive=async (inputKey:string,automatic=true)=>{await store.db.transaction(async()=>{await work.inputs.receive({sourceId:'generated-source',inputKey},automatic);});};
  t.after(async()=>{await idle(work);work.dispose();await store.close();rmSync(directory,{recursive:true,force:true});});
  const draft=(text='Generated material body',artifacts:MaterialDraft['artifacts']=[{key:'source-body',state:'ready'},{key:'extracted-text',state:'pending'}],anchor=true):MaterialDraft=>({
    id:materialId('generated-source','generated-item'),kind:'mote.file',schemaVersion:1,title:'Generated file',
    origin:{sourceId:'generated-source',externalId:'generated-item'},
    blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:['original']}],
    members:[{id:'original',kind:anchor?'archive':'capture',ref:anchor?'archive:generated':'capture:00000000-0000-4000-8000-000000000000'}],
    coverage:{state:'partial',reason:'processing_pending'},artifacts,
    fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'},
  });
  return {store,materials,work,draft,receive,advance:(ms:number)=>{now+=ms;}};
}

// A launch now crosses several PostgreSQL awaits before entering the
// generated runner. A single turn of the event loop is not a completion fence.
async function idle(work:MaterialMemoryWork){
  const deadline=Date.now()+5000;
  while(work['active'].size){
    assert.ok(Date.now()<deadline,'generated material jobs did not settle');
    await new Promise(resolve=>setTimeout(resolve,5));
  }
}

function fakeRunner(){
  const jobs=new Map<string,{id:string;status:string;errorCode?:string}>(),byOrigin=new Map<string,string>(),created:string[]=[],ran:string[]=[],cancelled:string[]=[];
  const runner:MaterialMemoryRunner={
    create:({originKey})=>{let id=byOrigin.get(originKey);if(!id){id=`memory-${byOrigin.size+1}`;byOrigin.set(originKey,id);jobs.set(id,{id,status:'queued'});created.push(originKey);}return {id};},
    state:id=>{const job=jobs.get(id);if(!job)throw Error('Missing memory job');return job;},
    run:async id=>{ran.push(id);},
    cancel:id=>{cancelled.push(id);const job=jobs.get(id);if(job)job.status='cancelled';},
  };
  return {runner,jobs,created,ran,cancelled};
}

for(const planned of [false,true])test(`an oversized ${planned?'planned':'legacy'} Memory input stays available without retrying its unchanged selection`,async t=>{
  const {store,materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner();
  const material=await materials.publish(draft());await receive('large-original');await work.observe(material.id,['source-body'],{inputKey:'large-original',change:'source'});
  let attempts=0;
  const runner={...fake.runner,create:async (input:Parameters<MaterialMemoryRunner['create']>[0])=>{
    if(++attempts===1)throw new StoreError('Generated input exceeds the per-job limit',413);
    return await fake.runner.create(input);
  }};
  const drain=async ()=>planned?work.drainBounded(runner,true):await work.drain(runner,true);
  await drain();
  advance(120000);await drain();
  assert.equal(attempts,1,'unchanged oversized input must not repeat a failed enqueue');
  const row=(await store.db.get("SELECT (metadata_json#>>'{job_id}') AS job_id,(metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE kind='material_memory_request'"))!;
  assert.equal(row.error,'memory_input_too_large');assert.equal(row.job_id,null);
  assert.equal(await work.inputs.available('generated-source','large-original'),true);
  await materials.publish(draft('Generated rebuilt selection'),{expectedRevision:material.revision});
  await work.observe(material.id,['source-body'],{inputKey:'large-original',change:'rebuild'});
  assert.equal(await drain(),1,'a changed selection can still use the original available grant');
  assert.equal(attempts,2);
});

for(const bounded of [false,true])test(`a changed model configuration parks ${bounded?'bounded':'legacy'} Memory work until an explicit retry`,async t=>{
  const {store,materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner(),material=await materials.publish(draft());await receive('raw');await work.observe(material.id,['source-body'],{inputKey:'raw',change:'source'});
  let fullReads=0,unavailable=false;const runner={...fake.runner,state:async (id:string)=>{fullReads++;return await fake.runner.state(id);},configurationStillChanged:(id:string)=>{if(unavailable)throw Error('Generated unavailable configuration');return fake.jobs.get(id)?.status==='waiting_for_model'&&fake.jobs.get(id)?.errorCode==='configuration_changed';}};
  const drain=async (queue:MaterialMemoryWork)=>bounded?queue.drainBounded(runner,true):await queue.drain(runner,true);
  await drain(work);await idle(work);const job=fake.jobs.get('memory-1')!;job.status='waiting_for_model';job.errorCode='configuration_changed';fake.ran.length=0;advance(6000);
  await drain(work);await idle(work);assert.deepEqual(fake.ran,[],'a configuration mismatch must not restart automatically');
  const row=(await store.db.get("SELECT CAST((metadata_json#>>'{ready_at}') AS BIGINT) AS ready_at,(metadata_json#>>'{error}') AS error,(metadata_json#>>'{job_id}') AS job_id FROM pipeline_work_queue WHERE kind='material_memory_request'"))!;assert.equal(row.ready_at,Number.MAX_SAFE_INTEGER);assert.equal(row.error,'memory_job_configuration_changed');
  const afterPark=fullReads,recovered=new MaterialMemoryWork(store,materials,()=>20000);for(let i=0;i<3;i++)await drain(recovered);unavailable=true;await drain(recovered);unavailable=false;await idle(recovered);assert.deepEqual(fake.ran,[]);assert.equal(fullReads,afterPark,'parked or unavailable work must not repeatedly load the full Memory job');
  job.status='queued';delete job.errorCode;await drain(recovered);await idle(recovered);assert.deepEqual(fake.ran,['memory-1']);assert.equal(fake.created.length,1);assert.equal((await store.db.get('SELECT job_id FROM memory_input_authorizations'))!.job_id,'memory-1');
});

for(const bounded of [false,true])test(`restoring the original model configuration wakes parked ${bounded?'bounded':'legacy'} Memory work`,async t=>{
  const {materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner(),material=await materials.publish(draft());await receive('raw');await work.observe(material.id,['source-body'],{inputKey:'raw',change:'source'});
  let changed=true;const runner={...fake.runner,configurationStillChanged:()=>changed},drain=async ()=>bounded?work.drainBounded(runner,true):await work.drain(runner,true);
  await drain();await idle(work);const job=fake.jobs.get('memory-1')!;job.status='waiting_for_model';job.errorCode='configuration_changed';fake.ran.length=0;advance(6000);await drain();await idle(work);assert.deepEqual(fake.ran,[]);
  changed=false;await drain();await idle(work);assert.deepEqual(fake.ran,['memory-1']);assert.equal(fake.created.length,1);
});

for(const bounded of [false,true])for(const prior of ['paused','failed'])test(`explicitly resumed ${prior} product rejoins the ${bounded?'bounded':'legacy'} queue after restart without renewing a grant`,async t=>{
  const {store,materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner(),material=await materials.publish(draft());await receive('raw');await work.observe(material.id,['source-body'],{inputKey:'raw',change:'source'});
  const drain=async (queue:MaterialMemoryWork,enabled=true)=>bounded?queue.drainBounded(fake.runner,enabled):await queue.drain(fake.runner,enabled);
  await drain(work);await idle(work);fake.jobs.get('memory-1')!.status=prior;advance(6000);await drain(work);
  assert.equal((await store.db.get("SELECT CAST((metadata_json#>>'{ready_at}') AS BIGINT) AS ready_at FROM pipeline_work_queue WHERE kind='material_memory_request'"))!.ready_at,Number.MAX_SAFE_INTEGER);
  fake.ran.length=0;
  const recovered=new MaterialMemoryWork(store,materials,()=>7000);
  await drain(recovered);await idle(recovered);assert.deepEqual(fake.ran,[],'terminal failures and pauses do not automatically retry');
  fake.jobs.get('memory-1')!.status='queued';
  await drain(recovered,false);await idle(recovered);assert.deepEqual(fake.ran,[],'disabled scheduling cannot launch an explicit resume');
  await drain(recovered);await idle(recovered);assert.deepEqual(fake.ran,['memory-1']);assert.equal(fake.created.length,1);
  const row=(await store.db.get("SELECT CAST((metadata_json#>>'{ready_at}') AS BIGINT) AS ready_at,(metadata_json#>>'{error}') AS error,(metadata_json#>>'{job_id}') AS job_id FROM pipeline_work_queue WHERE kind='material_memory_request'"))!;
  assert.equal(row.job_id,'memory-1');assert.equal(row.error,null);assert.ok(Number(row.ready_at)<Number.MAX_SAFE_INTEGER);
  assert.equal((await store.db.get('SELECT job_id FROM memory_input_authorizations'))!.job_id,'memory-1','the existing claim is preserved');
});

test('dormant queue rotation skips a full page of paused products and preserves a revoked resumed grant',async t=>{
  const {store,materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner();
  for(let n=0;n<12;n++){const externalId='item-'+String(n).padStart(2,'0'),material=await materials.publish({...draft(),id:materialId('generated-source',externalId),origin:{sourceId:'generated-source',externalId}});await receive(externalId);await work.observe(material.id,['source-body'],{inputKey:externalId,change:'source'});}
  await work.drain(fake.runner,true,100);await idle(work);for(const job of fake.jobs.values())job.status='paused';advance(6000);await work.drain(fake.runner,true,100);fake.ran.length=0;
  const rows=await store.db.all("SELECT item_id AS material_id,revision AS scope,(metadata_json#>>'{job_id}') AS job_id FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY item_id,revision"),last=rows.at(-1)!;fake.jobs.get(String(last.job_id))!.status='queued';
  const recovered=new MaterialMemoryWork(store,materials,()=>7000);await recovered.drain(fake.runner,true,10);await idle(recovered);assert.deepEqual(fake.ran,[]);await recovered.drain(fake.runner,true,10);await idle(recovered);assert.deepEqual(fake.ran,[last.job_id]);
  const revoked=rows[0];fake.jobs.get(String(revoked.job_id))!.status='queued';await store.db.run('UPDATE memory_input_authorizations SET authorized=false WHERE job_id=$1', [revoked.job_id]);
  await recovered.drain(fake.runner,true,10);await idle(recovered);assert.equal(fake.ran.includes(String(revoked.job_id)),false);
  await recovered.drain(fake.runner,false,10);assert.ok(fake.cancelled.includes(String(revoked.job_id)));
  assert.equal(fake.created.length,12);
});

test('bounded packages atomically consume independent receipts and preserve cross-source identities',async t=>{
  const {store,materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const one=await materials.publish(draft('Generated first diary'));await receive('first-raw');await work.observe(one.id,['source-body'],{inputKey:'first-raw',change:'source'});
  await new SourceStore(store).register({id:'generated-other',name:'Other generated source',kind:'custom',deviceId:'other-fixture',platform:'import'});
  const two=await materials.publish({...draft('Generated second diary'),id:materialId('generated-other','second'),origin:{sourceId:'generated-other',externalId:'second'}});await store.db.transaction(async()=>{await work.inputs.receive({sourceId:'generated-other',inputKey:'second-raw'});});await work.observe(two.id,['source-body'],{inputKey:'second-raw',change:'source'});
  let created:Parameters<MaterialMemoryRunner['create']>[0]|undefined;const runner={...fake.runner,create:async (input:Parameters<MaterialMemoryRunner['create']>[0])=>{created=input;return await fake.runner.create(input);}};
  assert.equal(await work.drainBounded(runner,true),1);
  assert.equal(created?.automaticGrants?.length,2);assert.equal(created?.workPackage?.inputs?.length,2);assert.deepEqual(created?.workPackage?.inputs?.map(input=>input.inputKey).sort(),['first-raw','second-raw']);
  assert.equal((await store.db.get('SELECT count(DISTINCT job_id) n FROM memory_input_authorizations WHERE job_id IS NOT NULL'))!.n,1);
  assert.equal(await work.authorized({id:'memory-1',automaticGrants:created!.automaticGrants}),true);
  await work.observe(two.id,['source-body'],{inputKey:'second-raw',change:'rebuild',automatic:false});
  assert.equal(await work.authorized({id:'memory-1',automaticGrants:created!.automaticGrants}),false,'one revoked receipt cannot retain a package grant');
  await work.drain(fake.runner,false);assert.deepEqual(fake.cancelled,['memory-1']);
});

test('a revoked candidate leaves its receipt unconsumed and catalog metadata never exposes unseen content',async t=>{
  const {store,materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const material=await materials.publish(draft());await receive('fresh');await work.observe(material.id,['source-body'],{inputKey:'fresh',change:'source'});
  assert.ok(!JSON.stringify(await work.catalog()).includes('Generated material body'));
  assert.equal(await work.drainBounded(fake.runner,true,64,()=>true,async ()=>{await work.observe(material.id,['source-body'],{inputKey:'fresh',change:'rebuild',automatic:false});return true;}),0);
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE job_id IS NOT NULL'))!.n,0);assert.equal(fake.created.length,0);
});

test('recovering a planned backlog leaves a turn between jobs and stops on disposal',async t=>{
  const {store,materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner();
  for(const externalId of ['generated-first','generated-second']){
    const material=await materials.publish({...draft(),id:materialId('generated-source',externalId),origin:{sourceId:'generated-source',externalId}});
    await receive(externalId);await work.observe(material.id,['source-body'],{inputKey:externalId,change:'source'});
  }
  assert.equal(await work.drain(fake.runner,true),2);await idle(work);
  fake.ran.length=0;advance(6000);
  const first=Promise.withResolvers<void>();
  const recovering=work.drainBounded({...fake.runner,run:async id=>{
    await fake.runner.run(id);first.resolve();
  }},true);
  await first.promise;
  assert.equal(fake.ran.length,1,'only the first stored job can open in the current turn');
  work.dispose();await recovering;await idle(work);
  assert.equal(fake.ran.length,1);
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE job_id IS NOT NULL'))?.n,2);
});

test('a failed member claim does not consume the successful prefix of a package',async t=>{
  const {store,work,receive}=await fixture(t);await receive('one');await receive('two',false);
  await store.db.transaction(async()=>{assert.equal(await work.inputs.claimMany([{sourceId:'generated-source',inputKey:'one',scope:'memory.default'},{sourceId:'generated-source',inputKey:'two',scope:'memory.default'}],'package'),false);});
  assert.equal(await work.inputs.available('generated-source','one'),true);assert.equal((await store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE job_id IS NOT NULL'))!.n,0);
});

test('bounded planning catalogs interleave sources before a large older backlog can hide a newer source',async t=>{
  const {store,materials,work,draft,receive,advance}=await fixture(t);
  for(let index=0;index<20;index++){
    const externalId='generated-backlog-'+index,material=await materials.publish({...draft('Generated older diary '+index),id:materialId('generated-source',externalId),origin:{sourceId:'generated-source',externalId}});
    await receive('older-'+index);await work.observe(material.id,['source-body'],{inputKey:'older-'+index,change:'source'});
  }
  advance(1000);
  await new SourceStore(store).register({id:'generated-later-source',name:'Later generated source',kind:'custom',deviceId:'fixture-later',platform:'import'});
  const externalId='generated-later-diary',later=await materials.publish({...draft('Generated later source diary'),id:materialId('generated-later-source',externalId),origin:{sourceId:'generated-later-source',externalId}});
  await store.db.transaction(async()=>{await work.inputs.receive({sourceId:'generated-later-source',inputKey:'later'});});await work.observe(later.id,['source-body'],{inputKey:'later',change:'source'});
  const catalog=await work.catalog(8);
  assert.equal(catalog.length,8);
  assert.equal(catalog[1].sourceId,'generated-later-source','the first pending member of each source precedes a second member');
  assert.equal(new Set(catalog.map(member=>member.key)).size,8);
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE job_id IS NOT NULL'))!.n,0,'catalog fairness cannot consume grants');
});

test('raw input grant survives initial processing, but completed input cannot be replayed by a derived revision',async t=>{
  const {materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const first=await materials.publish(draft('',[{key:'source-body',state:'pending'}]));
  await receive('raw-1');await work.observe(first.id,['source-body'],{inputKey:'raw-1',change:'source'});
  assert.equal(await work.drain(fake.runner,true),0);
  const processed=await materials.publish(draft('Generated first extraction'),{expectedRevision:first.revision});
  await work.observe(processed.id,['source-body'],{inputKey:'raw-1',change:'rebuild'});
  assert.equal(await work.drain(fake.runner,true),1);
  await idle(work);
  fake.jobs.get('memory-1')!.status='completed';
  const rebuilt=await materials.publish(draft('Generated replacement processing'),{expectedRevision:processed.revision});
  await work.observe(rebuilt.id,['source-body'],{inputKey:'raw-1',change:'rebuild'});
  assert.equal(await work.readyForMemory(rebuilt.ref),true,'explicit owner requests may use current evidence');
  assert.equal(await work.drain(fake.runner,true),0);
  assert.equal(fake.created.length,1,'processing version does not renew the paid grant');
  // A processing completion also appears in the source change journal. Its
  // unchanged raw identity must not bypass the same boundary.
  await work.observe(rebuilt.id,['source-body'],{inputKey:'raw-1',change:'source'});
  assert.equal(await work.drain(fake.runner,true),0);
  const revised=await materials.publish(draft('Generated new original'),{expectedRevision:rebuilt.revision});
  await receive('raw-2');await work.observe(revised.id,['source-body'],{inputKey:'raw-2',change:'source'});
  assert.equal(await work.drain(fake.runner,true),1);
  assert.equal(fake.created.length,2);
});

test('installation and later enabling do not grant historical work; revocation runs even while disabled',async t=>{
  const {store,materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const first=await materials.publish(draft());
  await work.observe(first.id,['source-body'],{inputKey:'old-raw',change:'rebuild'});
  assert.equal(await work.readyForMemory(first.ref),true);
  assert.equal(await work.drain(fake.runner,true),0);
  const second=await materials.publish(draft('Received while disabled'),{expectedRevision:first.revision});
  await receive('new-raw',false);await work.observe(second.id,['source-body'],{inputKey:'new-raw',change:'source',automatic:false});
  await work.observe(second.id,['source-body'],{inputKey:'new-raw',change:'rebuild',automatic:true});
  assert.equal(await work.drain(fake.runner,true),0);
  const recovered=new MaterialMemoryWork(store,materials);
  assert.equal(await recovered.drain(fake.runner,true),0,'restart does not manufacture a missing grant');
  const third=await materials.publish(draft('Fresh enabled original'),{expectedRevision:second.revision});
  await receive('fresh-raw');await recovered.observe(third.id,['source-body'],{inputKey:'fresh-raw',change:'source'});
  assert.equal(await recovered.drain(fake.runner,true),1);
  await idle(recovered);
  await recovered.observe(third.id,['source-body'],{inputKey:'fresh-raw',change:'rebuild',automatic:false});
  await recovered.drain(fake.runner,false);
  assert.deepEqual(fake.cancelled,['memory-1']);
  assert.equal(await recovered.readyForMemory(third.ref),true,'disable keeps evidence and historical artifacts');
});

test('forgetting a material removes even unscheduled authorization state and cancels its queued job',async t=>{
  const {store,materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const first=await materials.publish(draft());await receive('raw');await work.observe(first.id,['source-body'],{inputKey:'raw',change:'source'});
  await work.drain(fake.runner,true);await idle(work);
  await materials.forget(first.id);await work.drain(fake.runner,false);
  assert.deepEqual(fake.cancelled,['memory-1']);
  assert.equal((await store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request'"))!.n,0);
  const second=await materials.publish(draft());await work.observe(second.id,['source-body'],{inputKey:'history',change:'rebuild'});
  await materials.forget(second.id);
  assert.equal((await store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request'"))!.n,0);
});

test('a revoked grant cannot start a job between queue claim and asynchronous launch',async t=>{
  const {materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const material=await materials.publish(draft());await receive('raw');await work.observe(material.id,['source-body'],{inputKey:'raw',change:'source'});
  const checking=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const draining=work.drain(fake.runner,true,10,async()=>{
    if(fake.created.length){checking.resolve();await resume.promise;}
    return true;
  });
  await checking.promise;
  try{await work.observe(material.id,['source-body'],{inputKey:'raw',change:'rebuild',automatic:false});}
  finally{resume.resolve();}
  assert.equal(await draining,1);
  await idle(work);
  assert.deepEqual(fake.ran,[]);
  await work.drain(fake.runner,false);assert.deepEqual(fake.cancelled,['memory-1']);
});

test('named ready artifact admits partial material; pending, failed, missing, default material and absent anchor do not',async t=>{
  const {store,materials,work,draft}=await fixture(t);
  const material=await materials.publish(draft());
  await work.observe(material.id,['source-body'],{inputKey:material.revision,change:'source'});assert.equal(await work.readyForMemory(material.ref),true);
  assert.equal((await materials.get(material.ref))?.coverage.state,'partial');
  await work.observe(material.id,['extracted-text'],{inputKey:material.revision,change:'source'});assert.equal(await work.readyForMemory(material.ref),false);
  await work.observe(material.id,['missing-artifact'],{inputKey:material.revision,change:'source'});assert.equal(await work.readyForMemory(material.ref),false);
  await work.observe(material.id,['material'],{inputKey:material.revision,change:'source'});assert.equal(await work.readyForMemory(material.ref),false);
  const failed=await materials.publish(draft('Generated failed body',[{key:'source-body',state:'ready'},{key:'extracted-text',state:'failed'}]),{expectedRevision:material.revision});
  await work.observe(failed.id,['extracted-text'],{inputKey:failed.revision,change:'source'});assert.equal(await work.readyForMemory(failed.ref),false);
  // Synthetic anchors are currently built by MaterialStore for archived members.
  // Removing the anchor simulates a source-item body not yet represented as evidence.
  await store.db.run("DELETE FROM material_state WHERE kind='material_evidence' AND item_id=$1 AND revision=$2", [failed.id,failed.revision]);
  await work.observe(failed.id,['source-body'],{inputKey:failed.revision,change:'source'});assert.equal(await work.readyForMemory(failed.ref),false);
  assert.equal(await work.readyForMemory(material.ref),false);
});

test('queue resumes after restart, pins revision and cancels work after supersession or withdrawal',async t=>{
  const {store,materials,work,draft,advance,receive}=await fixture(t),fake=fakeRunner();
  const first=await materials.publish(draft('Generated version one'));
  await receive(first.revision);await work.observe(first.id,['source-body'],{inputKey:first.revision,change:'source'},100);
  assert.equal(await work.drain(fake.runner,true),0);assert.equal(fake.created.length,0);
  advance(100);assert.equal(await work.drain(fake.runner,true),1);
  await idle(work);
  assert.deepEqual(fake.created,[first.ref]);assert.deepEqual(fake.ran,['memory-1']);
  const recovered=new MaterialMemoryWork(store,materials,()=>1100);
  assert.equal(await recovered.readyForMemory(first.ref),true);
  assert.equal(await recovered.drain(fake.runner,true),1);
  await idle(recovered);
  assert.deepEqual(fake.created,[first.ref]);assert.equal(fake.ran.length,2);
  const second=await materials.publish(draft('Generated version two'),{expectedRevision:first.revision});
  await receive(second.revision);await recovered.observe(second.id,['source-body'],{inputKey:second.revision,change:'source'});
  assert.equal(await recovered.readyForMemory(first.ref),false);
  assert.equal(await recovered.readyForMemory(second.ref),true);
  assert.equal(await recovered.drain(fake.runner,true),1);
  await idle(recovered);
  assert.deepEqual(fake.cancelled,['memory-1']);assert.deepEqual(fake.created,[first.ref,second.ref]);
  await recovered.withdraw(second.id);assert.equal(await recovered.readyForMemory(second.ref),false);
  await recovered.drain(fake.runner,true);assert.deepEqual(fake.cancelled,['memory-1','memory-2']);
});

test('retired material and disabled scheduling cannot authorize memory',async t=>{
  const {materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const material=await materials.publish(draft());await receive(material.revision);await work.observe(material.id,['source-body'],{inputKey:material.revision,change:'source'});
  assert.equal(await work.drain(fake.runner,false),0);assert.equal(fake.created.length,0);
  await materials.retire(material.id,{expectedRevision:material.revision});
  assert.equal(await work.readyForMemory(material.ref),false);
  await work.drain(fake.runner,true);assert.equal(fake.created.length,0);
});

test('completed, failed and cancelled receipts do not starve new materials with a one-job drain limit',async t=>{
  const {materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const publish=async (externalId:string)=>await materials.publish({...draft(`Body for ${externalId}`),
    id:materialId('generated-source',externalId),origin:{sourceId:'generated-source',externalId}});
  const first=await publish('first');await receive(first.revision);await work.observe(first.id,['source-body'],{inputKey:first.revision,change:'source'});
  assert.equal(await work.drain(fake.runner,true,1),1);
  fake.jobs.get('memory-1')!.status='completed';
  const second=await publish('second');await receive(second.revision);await work.observe(second.id,['source-body'],{inputKey:second.revision,change:'source'});
  assert.equal(await work.drain(fake.runner,true,1),1);
  assert.deepEqual(fake.created,[first.ref,second.ref]);
  fake.jobs.get('memory-2')!.status='failed';
  const third=await publish('third');await receive(third.revision);await work.observe(third.id,['source-body'],{inputKey:third.revision,change:'source'});
  assert.equal(await work.drain(fake.runner,true,1),1);
  assert.deepEqual(fake.created,[first.ref,second.ref,third.ref]);
  fake.jobs.get('memory-3')!.status='cancelled';
  const fourth=await publish('fourth');await receive(fourth.revision);await work.observe(fourth.id,['source-body'],{inputKey:fourth.revision,change:'source'});
  assert.equal(await work.drain(fake.runner,true,1),1);
  assert.deepEqual(fake.created,[first.ref,second.ref,third.ref,fourth.ref]);
  assert.equal(await work.readyForMemory(first.ref),true);
  assert.equal(await work.readyForMemory(second.ref),true);
});

test('current scoped queue reopens without replaying completed automatic work',async t=>{
 const {store,materials,work,draft,receive}=await fixture(t),fake=fakeRunner();const first=await materials.publish(draft());await receive('input');await work.observe(first.id,['source-body'],{inputKey:'input',change:'source'});assert.equal(await work.drain(fake.runner,true),1);await idle(work);
 fake.jobs.get('memory-1')!.status='completed';const reopened=new MaterialMemoryWork(store,materials);assert.equal(await reopened.readyForMemory(first.ref),true);assert.equal(await reopened.drain(fake.runner,true),0);assert.deepEqual(fake.cancelled,[]);assert.equal(fake.created.length,1);
});

test('a removed job in the cancellation journal does not indefinitely block unrelated fresh work',async t=>{
  const {materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  const first=await materials.publish(draft());await receive('first');await work.observe(first.id,['source-body'],{inputKey:'first',change:'source'});await work.drain(fake.runner,true);
  await idle(work);await work.withdraw(first.id);fake.jobs.delete('memory-1');
  const next=await materials.publish(draft('Fresh original'),{expectedRevision:first.revision});await receive('second');await work.observe(next.id,['source-body'],{inputKey:'second',change:'source'});
  const cancel=fake.runner.cancel;fake.runner.cancel=id=>{if(!fake.jobs.has(id))throw new StoreError('Memory job not found',404);return cancel(id);};
  assert.equal(await work.drain(fake.runner,true),1);
});

test('pure attribution correction withdraws claimed and unclaimed work without renewing a raw receipt',async t=>{
  const {store,materials,work,draft,receive}=await fixture(t),fake=fakeRunner();
  let current=await materials.publish(draft());await receive('initial');await work.observe(current.id,['source-body'],{inputKey:'initial',change:'source'});
  assert.equal(await work.drain(fake.runner,true),1);await idle(work);
  const receipt=await store.db.get('SELECT * FROM memory_input_authorizations');
  const corrected=await materials.correctContext(current.id,current.revision,'third_party');
  assert.notEqual(corrected.revision,current.revision);assert.equal((await store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='material_memory_request'"))!.n,0);
  await work.drain(fake.runner,true);assert.deepEqual(fake.cancelled,['memory-1']);assert.deepEqual(await store.db.get('SELECT * FROM memory_input_authorizations'),receipt);
  await work.observe(corrected.id,['source-body'],{inputKey:'initial',change:'rebuild'});assert.equal(await work.drain(fake.runner,true),0);
  current=await materials.publish(draft('Generated new input'),{expectedRevision:corrected.revision});await receive('second');await work.observe(current.id,['source-body'],{inputKey:'second',change:'source'});
  const before=await store.db.all('SELECT * FROM memory_input_authorizations ORDER BY input_key');
  const second=await materials.correctContext(current.id,current.revision,'mixed');
  await work.observe(second.id,['source-body'],{inputKey:'second',change:'rebuild'});assert.equal(await work.drain(fake.runner,true),0);
  assert.deepEqual(await store.db.all('SELECT * FROM memory_input_authorizations ORDER BY input_key'),before,'an unclaimed receipt is not reused by correction');
  assert.equal(fake.created.length,1);
});

test('drainBounded parks owner-question waits, deduplicates runner.state in packed batches, and widens active-job polling without delaying completion',async t=>{
  const {store,materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner();
  const one=await materials.publish(draft('Generated item one'));await receive('pack-1');await work.observe(one.id,['source-body'],{inputKey:'pack-1',change:'source'});
  const two=await materials.publish({...draft('Generated item two'),id:materialId('generated-source','generated-item-2'),origin:{sourceId:'generated-source',externalId:'generated-item-2'}});await receive('pack-2');await work.observe(two.id,['source-body'],{inputKey:'pack-2',change:'source'});
  let releaseRun!:()=>void,stateReads=0;
  const launched=Promise.withResolvers<void>();
  const inflight=new Promise<void>(resolve=>{releaseRun=resolve;});
  const runner:MaterialMemoryRunner={
    ...fake.runner,
    state:async id=>{stateReads++;return await fake.runner.state(id);},
    run:async id=>{fake.ran.push(id);launched.resolve();await inflight;},
  };
  // Initial drain packs both rows into 1 job and launches it.
  assert.equal(await work.drainBounded(runner,true),1);
  await launched.promise;
  assert.deepEqual(fake.ran,['memory-1']);
  // While memory-1 is still in-flight, advancing 6s checks state ONCE for both packed rows and extends ready_at to 60s instead of re-launching every 5s.
  stateReads=0;advance(6000);
  await work.drainBounded(runner,true);
  assert.equal(stateReads,1,'packed rows sharing one job_id read runner.state once');
  assert.deepEqual(fake.ran,['memory-1'],'in-flight job is not relaunched');
  const rowsAfterActive=await store.db.all("SELECT CAST((metadata_json#>>'{ready_at}') AS BIGINT) AS ready_at FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY item_id") as {ready_at:number}[];
  assert.ok(rowsAfterActive.every(row=>row.ready_at>=60000),'in-flight rows extend ready_at to the active poll interval');
  // Transitioning to waiting_for_input (memory_owner_input_required) and settling resets ready_at immediately so the next tick parks both rows cleanly.
  fake.jobs.get('memory-1')!.status='waiting_for_input';
  fake.jobs.get('memory-1')!.errorCode='memory_owner_input_required';
  releaseRun();
  await idle(work);
  await work.drainBounded(runner,true);
  const parked=await store.db.all("SELECT CAST((metadata_json#>>'{ready_at}') AS BIGINT) AS ready_at,(metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY item_id") as {ready_at:number;error:string|null}[];
  assert.ok(parked.every(row=>row.ready_at===Number.MAX_SAFE_INTEGER&&row.error==='memory_job_memory_owner_input_required'));
  // Repeated drains while still waiting on owner input must not relaunch.
  advance(120000);await work.drainBounded(runner,true);
  assert.deepEqual(fake.ran,['memory-1']);
  // Once the owner resolves the question and the job completes, rejoinResumed clears error so it stops being scanned.
  fake.jobs.get('memory-1')!.status='completed';
  delete fake.jobs.get('memory-1')!.errorCode;
  await work.drainBounded(runner,true);
  const cleared=await store.db.all("SELECT CAST((metadata_json#>>'{ready_at}') AS BIGINT) AS ready_at,(metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY item_id") as {ready_at:number;error:string|null}[];
  assert.ok(cleared.every(row=>row.ready_at===Number.MAX_SAFE_INTEGER&&row.error===null));
});

test('drainBounded falls back to an eligible sibling row when the first member of a packed job cannot launch',async t=>{
  const {materials,work,draft,receive,advance}=await fixture(t),fake=fakeRunner();
  const one=await materials.publish(draft('Generated packed member A'));await receive('fb-1');await work.observe(one.id,['source-body'],{inputKey:'fb-1',change:'source'});
  const two=await materials.publish({...draft('Generated packed member B'),id:materialId('generated-source','generated-fb-2'),origin:{sourceId:'generated-source',externalId:'generated-fb-2'}});await receive('fb-2');await work.observe(two.id,['source-body'],{inputKey:'fb-2',change:'source'});
  assert.equal(await work.drainBounded(fake.runner,true),1);
  await idle(work);
  fake.ran.length=0;
  advance(6000);
  // First member is disallowed, second member sharing the same job_id is allowed -> must still launch.
  await work.drainBounded(fake.runner,true,64,id=>id!==one.id);
  await idle(work);
  assert.deepEqual(fake.ran,['memory-1'],'fallback sibling row launches the packed job');
});
