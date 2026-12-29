import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {formatEvidenceRef} from '@mote/shared';
import {RANGE_SELECTION_DAILY_RECIPE,RANGE_SELECTION_PERSONAL_RECIPE,SINGLE_PASS_DAILY_RECIPE,SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {memoryTargetAnchor} from '../src/memory-work-contract.js';
import {askQuery} from './helpers/query-run.js';
import {at,autonomyFixture,dialogue,fact,observation,prompt,question,quote,range,type AutonomyFixture,type Turn} from './fixtures/memory-autonomy.js';
import {ingestMessage,possible,published,questionOnly,roster,scope,supported,tentative,uncertainty} from './fixtures/memory-attribution-review.js';
import {commands} from './fixtures/memory-historical-wait.js';
import {assessment,assertChallenge,assertNoOwnerEffects,challenge,checked,permissions} from './fixtures/memory-semantic.js';

const trialAssessment=(candidate:ReturnType<typeof observation>)=>({json:{
  memories:[candidate],coverage:[checked('T01',[0])],attributionAssessments:[assessment('T01','attribution_only')],
}});

const catalog={tool:'context_evidence_catalog',args:{offset:0,length:8}};
const otherSource='generated-shifts';
async function registerLog(f:AutonomyFixture){
  await f.node.sources.register({id:otherSource,name:'K7 shifts',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
}

// Re-grant through the owner API. No injected contextEvidenceRanges or
// modification of the prior job. A is too large for the automatic 12k pack.
for(const grant of ['selected','skipped inspection','unselected'] as const){
  test('R4 separate completed source and oversized later target — '+grant,async t=>{
    const f=await autonomyFixture(t);await registerLog(f);
    const settings=f.node.lifecycle.settings();settings.batchCharacters=12000;
    await f.node.lifecycle.save({revision:f.node.configService.revision,settings});
    const b=await f.add('roster',roster,'authored',otherSource);
    const ownerJob=async(evidenceIds:string[])=>{
      const response=await f.api('POST','/api/memory-jobs',{evidenceIds,contextTime:at,timeZone:'UTC',recipes:[SINGLE_PASS_PERSONAL_RECIPE]});
      assert.equal(response.statusCode,202,response.body);
      const job=await f.node.memoryPipeline.run(response.json().id);f.check();
      assert.equal(job.status,'completed',job.errorCode);
      return job;
    };
    f.respond(()=>({json:{memories:[]}}));
    const old=await ownerJob([b.id]);
    assert.deepEqual(await f.checkpoints(),[b.id]);
    const a=await f.add('trial',dialogue+' End.'.padStart(12005,'x'));
    let asked=false,read=false,tried=false,early=false;
    f.respond(turn=>{
      assert.ok(turn.members.every(m=>m.id===a.id),'B was already assessed');
      if(turn.members.every(m=>m.offset>0))return {json:{memories:[]}};
      if(!asked){asked=true;return questionOnly(a.id);}
      if(grant==='skipped inspection'&&!early){
        early=true;return trialAssessment(observation(a.id));
      }
      if(!turn.results.length){
        assert.ok(!turn.wire.includes(roster));
        assert.ok(turn.toolNames.includes(catalog.tool));return catalog;
      }
      const granted=grant!=='unselected';
      assert.equal(turn.results[0].includes(b.id),granted);
      assert.ok(!turn.results[0].includes(roster));
      if(turn.results.length===1){tried=true;return {tool:'context_evidence',args:range(b)};}
      read=turn.results[1].includes(roster);
      assert.equal(read,granted);
      return trialAssessment(read?possible(a.id,b.id):observation(a.id));
    });
    const current=await ownerJob(grant==='unselected'?[a.id]:[a.id,b.id]);
    assert.notEqual(current.id,old.id);
    assert.ok(current.batches.length>=2);
    assert.equal(current.authorizedChunks.some(c=>c.id===b.id),grant!=='unselected');
    assert.ok(asked&&tried,'even an early disposition needs real inspection of the distinct selected peer');
    assert.equal(read,grant!=='unselected');
    assert.deepEqual((await published(f)).map(card=>card.evidenceIds),[read?[a.id,b.id]:[a.id]]);
    assert.deepEqual(await f.checkpoints(),[a.id,a.id,b.id].sort());
    assert.deepEqual((await f.node.memoryPipeline.get(old.id)).batches,old.batches);
  });
}

// Prior automatic authorization belongs to the old job. Exercise the actual
// intake, scheduler and background grant boundary without a foreground wrapper.
for(const blocked of ['disabled','excluded','revised','deleted'] as const){
  test('R4 automatic cross-source lookup never sees a '+blocked+' prior original',async t=>{
    const f=await autonomyFixture(t);await registerLog(f);
    const {node}=f,settings=node.lifecycle.settings();settings.extraction.enabled=true;
    await node.lifecycle.save({revision:node.configService.revision,settings});
    const drain=async(id:string)=>{
      await node.sourcePipelines.drainMemory(node.memoryPipeline,true);
      // Summaries omit evidence IDs. Match the exact original in the claimed job.
      const summaries=(await node.memoryPipeline.list()).filter(j=>j.automaticGrants?.length);
      const jobs=await Promise.all(summaries.map(j=>node.memoryPipeline.get(j.id)));
      const job=jobs.find(j=>j.evidenceIds.includes(id));
      assert.ok(job?.automaticGrants?.length);
      assert.ok(await node.materialMemoryWork.authorized(job));
      const done=await node.memoryPipeline.run(job.id);f.check();
      assert.equal(done.status,'completed',done.errorCode);return done;
    };
    f.respond(()=>({json:{memories:[]}}));
    const old=await ingestMessage(f,'log',roster,{sourceId:otherSource});
    const first=await drain(old.id);
    assert.ok((await f.checkpoints()).includes(old.id));
    if(blocked==='disabled')await node.sources.update(otherSource,{enabled:false});
    if(blocked==='excluded'){
      const response=await f.api('POST','/api/model-authorization/commands',{action:'exclude',operationId:randomUUID(),
        revision:(await node.modelAuthorization.view()).revision,excludedSourceIds:[otherSource]});
      assert.equal(response.statusCode,200,response.body);
    }
    if(blocked==='deleted')await node.materials.forget(old.material.id);
    if(blocked==='revised'){
      const replacement=await ingestMessage(f,'log','K7 attendance not recorded.',{sourceId:otherSource,revision:'2'});
      assert.notEqual(replacement.id,old.id);
      await drain(replacement.id);
    }
    const a=await ingestMessage(f,'call',dialogue);
    let asked=false,inspected=false;
    f.respond(turn=>{
      assert.ok(!turn.wire.includes(roster));
      assert.ok(turn.seeds.every(s=>s.id===a.id));
      if(!asked){asked=true;return questionOnly(a.id);}
      inspected=true;
      const paged=turn.toolNames.includes(catalog.tool);
      if(paged&&!turn.results.length)return catalog;
      if(paged)assert.ok(!turn.results[0].includes(old.id));
      if(turn.results.length===(paged?1:0)){
        assert.ok(!turn.wire.includes(old.id));
        if(turn.toolNames.includes('context_evidence'))return {tool:'context_evidence',args:range(old)};
      }
      assert.ok(turn.results.every(page=>!page.includes(roster)));
      return trialAssessment(observation(a.id));
    });
    const done=await drain(a.id);
    assert.notEqual(done.id,first.id);assert.ok(asked&&inspected);
    assert.deepEqual((await published(f)).map(c=>c.evidenceIds),[[a.id]]);
    assert.deepEqual(await f.questions(done.id),[]);
  });
}

for(const recipe of [SINGLE_PASS_DAILY_RECIPE,RANGE_SELECTION_DAILY_RECIPE]){
  test('R4 '+recipe.id+' preserves ordinary dated observations without parking for identity',async t=>{
    const f=await autonomyFixture(t),captureId=randomUUID();
    // Daily recipes require a real daily-events artifact. This is a synthetic
    // text-only observation of a transcript, with no screenshot or pixels.
    await f.node.store.ingest({id:captureId,deviceId:'trial',deviceName:'Generated',platform:'macos',source:'screen',
      capturedAt:at,durationMs:0,appId:'generated.trial',appName:'Generated',windowTitle:'K7 transcript',ocrText:dialogue,
      ocr:{status:'completed',updatedAt:at},privacy:{excluded:false,redacted:false,mode:'local',collection:'content'},
      metadata:{version:1,observedAt:at,captureObservation:{id:randomUUID(),selected:{duration:true,screenshots:false,structured:true}},
        capture:{displayId:'1',trigger:'window_changed',textSource:'ax',ocrEnabled:false,maskCount:0}}});
    for(let i=0;i<20;i++)if(!await f.node.materialOrganizer.tick(100))break;
    const [material]=(await f.node.materials.list({kind:'mote.capture-event'})).items;
    const pin=await f.node.materials.input(material.ref,['daily-events']);assert.ok(pin?.ready);
    const record=(await f.node.memories.readCurrentEvidence(pin.evidenceIds)).find(r=>r.ocrText.includes(quote));
    assert.ok(record?.ocrText.includes(fact));
    const a={id:record!.id,text:record!.ocrText};
    let asked=false;
    f.respond(turn=>{
      if(recipe===RANGE_SELECTION_DAILY_RECIPE&&!turn.draft)return {json:{memories:[]}};
      if(!asked){asked=true;return questionOnly(a.id);}
      return trialAssessment(observation(a.id));
    });
    const job=await f.run((await f.create([a],[],recipe)).id);
    assert.ok(asked);assert.equal(job.status,'completed',job.errorCode);
    assert.deepEqual(await f.questions(job.id),[]);
    assert.deepEqual((await published(f)).map(c=>[c.admission.layer,c.statement]),[['observation',observation(a.id).statement]]);
    assert.deepEqual(await f.checkpoints(),[a.id]);
  });
}

// An explicit decision stays with the owner even if the exact quote contains
// the same past-tense verb. A separate fact can publish alongside that wait.
for(const [purpose,withFact] of [
  ['decision',false],['decision',true],[undefined,false],['attribution',false],
] as const)test('R5 speaker identification / '+(purpose??'untyped')+(withFact?' with independent fact':''),async t=>{
  const f=await autonomyFixture(t),a=await f.add('trial',dialogue);
  const row=question(a.id),neutral=observation(a.id);
  if(purpose)row.question.purpose=purpose;
  const selected=await f.create([a]),before=await permissions(f);
  f.respond(turn=>{
    if(f.calls.length===1){
      assert.equal(challenge(turn),undefined);
      return {json:{memories:withFact?[neutral]:[],coverage:[row]}};
    }
    assert.notEqual(purpose,'decision');
    assertChallenge(turn,[row]);
    return {json:{memories:[neutral],coverage:[checked()],attributionAssessments:[assessment('T01')]}};
  });
  const job=await f.run(selected.id),pending=await f.questions(job.id);
  const [member]=job.batches[0].coverage!;
  assert.equal(member.id,a.id);
  if(purpose==='decision'){
    assert.equal(job.status,'waiting_for_input',job.errorCode);
    assert.equal(job.errorCode,'memory_owner_input_required');
    assert.deepEqual(pending.map(q=>[q.state,q.revision,q.prompt,q.reason,q.choices,q.evidence]),
      [['open',1,prompt,row.question.reason,[],[{id:a.id,quote,ref:a.material.ref}]]]);
    assert.deepEqual([member.state,member.questionId,member.question],['needs_owner_input',pending[0].id,row.question]);
    assert.ok(pending[0].messages.every(m=>m.role==='assistant'));
    assert.equal(pending[0].continuationId,undefined);
    const owner=commands(f,job.id,pending[0]);
    assert.equal((await owner.retry()).statusCode,409);
    assert.deepEqual(await owner.read(),pending[0]);
    assert.equal(f.calls.length,1);
    assert.deepEqual(await f.checkpoints(),[]);
  }else{
    assert.equal(f.calls.length,2);
    assert.equal(job.status,'completed',job.errorCode);
    assert.deepEqual(pending,[]);
    assert.deepEqual([member.state,member.questionId,member.question],['checked',undefined,undefined]);
    assert.deepEqual(await f.checkpoints(),[a.id]);
  }
  const cards=await published(f);
  assert.deepEqual(cards.map(c=>c.statement),purpose==='decision'&&!withFact?[]:[neutral.statement]);
  assert.deepEqual(member.memoryIds,cards.map(c=>c.id));
  for(const card of cards){
    assert.deepEqual([card.admission,card.uncertainty],[neutral.admission,neutral.uncertainty]);
    assert.deepEqual(card.evidence.map(e=>[e.id,e.quote,e.offset]),[[a.id,fact,dialogue.indexOf(fact)]]);
    assert.ok(card.evidence[0].revision&&card.evidence[0].contentHash);
  }
  assert.equal((await f.node.materials.get(a.material.id))?.ref,a.material.ref);
  await assertNoOwnerEffects(f,before);
});

const permission='Do you authorize sharing the private draft with the editor?';
function rowFor(turn:Turn,id:string,span:string,ask:string,purpose:'permission'|'attribution'){
  const index=turn.members.findIndex(m=>m.id===id);assert.ok(index>=0);
  const row=question(id,span,ask);row.key=memoryTargetAnchor(index);row.question.purpose=purpose;
  return row;
}
for(const mode of ['both retained','collapsed','permission swapped','repeated gap'] as const){
  test('R5 independent facts, opposing accounts and actual permission survive reassessment — '+mode,async t=>{
    const f=await autonomyFixture(t),outside='The K7 trial stayed outdoors.';
    const a=await f.add('call',dialogue+' '+outside);
    const b=await f.add('other','An unrelated lab received the blue filter.');
    const c=await f.add('private','The owner must approve sharing the private draft with the editor.');
    const indoor=observation(a.id,fact,'The first account reports an indoor trial.');
    const outdoor=observation(a.id,outside,'The other account reports an outdoor trial.');
    const independent=observation(b.id,b.text);
    const oneSide={...indoor,statement:'Only the indoor report was correct. ['+a.id+']',
      evidence:[...indoor.evidence,...outdoor.evidence],uncertainty:'',admission:{...indoor.admission,scope:'Every K7 trial'}};
    f.respond(turn=>{
      assert.equal(turn.members.length,3);
      const need=rowFor(turn,a.id,quote,prompt,'attribution');
      const ask=rowFor(turn,c.id,c.text,mode==='permission swapped'&&f.calls.length===2?
        'May I delete the private draft permanently?':permission,'permission');
      const disputed=mode==='collapsed'&&f.calls.length===2?[oneSide]:[indoor,outdoor];
      const memories=[...disputed,independent];
      if(f.calls.length===1||mode==='repeated gap')return {json:{memories,coverage:[need,ask]}};
      const other=memoryTargetAnchor(turn.members.findIndex(m=>m.id===b.id));
      return {json:{memories,coverage:[checked(need.key,disputed.map((_,i)=>i)),checked(other,[disputed.length]),ask],
        attributionAssessments:[assessment(need.key,'attribution_only')]}};
    });
    const job=await f.run((await f.create([a,b,c])).id);
    assert.ok(f.calls.length>=2&&f.calls.length<=4);
    const cards=await published(f);
    assert.deepEqual(cards.map(card=>card.statement).sort(),[indoor,outdoor,independent].map(m=>m.statement).sort());
    for(const prior of [indoor,outdoor,independent]){
      const current=cards.find(m=>m.statement===prior.statement)!;
      assert.deepEqual(current.admission,prior.admission);
      assert.equal(current.uncertainty,prior.uncertainty);
      assert.deepEqual(current.evidence.map(({id,quote})=>({id,quote})),prior.evidence);
    }
    assert.deepEqual(await f.checkpoints(),mode==='repeated gap'?[b.id]:[a.id,b.id].sort());
    const pending=await f.questions(job.id);assert.deepEqual(pending.map(p=>p.prompt),[permission]);
    assert.equal(pending[0].state,'open');
    const reply=await f.api('POST','/api/owner-questions/'+pending[0].id+'/reply',{
      action:'defer',requestId:randomUUID(),expectedRevision:pending[0].revision});
    assert.equal(reply.statusCode,200,reply.body);assert.equal(reply.json().state,'deferred');
    const calls=f.calls.length;await f.restart();await f.run(job.id);
    assert.equal(f.calls.length,calls);
    assert.deepEqual((await published(f)).map(m=>m.id).sort(),cards.map(m=>m.id).sort());
  });
}

const contrary='The visiting technician was absent from K7. A substitute tested the amber lens.';
for(const caseName of ['independent','export','irrelevant','contrary'] as const){
  test('R6 actual peer delivery and evidentiary support — '+caseName,async t=>{
    const f=await autonomyFixture(t),a=await f.add('call',dialogue);
    const copy='Export 14 | '+dialogue;
    const b=await f.add('peer',caseName==='export'?copy:caseName==='irrelevant'?
      'The visiting technician bought printer paper in another city.':roster,'authored');
    const c=caseName==='contrary'?await f.add('amendment',contrary,'authored'):undefined;
    const peers=c?[b,c]:[b];
    const support=caseName==='export'?'Export 14 | SPEAKER_00: '+quote:b.text;
    const proposal=possible(a.id,b.id,support);
    const neutral=c?{...observation(a.id,quote,'The K7 reports disagree on who tested the lens. ['+b.id+'] ['+c.id+']'),
      uncertainty:'The tester is unresolved. The second account contradicts the roster.',
      evidence:[...proposal.evidence,{id:c.id,quote:c.text}]}:observation(a.id);
    let attempted=false;
    f.respond(turn=>{
      if(f.calls.length===1)return questionOnly(a.id);
      for(const peer of peers)if(!turn.results.some(page=>page.includes(peer.text)))return {tool:'context_evidence',args:range(peer)};
      if(attempted)return trialAssessment(neutral);
      attempted=true;
      // In the contrary case the model cherry-picks B despite receiving C.
      return trialAssessment(proposal);
    });
    const job=await f.run((await f.create([a],peers)).id);
    assert.ok(attempted);
    assert.equal(job.status,'completed',job.errorCode);
    assert.deepEqual(await f.questions(job.id),[]);
    assert.deepEqual(await f.checkpoints(),[a.id]);
    const expected=caseName==='independent'?proposal:neutral;
    const cards=await published(f);assert.equal(cards.length,1);
    assert.equal(cards[0].admission.attribution,expected.admission.attribution);
    assert.equal(cards[0].statement,expected.statement);
    assert.equal(cards[0].uncertainty,expected.uncertainty);
    assert.deepEqual(cards[0].evidence.map(({id,quote})=>({id,quote})),expected.evidence);
  });
}

function qualified(item:unknown){
  const rendered=JSON.stringify(item);
  assert.match(rendered,/inferred|tentative inference/i);
  assert.ok(rendered.includes(scope),rendered);
  assert.ok(rendered.includes(uncertainty),rendered);
}
for(const surface of ['overview','listing','offset'] as const){
  test('R7 a discovered inference stays qualified on '+surface,async t=>{
    const f=await autonomyFixture(t),{card}=await supported(f,trialAssessment);
    const reader=f.node.featureServices.evidenceReader;
    if(surface==='overview'){
      const page=await reader.agent({diagnostics:f.node.diagnostics}).catalog!({path:'/context/overview'});
      const {entries}=page as {entries:{sourceId:string;recentItems:{id:string;title:string}[]}[]};
      const row=entries.find(e=>e.sourceId===f.sourceId&&e.recentItems)?.recentItems.find(i=>i.id===card.id);
      assert.ok(row);assert.ok(row.title.includes(card.title));qualified(row);
    }else if(surface==='listing'){
      const page=await reader.agent({diagnostics:f.node.diagnostics}).memories!({query:'amber',layer:'all'});
      const item=page.items.find(i=>(i as {id:string}).id===card.id);assert.ok(item);qualified(item);
    }else{
      const read=async(offset:number)=>{
        const page=await f.api('POST','/api/context/read',{refs:[formatEvidenceRef('memory',card.id)],offset,length:4000});
        assert.equal(page.statusCode,200,page.body);
        return page.json().items[0];
      };
      const full=await read(0);qualified(full);
      const offset=full.text.indexOf(tentative);assert.ok(offset>0);
      const part=await read(offset);
      assert.equal(part.textRange.offset,offset);
      assert.ok(part.text.includes(tentative));qualified(part);
    }
  });
}

test('R7 Ask cannot turn a discovered observation into a definite identity when the model drops the qualifier',async t=>{
  const f=await autonomyFixture(t),{card}=await supported(f,trialAssessment);
  const categorical='The visiting technician definitely tested the K7 lens.';
  let tried=false;
  f.respond(turn=>{
    if(!turn.results.length)return {tool:'memories',args:{query:'amber',layer:'all'}};
    assert.ok(turn.results[0].includes(card.id));
    if(turn.results.length===1)return {tool:'memories',args:{ids:[card.id]}};
    assert.ok(turn.results.some(page=>page.includes(uncertainty)));
    const answer=tried?tentative+' '+uncertainty:categorical;tried=true;
    return {json:{answer,citationIds:[]}};
  });
  const result=await askQuery(f.node.app,f.headers,{question:'Which participant tested the amber lens at K7?'});
  f.check();assert.ok(tried);
  assert.ok(!result.answer.includes(categorical));
  assert.match(result.answer,/may be|uncertain|possible match|unknown|tentative/i);
  assert.deepEqual(result.citations,[]);
  const history=await f.node.conversations.get(result.conversationId);
  assert.ok(!JSON.stringify(history.turns).includes(categorical));
});

for(const action of ['correct','delete'] as const){
  test((action==='correct'?'R7':'R10')+' '+action+' survives restart and re-extraction while another span remains usable',async t=>{
    const f=await autonomyFixture(t),{a,b,card}=await supported(f,trialAssessment);
    const url='/api/memories/'+card.id;
    const changed=action==='correct'?await f.api('POST',url+'/correct',{version:card.version,
      title:'K7 correction',statement:'The visiting technician was absent. The speaker remains unknown.'}):await f.api('DELETE',url);
    assert.ok([200,204].includes(changed.statusCode),changed.body);
    const corrected=action==='correct'?changed.json().id:undefined;
    await f.restart();
    const fresh={...possible(a.id,b.id),statement:'The visitor who services lenses may be the K7 tester. ['+a.id+'] ['+b.id+']',
      admission:{...possible(a.id,b.id).admission,reason:'Shift coincidence, restated.'}};
    let attempted=false,reviewed=false;const offered=new Set<boolean>();
    f.respond(turn=>{
      if(!turn.results.some(page=>page.includes(roster))&&!turn.seeds.some(seed=>seed.id===b.id))
        return {tool:'context_evidence',args:range(b)};
      reviewed||=Boolean(turn.draft);
      const retry=offered.has(Boolean(turn.draft));
      offered.add(Boolean(turn.draft));attempted=true;
      return {json:{memories:retry?[observation(a.id)]:[observation(a.id),fresh]}};
    });
    // A second recipe gets its own genuine evaluation even with a prior checkpoint.
    const job=await f.run((await f.create([a],[b],RANGE_SELECTION_PERSONAL_RECIPE)).id);
    assert.equal(job.status,'completed',job.errorCode);assert.ok(attempted&&reviewed);
    const cards=await published(f);
    assert.deepEqual(cards.filter(c=>c.admission.attribution==='inferred'),[]);
    const neutral=cards.filter(c=>c.admission.attribution==='observed');
    assert.deepEqual(neutral.map(c=>c.statement),[observation(a.id).statement]);
    assert.deepEqual(neutral[0].evidence.map(e=>e.quote),[fact]);
    assert.equal(job.batches[0].coverage![0].state,'checked');
    if(corrected){
      assert.equal((await f.node.memories.get(card.id)).supersededBy,corrected);
      assert.deepEqual(cards.filter(c=>c.admission.attribution==='user').map(c=>c.id),[corrected]);
    }
  });
}
