import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {StoreError} from '../src/evidence-store.js';
import {RANGE_SELECTION_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {agentModelConnection} from '../src/model-authorization-host.js';
import {autonomyFixture,dialogue,fact,observation,question,quote,range,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {ingestMessage,possible,published,roster,supported,uncertainty} from './fixtures/memory-attribution-review.js';
import {assessment,checked} from './fixtures/memory-semantic.js';

async function manualCall(f:AutonomyFixture){
  const a=await ingestMessage(f,'call',dialogue);
  assert.deepEqual((await f.node.featureServices.evidenceReader.memorySelection()).evidenceIds,[a.id]);
  return a;
}

// Direct HTTP extraction uses the ordinary Agent response envelope.
const manualReply=(id:string,claim:unknown)=>({json:{answer:JSON.stringify({memories:[claim]}),citationIds:[id]}});

for(const path of ['direct','review','manual'] as const){
  for(const kind of ['standing','unsupported observation','owner claim'] as const){
    test('R1 '+path+' rejects first-pass '+kind+' without any preceding question',async t=>{
      const f=await autonomyFixture(t),a=path==='manual'?await manualCall(f):await f.add('call',dialogue);
      const neutral=observation(a.id);
      const unsafe={...observation(a.id,quote,'The owner is the regular K7 lens tester.'),uncertainty:'',
        ...(kind==='standing'?{contextPriority:'standing'}:{}),
        admission:{...neutral.admission,layer:kind==='unsupported observation'?'observation':'memory',attribution:kind==='owner claim'?'user':'inferred'}};
      let offered=false;
      f.respond(turn=>{
        assert.ok(turn.seeds.some(seed=>seed.id===a.id));
        if(path==='review'&&!turn.draft)return {json:{memories:[neutral]}};
        const claim=offered?neutral:unsafe;
        offered=true;
        return path==='manual'?manualReply(a.id,claim):{json:{memories:[claim]}};
      });
      if(path==='manual'){
        const response=await f.api('POST','/api/memories/extract',{});
        assert.equal(response.statusCode,200,response.body);f.check();
      }else{
        const job=await f.run((await f.create([a],[],path==='review'?RANGE_SELECTION_PERSONAL_RECIPE:undefined)).id);
        assert.equal(job.status,'completed',job.errorCode);
        assert.deepEqual(await f.checkpoints(),[a.id]);
      }
      assert.ok(offered);
      const cards=await published(f);
      assert.deepEqual(cards.map(c=>[c.statement,c.admission.layer,c.admission.attribution,c.contextPriority]),
        [[neutral.statement,'observation','observed',undefined]]);
      assert.equal(cards[0].reviewReceipt?.decision,path==='review'?'independent':'not_required');
      assert.deepEqual(await f.node.memories.list({layer:'memory',status:'published'}),[]);
    });
  }
}

test('R1 explicit first-person authorship and a quoted guest remain separate valid first-pass results',async t=>{
  const f=await autonomyFixture(t);
  const personal='I personally prefer amber lenses for K7 tests.',third='The guest prefers violet.';
  const note=await f.add('note',personal+' '+third,'authored');
  const head=await f.node.materials.correctContext(note.material.id,note.material.revision,'owner');
  const [id]=await f.node.materials.evidenceIds(head.ref);
  const owner=observation(id,personal,'The owner prefers amber lenses for K7 tests.');
  owner.admission={...owner.admission,layer:'memory',attribution:'user',reason:'Explicit authored preference'};
  owner.uncertainty='Limited to K7 tests.';
  const guest=observation(id,third);guest.admission.attribution='third_party';
  f.respond(()=>({json:{memories:[owner,guest]}}));
  const job=await f.run((await f.create([{id,text:note.text}])).id);
  assert.equal(job.status,'completed',job.errorCode);
  assert.deepEqual((await published(f)).map(c=>c.admission.attribution).sort(),['third_party','user']);
  assert.equal(f.calls.length,1);
});

test('R1 manual extraction cannot supersede a supported claim with an inferred speaker',async t=>{
  const f=await autonomyFixture(t),a=await manualCall(f);
  const manual=async()=>{
    const before=f.calls.length;
    const response=await f.api('POST','/api/memories/extract',{});
    assert.equal(response.statusCode,200,response.body);f.check();
    assert.ok(f.calls[before].seeds.some(seed=>seed.id===a.id));
  };
  const neutral=observation(a.id);
  f.respond(()=>manualReply(a.id,neutral));await manual();
  const [prior]=await published(f);assert.ok(prior);
  assert.equal(prior.statement,neutral.statement);
  let attempted=false;
  f.respond(()=>{
    if(attempted)return manualReply(a.id,neutral);
    attempted=true;
    return manualReply(a.id,{...observation(a.id,quote,'The owner always tests the lens.'),
      admission:{...neutral.admission,layer:'memory',attribution:'inferred'},uncertainty,
      relations:[{kind:'supersedes',memoryId:prior.id,version:prior.version,fingerprint:prior.fingerprint}]});
  });
  await manual();
  assert.ok(attempted);
  assert.deepEqual(await f.node.memories.get(prior.id),prior);
  assert.deepEqual((await published(f)).map(c=>c.id),[prior.id]);
});

const trialAssessment=(candidate:ReturnType<typeof observation>)=>({json:{
  memories:[candidate],coverage:[checked('T01',[0])],attributionAssessments:[assessment('T01','attribution_only')],
}});

// A and C stay current. B's old quote can reach a subsequent provider request
// only via the previous assessment, never via the new request's seeds or C.
for(const mutation of ['unchanged','replace','withdraw after commit'] as const){
  test('R2 reassessment disclosure dependencies survive a fresh tool session — '+mutation,async t=>{
    const f=await autonomyFixture(t),a=await f.add('call',dialogue),b=await f.add('shift',roster,'authored');
    const c=await f.add('correction','K7 shift log is disputed. Tester unknown.','authored');
    let first=true,changed=false,carried=false,continued=false;
    f.respond(async turn=>{
      if(first){
        if(!turn.results.length)return {tool:'context_evidence',args:range(b)};
        assert.ok(turn.results[0].includes(roster));first=false;
        return {json:{memories:[possible(a.id,b.id)],coverage:[question(a.id)]}};
      }
      if(!turn.results.length){
        carried=turn.wire.includes(roster);
        if(mutation==='replace'&&!changed){
          const revised=await b.replaceBody('K7 revised shift log. The name has been withdrawn.');
          assert.notEqual(revised.revision,b.material.revision);
          assert.equal(revised.id,b.material.id);assert.equal(revised.title,b.material.title);
          changed=true;
        }
        return {tool:'context_evidence',args:range(c)};
      }
      assert.ok(turn.results.some(page=>page.includes(c.text)));
      continued=true;
      return trialAssessment(observation(a.id));
    });
    const job=await f.run((await f.create([a],[b,c])).id);
    assert.ok(!first,'a previous assessment must actually have received B');
    if(mutation==='replace'){
      assert.ok(changed);
      assert.ok(!f.calls.slice(3).some(turn=>turn.wire.includes(roster)),'stale quote forwarded on a fresh provider send');
      if(carried){
        assert.ok(!continued,'a session containing the withdrawn proposal cannot continue');
        assert.deepEqual(await published(f),[]);
        assert.deepEqual(await f.checkpoints(),[]);
      }
      return;
    }
    assert.ok(continued);
    assert.equal(job.status,'completed',job.errorCode);
    assert.deepEqual(await f.checkpoints(),[a.id]);
    assert.deepEqual((await published(f)).map(card=>card.evidenceIds),[[a.id]]);
    if(mutation==='withdraw after commit'){
      const linked=await f.node.store.db.all<{target_id:string}>(
        "SELECT target_id FROM evidence_links WHERE owner_type='memory_batch' AND owner_id=$1 AND role='evidence'",[job.batches[0].id]);
      const ids=linked.map(row=>row.target_id);
      assert.ok(ids.includes(c.id),'final read must be recorded');
      await f.node.materials.forget(b.material.id);
      assert.deepEqual({intermediate:ids.includes(b.id),checkpoints:await f.checkpoints()},{intermediate:true,checkpoints:[]});
    }
  });
}

test('R2 prior disclosure is insufficient to quote B in a fresh assessment without delivery',async t=>{
  const f=await autonomyFixture(t),a=await f.add('call',dialogue),b=await f.add('shift',roster,'authored');
  const c=await f.add('calendar','K7 shift date confirmed.','authored');
  let proposed=false,borrowed=false,reread=false;
  f.respond(turn=>{
    if(!proposed){
      if(!turn.results.length)return {tool:'context_evidence',args:range(b)};
      assert.ok(turn.results[0].includes(roster));proposed=true;
      return {json:{memories:[possible(a.id,b.id)],coverage:[question(a.id)]}};
    }
    if(!turn.results.length)return {tool:'context_evidence',args:range(c)};
    assert.ok(turn.results[0].includes(c.text));
    if(!borrowed)borrowed=true;
    else if(!turn.results.some(page=>page.includes(roster)))return {tool:'context_evidence',args:range(b)};
    else reread=true;
    return trialAssessment(possible(a.id,b.id));
  });
  const job=await f.run((await f.create([a],[b,c])).id);
  assert.equal(job.status,'completed',job.errorCode);
  assert.ok(proposed&&borrowed&&reread);
  assert.deepEqual((await published(f)).map(c=>c.evidenceIds),[[a.id,b.id]]);
});

const promise='I will pay for a replacement.';
const summary='Pay for the K7 amber lens replacement';
const all={kind:'all'} as const;

async function readableMatch(f:AutonomyFixture){
  const {card}=await supported(f,trialAssessment,(key,text,contentRole)=>ingestMessage(f,key,text,{contentRole}));
  await f.node.featureServices.evidenceReader.assertMemoryReadable([card]);
  return card;
}

test('R3 change review must not promote a recalled tentative speaker to a confirmed owner obligation',async t=>{
  const f=await autonomyFixture(t),card=await readableMatch(f);
  // Change review uses the title keyword to recall the observation.
  const changed=await ingestMessage(f,'amber','K7 amber lens. SPEAKER_00: '+promise,{title:'Generated amber'});
  let offered=false;
  f.respond(turn=>{
    const ctx=turn.task as {originals:{id:string;offset:number;quote:string}[];memories:{id:string;admission:{attribution:string};uncertainty:string}[]};
    const match=ctx.memories.find(m=>m.id===card.id);
    assert.equal(match?.admission.attribution,'inferred');
    assert.equal(match.uncertainty,uncertainty);
    const proof=ctx.originals.find(o=>o.id===changed.id&&o.quote.includes(promise));assert.ok(proof);
    const commitments=offered?[]:[{commitmentId:null,kind:'commitment',occurredAt:null,summary,direction:'mine',
      changes:{title:summary,personMemoryId:match.id,status:'confirmed'},
      evidence:[{id:proof.id,offset:proof.offset+proof.quote.indexOf(promise),quote:promise}]}];
    offered=true;
    return {json:{reason:'K7 replacement discussion',cards:[],commitments}};
  });
  const profile=f.node.modelSettings.select('chat'),service=f.node.featureServices.assistantFollowup;
  const task=await service.start({operationId:'generated:'+randomUUID(),requestId:randomUUID(),scope:all,
    materialRefs:[changed.material.ref],mode:{kind:'change'}},
    {identities:[],connections:[agentModelConnection({kind:'profile',id:profile.id},profile.settings)]});
  const batch=(await service.progress(task.id)).batch!.task.id;
  const deadline=Date.now()+20_000;
  for(;;){
    const progress=await f.node.batchProcessing.progress(batch);f.check();
    if(progress.task.state==='succeeded')break;
    assert.ok(!['failed','stale','cancelled'].includes(progress.task.state)&&Date.now()<deadline,JSON.stringify(progress));
    await delay(20);
  }
  const finished=await service.finish(task.id);f.check();
  assert.ok(offered);
  assert.deepEqual(finished.commitmentIds,[]);
  assert.deepEqual((await f.node.featureServices.assistantCommitments.page({scope:all})).items,[]);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM assistant_commitment_events'))!.n,0);
});

test('R3 the commitment writer rejects tentative identity proof and still saves an independent confirmed promise',async t=>{
  const f=await autonomyFixture(t),card=await readableMatch(f);
  const ambiguous=await ingestMessage(f,'promise','SPEAKER_00: '+promise);
  const explicit=await ingestMessage(f,'signed','My own commitment as the owner. '+promise,{contentRole:'authored'});
  const signature=await ingestMessage(f,'signature','The owner signed the K7 replacement order.',{contentRole:'authored'});
  f.respond(turn=>{
    assert.deepEqual(turn.seeds.map(seed=>seed.id),[signature.id]);
    return {json:{memories:[{...observation(signature.id,signature.text),title:'K7 order signer',
      admission:{layer:'observation',attribution:'observed',reason:'Signed order',scope:'Only the K7 replacement order'},
      uncertainty:'Only the signer of this order is identified.'}]}};
  });
  const job=await f.run((await f.create([signature])).id);
  assert.equal(job.status,'completed',job.errorCode);assert.equal(job.memoryCount,1);
  const signer=await f.node.memories.get(job.memoryIds[0]);
  assert.equal(signer.status,'published');
  assert.equal(signer.admission.attribution,'observed');
  assert.deepEqual(signer.evidence.map(e=>[e.id,e.quote]),[[signature.id,signature.text]]);
  await f.node.featureServices.evidenceReader.assertMemoryReadable([signer,card]);
  const writer=f.node.featureServices.assistantCommitments;
  const save=(record:typeof explicit,personMemoryId:string)=>writer.publish({
    commitmentId:randomUUID(),eventId:randomUUID(),kind:'commitment',direction:'mine',summary,occurredAt:null,
    changes:{title:summary,status:'confirmed',personMemoryId},
    evidence:[{id:record.id,offset:0,quote:record.text}],evidenceDependencies:{version:1,complete:true,ids:[record.id]},
  },undefined,all,async ids=>{assert.ok(await f.node.featureServices.evidenceReader.contextDependenciesAllowed(ids));});
  const real=await save(explicit,signer.id);assert.equal(real.status,'confirmed');
  assert.equal(real.personMemoryId,signer.id);
  assert.ok(await f.node.featureServices.evidenceReader.contextDependenciesAllowed([ambiguous.id,card.id,...card.evidenceIds]));
  await assert.rejects(save(ambiguous,card.id),(error:unknown)=>{
    assert.ok(error instanceof StoreError&&[400,409,422].includes(error.statusCode));
    assert.match(error.message,/\b(tentative|inferred)\b/i);
    assert.match(error.message,/\b(identity|speaker|attribution|person|commitment)\b/i);
    return true;
  },'A tentative speaker cannot establish a confirmed owner commitment');
  assert.deepEqual((await writer.page({scope:all})).items.map(item=>item.id),[real.id]);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM assistant_commitment_events'))!.n,1);
});
