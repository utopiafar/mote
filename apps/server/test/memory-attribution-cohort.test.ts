import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {materialId} from '../src/materials.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {memoryTargetAnchor} from '../src/memory-work-contract.js';
import {at,autonomyFixture,dialogue,fact,observation,prompt,question,quote,range,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {commands,historical,waiting} from './fixtures/memory-historical-wait.js';
import {assessment,checked} from './fixtures/memory-semantic.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {roster} from './fixtures/memory-attribution-review.js';

const opinion='The guest said “I dislike amber lenses.”';
const locus=(m:{id:string;offset:number;length:number})=>JSON.stringify([m.id,m.offset,m.length]);

// One genuine source receipt per original. A generated lossless organizer
// partitions the original into blocks, then hands its ready artifacts to the
// same work queue used by MaterialOrganizers. Never insert a grant or job.
async function ingest(f:AutonomyFixture,key:string,parts:string[],authored=false){
  const {node,sourceId}=f;
  const raw=await node.sources.upsert(sourceId,{externalId:key,revision:'1',text:parts.join('\n'),kind:'message',layer:'original',
    observedAt:at,document:{contentRole:authored?'authored':'transcript',recordedAt:at,timeBasis:'recorded'}});
  const blocks=parts.map((text,index)=>({id:'part-'+index,kind:'text' as const,format:'plain' as const,text,memberIds:[raw.id]}));
  const material=await node.materials.publish({
    id:materialId(sourceId,key),kind:'mote.note',schemaVersion:1,title:'Generated '+key,
    origin:{sourceId,externalId:key,deviceId:'generated'},members:[{id:raw.id,kind:'capture',ref:'capture:'+raw.id}],blocks,
    artifacts:['source-body','extracted-text'].map(key=>({key,state:'ready' as const,blockIds:blocks.map(block=>block.id)})),
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });
  await node.materialMemoryWork.observe(material.id,['source-body'],{inputKey:raw.id,change:'source'});
  return {material,ids:await node.materials.evidenceIds(material.ref)};
}

type Shape={key:string;grants:number;gaps:number;failures:number;layout:'single'|'same evidence'|'same material'|'shared'|'several parents'};
const shapes:Shape[]=Array.from({length:54},(_,index)=>{
  const key=index===0?'opinion':(index<=30?'call':index<=47?'recorder':'interview')+'-'+index;
  if(index<3)return {key,grants:1,gaps:1,failures:0,layout:'single'};
  if(index<12)return {key,grants:1,gaps:1,failures:[1,1,2][index-3]??0,layout:'same evidence'};
  if(index===12)return {key,grants:1,gaps:2,failures:0,layout:'shared'};
  if(index<44)return {key,grants:1,gaps:1,failures:0,layout:'same material'};
  if(index<47)return {key,grants:[2,3,8][index-44],gaps:1,failures:0,layout:'single'};
  return {key,grants:1,gaps:index===53?3:2,failures:[2,3,3][index-51]??0,
    layout:index<50?'same evidence':'several parents'};
});

async function enable(f:AutonomyFixture){
  const settings=f.node.lifecycle.settings();settings.extraction.enabled=true;settings.batchCharacters=256;
  await f.node.lifecycle.save({revision:f.node.configService.revision,settings});
}
async function seed(t:TestContext,f:AutonomyFixture,shape:Shape){
  const {key,layout,gaps,grants,failures}=shape;
  const authored=key==='opinion',span=authored?opinion:quote;
  const peerCardOnly=key==='call-13'||key==='call-14';
  const body=authored?opinion+' '+fact:dialogue;
  const repeat=layout==='same evidence'||layout==='several parents';
  const parts=Array.from({length:gaps},(_,i)=>(key+' '+i+' '+body).padEnd(repeat?256:1,'x'));
  if(layout==='same material')parts.push('K7 venue confirmation.');
  const extras=failures||(layout==='same evidence'&&gaps===1?1:0);
  for(let i=0;i<extras;i++)parts.push(('Separate inspection '+i+'.').padEnd(256,'x'));
  const a=await ingest(f,key,layout==='same evidence'?[parts.join('')]:parts,authored);
  let peer;
  for(let i=1;i<grants;i++){
    const text=i===1?roster+' '+key:key.slice(-2)+'-'+i;
    const other=await ingest(f,key+'-peer-'+i,[text],true);
    if(i===1)peer={id:other.ids[0],text};
  }
  const pipeline=f.node.memoryPipeline,created:string[]=[];
  // Hold dispatch at the runner boundary, as in automatic-memory-recipes.
  // Admission, grant claims, run and all commit work use the real services.
  const count=await f.node.sourcePipelines.drainMemory({
    create:async input=>{const job=await pipeline.create(input);created.push(job.id);return job;},
    state:id=>pipeline.state(id),cancel:(id,options)=>pipeline.cancel(id,options),run:async()=>{},
  },true);
  assert.equal(count,1,key);assert.equal(created.length,1);
  const selected=await pipeline.get(created[0]);
  assert.equal(selected.automaticGrants?.length,grants);
  assert.equal(selected.workPackage?.inputs?.length,grants);
  assert.deepEqual(selected.recipes,[SINGLE_PASS_PERSONAL_RECIPE]);
  assert.ok(await f.node.materialMemoryWork.authorized(selected));
  const records=await f.node.memories.readCurrentEvidence(selected.evidenceIds);
  const text=(m:{id:string;offset:number;length:number})=>records.find(r=>r.id===m.id)!.ocrText.slice(m.offset,m.offset+m.length);
  const target=(m:Parameters<typeof text>[0])=>a.ids.includes(m.id)&&text(m).includes(span);
  const targets=selected.batches.flatMap(b=>b.coverage!).filter(target);
  assert.equal(targets.length,gaps,key);
  const ask=authored?'Whose view is quoted?':prompt;
  f.respond(turn=>{
    assert.ok(turn.members.every(m=>!target(m)));
    return {json:{memories:[]}};
  });
  const restore=failures?await rejectPgWrites(f.node.store,'memory_checkpoints'):undefined;
  const {job,questions}=await historical(t,f,selected,{
    question:m=>target(m)?question(m.id,span,ask).question:undefined,
    memories:members=>{
      if(peerCardOnly){
        const other=members.find(m=>!target(m));assert.ok(other);
        return [observation(other.id,'K7 venue confirmation.')];
      }
      const linked=members.filter(target);
      const prior=observation(linked[0].id);
      return [{...prior,statement:fact+' '+linked.map(m=>'['+m.id+']').join(' '),
        evidence:linked.map(m=>({id:m.id,quote:fact,offset:m.offset+text(m).indexOf(fact)}))}];
    },
  }).finally(async()=>{await restore?.();});
  assert.equal(f.calls.length,extras);f.calls.splice(0,extras);
  assert.equal(questions.length,1);
  const parents=job.batches.filter(b=>b.coverage?.some(m=>m.state==='needs_owner_input'));
  assert.equal(parents.length,layout==='shared'?1:gaps);
  const unresolved=parents.flatMap(b=>b.coverage!.filter(m=>m.state==='needs_owner_input'));
  assert.ok(unresolved.every(m=>m.questionId===questions[0].id&&!m.question?.purpose&&m.memoryIds.length===(peerCardOnly?0:1)));
  if(layout==='shared')assert.equal(new Set(unresolved.flatMap(m=>m.memoryIds)).size,1);
  const failed=job.batches.filter(b=>b.status==='failed');
  assert.equal(failed.length,failures);assert.ok(failed.every(b=>b.errorCode==='memory_publication_failed'));
  assert.ok(job.memoryCount>0);
  const prior=await Promise.all(job.memoryIds.map(id=>f.node.memories.get(id)));
  return {...commands(f,job.id,questions[0]),shape,job,prior,failed,targets,span,authored,peer,text,material:a.material};
}

async function replay(f:AutonomyFixture,old:Awaited<ReturnType<typeof seed>>){
  const attempted=new Set<string>(),seen=new Set<string>();
  f.respond(turn=>{
    assert.ok(turn.wire.includes(old.pending.prompt));
    for(const member of turn.members){
      assert.ok(old.targets.some(t=>locus(t)===locus(member)));
      attempted.add(locus(member));
    }
    if(old.peer&&!turn.results.some(page=>page.includes(old.peer!.text)))return {tool:'context_evidence',args:range(old.peer)};
    const memories=turn.members.map(m=>{
      const key=locus(m);assert.ok(!seen.has(key),'provider repetition for '+key);seen.add(key);
      const candidate=observation(m.id,old.span,old.authored?'The guest disliked amber lenses.':'A participant reported a lens test.');
      if(old.authored)candidate.admission.attribution='third_party';
      return {...candidate,evidence:[{id:m.id,quote:old.span,offset:m.offset+old.text(m).indexOf(old.span)}]};
    });
    const targets=old.targets.map((_,i)=>memoryTargetAnchor(i));
    return {json:{memories,coverage:targets.map((key,i)=>checked(key,[i])),
      attributionAssessments:[...targets.map(key=>assessment(key,'attribution_only')),assessment('presented','attribution_only')]}};
  });
  const response=await old.retry();
  if(response.statusCode===409){
    assert.deepEqual(await old.read(),old.pending);
    assert.equal(f.calls.length,0);
    return false;
  }
  assert.equal(response.statusCode,202,response.body);
  const done=await f.node.memoryPipeline.run(old.job.id);f.check();
  assert.deepEqual(attempted,new Set(old.targets.map(locus)));assert.deepEqual(seen,attempted);
  assert.equal(done.status,old.failed.length?'failed':'completed',done.errorCode);
  assert.equal(done.failedBatches,old.failed.length);
  for(const sibling of old.failed)assert.deepEqual(done.batches.find(b=>b.id===sibling.id),sibling);
  assert.deepEqual(done.automaticGrants,old.job.automaticGrants);
  assert.deepEqual(done.authorizedChunks,old.job.authorizedChunks);
  assert.equal(new Set(done.memoryIds).size,old.prior.length+old.targets.length);
  for(const card of old.prior)assert.deepEqual(await f.node.memories.get(card.id),card);
  const fresh=done.memoryIds.filter(id=>!old.job.memoryIds.includes(id));
  assert.equal(fresh.length,old.targets.length);
  for(const id of fresh){
    const card=await f.node.memories.get(id);
    assert.equal(card.admission.attribution,old.authored?'third_party':'observed');
    assert.equal(card.evidence[0].quote,old.span);
  }
  const q=await old.read();assert.equal(q.state,'superseded');assert.deepEqual(q.messages.filter(m=>m.role==='user'),[]);
  assert.equal((await f.node.materials.get(old.material.id))!.ref,old.material.ref);
  assert.ok(f.calls.length<=old.targets.length+(old.peer?1:0));
  f.calls.splice(0); // consume this verified transport trace, keep the fixture's loop limit
  return true;
}

// The manifest supplies expectations only. Submit each exact revision to the
// production admission route, including the same-operation multi-parent cases.
test('R8/R9 generated 54 automatic partial waits, 63 gaps, interrupted restart and ineligible controls',{timeout:300_000},async t=>{
  const f=await autonomyFixture(t);await enable(f);
  const cohort:Awaited<ReturnType<typeof seed>>[]=[];
  for(const shape of shapes)cohort.push(await seed(t,f,shape));
  assert.equal(new Set(cohort.map(o=>o.job.id)).size,54);
  assert.equal(new Set(cohort.map(o=>o.pending.id)).size,54);
  assert.equal(cohort.flatMap(o=>o.job.automaticGrants!).length,64);
  assert.equal(cohort.flatMap(o=>o.targets).length,63);
  const linked=cohort.flatMap(o=>o.job.batches.flatMap(b=>(b.coverage??[]).filter(m=>m.state==='needs_owner_input'&&m.memoryIds.length)));
  assert.equal(linked.length,61);
  assert.equal(cohort.flatMap(o=>o.failed).length,12);
  assert.equal(cohort.flatMap(o=>o.job.batches.filter(b=>b.coverage?.some(m=>m.questionId))).length,62);
  const controls=[];
  for(const purpose of ['permission','decision','external_action'] as const){
    const old=await waiting(t,f,purpose,{proposal:id=>({...question(id,quote,'May I release this report?').question,purpose})});
    assert.equal((await old.retry()).statusCode,409);controls.push(old);
  }
  const deferred=await waiting(t,f,'deferred');await deferred.close('defer');
  const before=await deferred.read();assert.equal(before.state,'deferred');
  assert.equal((await f.api('POST',deferred.path,{...deferred.command,requestId:randomUUID(),expectedRevision:before.revision})).statusCode,409);
  const initial=await f.checkpoints();
  const accepted:Awaited<ReturnType<typeof seed>>[]=[],rejected:string[]=[];
  for(const [index,old] of cohort.entries()){
    if(index===27){
      await f.restart();
      for(const prior of accepted)assert.equal((await prior.retry()).statusCode,202);
      assert.equal(f.calls.length,0);
    }
    if(await replay(f,old))accepted.push(old);
    else rejected.push(old.shape.key);
  }
  await f.restart();
  for(const old of accepted)assert.equal((await old.retry()).statusCode,202);
  assert.equal(f.calls.length,0);
  for(const control of controls)assert.deepEqual(await control.read(),control.pending);
  assert.deepEqual(await deferred.read(),before);
  const n=async(table:string)=>(await f.node.store.db.get('SELECT count(*) n FROM '+table))!.n;
  assert.equal(await n('owner_question_replies'),1,'only the real deferral');
  for(const table of ['context_annotations','action_proposals','voiceprint_profiles'])assert.equal(await n(table),0);
  assert.equal(await n('memory_jobs'),58);
  assert.equal(await n('memories'),cohort.flatMap(o=>o.prior).length+accepted.flatMap(o=>o.targets).length);
  assert.deepEqual(await f.checkpoints(),[...initial,...accepted.flatMap(o=>o.targets.map(m=>m.id))].sort());
  assert.deepEqual(rejected,[],'all same-operation parents must be safely handled without consuming other work');
});

for(const mutation of ['source paused','model exclusion','recipe withdrawn'] as const){
  test('R8 automatic replay cannot revive withdrawn grants — '+mutation,async t=>{
    const f=await autonomyFixture(t);await enable(f);
    const old=await seed(t,f,shapes[1]);
    if(mutation==='source paused')await f.node.sources.update(f.sourceId,{enabled:false});
    if(mutation==='model exclusion'){
      const result=await f.api('POST','/api/model-authorization/commands',{action:'exclude',operationId:randomUUID(),
        revision:(await f.node.modelAuthorization.view()).revision,excludedSourceIds:[f.sourceId]});
      assert.equal(result.statusCode,200,result.body);
    }
    if(mutation==='recipe withdrawn')await f.node.memoryRecipeSettings.configure({sourceId:f.sourceId,recipes:[{id:'mote.personal-memory',version:'5'}]});
    const result=await old.retry();
    if(result.statusCode===202)await f.node.memoryPipeline.run(old.job.id);
    f.check();assert.equal(f.calls.length,0);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memories'))!.n,old.prior.length);
  });
}

test('R9 same-operation replay is atomic across parents even on publication failure',async t=>{
  const f=await autonomyFixture(t);await enable(f);
  const old=await seed(t,f,shapes[50]);
  assert.equal(old.targets.length,2);
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  f.respond(turn=>({json:{memories:turn.members.map(m=>observation(m.id,quote,'A participant reported testing a lens.')),
    coverage:[checked('T01',[0]),checked('T02',[1])],
    attributionAssessments:[assessment('T01','attribution_only'),assessment('T02','attribution_only'),assessment('presented','attribution_only')]}}));
  try{
    const result=await old.retry();assert.equal(result.statusCode,202,result.body);
    const done=await f.node.memoryPipeline.run(old.job.id);f.check();
    assert.ok(done.batches.some(b=>b.errorCode==='memory_publication_failed'));
    assert.deepEqual(done.memoryIds.sort(),[...old.job.memoryIds].sort());
    assert.equal(done.batches.flatMap(b=>(b.coverage??[]).filter(m=>m.questionId===old.pending.id&&m.state==='needs_owner_input')).length,2);
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memories'))!.n,old.prior.length);
  }finally{await restore();}
  await f.restart();
  assert.deepEqual(await old.read(),old.pending);
  for(const card of old.prior)assert.deepEqual(await f.node.memories.get(card.id),card);
});
