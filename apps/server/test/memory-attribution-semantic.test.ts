import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {RANGE_SELECTION_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {memoryTargetAnchor,type MemoryOwnerQuestion} from '../src/memory-work-contract.js';
import {autonomyFixture,range,type Turn} from './fixtures/memory-autonomy.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';
import {commands,historical} from './fixtures/memory-historical-wait.js';
import {
  assessment,assertChallenge,assertNoOwnerEffects,challenge,checked,deferred,empty,excludeInFlight,neutral,offer,permissions,promise,
  transcript,waitingRow,weather,type Disposition,type Variant,
} from './fixtures/memory-semantic.js';

const paths=['direct','review','replay'] as const;
type Path=typeof paths[number];
type Reply={json:unknown}|{tool:string,args:unknown};
const log='The relief navigator promised to retrieve the copper buoy before low tide.';

// Only the far end of HTTP Direct chooses a meaning. Never add assessments to
// a response implicitly, especially when testing sparse or invalid answers.
async function scenario(t:TestContext,path:Path,variant:Variant,options:{
  purpose?:MemoryOwnerQuestion['purpose'],peer?:boolean,prior?:boolean,
}={}){
  const f=await autonomyFixture(t),target=await f.add('crossing',transcript);
  const peer=options.peer?await f.add('watch-log',log,'authored'):undefined;
  const outside=options.peer?await f.add('outside','Private launch instructions for a different crossing.'):undefined;
  const selected=await f.create([target],peer?[peer]:[],path==='review'?RANGE_SELECTION_PERSONAL_RECIPE:undefined);
  assert.equal(selected.batches.length,1);
  // These selections use the default Memory profile. The job pins it on first admission.
  const {configuration}=f.node.memoryPipeline.modelSnapshot();
  assert.ok(configuration);
  const proposal=offer(target.id,variant,options.purpose),fact=neutral(target.id);
  const prior=options.prior?[fact]:[];
  const history=path==='replay'?await historical(t,f,selected,{
    question:()=>proposal.question,memberReason:()=>proposal.reason,memories:prior,
  }):undefined;
  if(history)assert.deepEqual(history.job.configuration,configuration);
  const old=history&&commands(f,selected.id,history.questions[0]);
  if(old){
    assert.equal(old.pending.reason,proposal.question.reason??proposal.reason);
    assert.deepEqual(old.pending.choices,proposal.question.choices);
    assert.equal(f.calls.length,0);
  }
  const before=await permissions(f);
  const turns:Turn[]=[];
  const assessments=(outcome:Disposition='attribution_only')=>[
    assessment('T01',outcome),...(old?[assessment('presented',outcome)]:[]),
  ];
  async function run(decide:(turn:Turn,round:number)=>Reply){
    f.respond(turn=>{
      assert.deepEqual(turn.members.map(m=>m.id),[target.id]);
      assert.deepEqual(turn.seeds.map(s=>s.id),[target.id]);
      if(!old&&f.calls.length===1){
        assert.equal(challenge(turn),undefined);
        assert.equal(turn.draft,undefined);
        return {json:{memories:prior,coverage:[waitingRow(proposal)]}};
      }
      assert.equal(Boolean(turn.draft),path==='review','the recipe must decide which phase sees the draft');
      turns.push(turn);
      return decide(turn,turns.length);
    });
    if(old){
      const response=await old.retry();
      assert.equal(response.statusCode,202,response.body);
      await f.node.memoryPipeline.run(selected.id);
    }else await f.run(selected.id);
    f.check();
    assert.ok(turns.length,'expected the authorized deciding phase to inspect the question');
    const job=await f.node.memoryPipeline.get(selected.id);
    assert.deepEqual(job.authorizedChunks,selected.authorizedChunks);
    assert.deepEqual(job.materialInputs,selected.materialInputs);
    assert.deepEqual(job.configuration,configuration);
    assert.equal((await f.node.materials.get(target.material.id))?.ref,target.material.ref);
    await assertNoOwnerEffects(f,before);
    return job;
  }
  async function resolved(job:Awaited<ReturnType<typeof run>>,state:'checked'|'no_candidates'){
    assert.equal(job.status,'completed',job.errorCode);
    assert.deepEqual(await f.checkpoints(),[target.id]);
    assert.equal(job.batches.length,old?2:1);
    for(const batch of job.batches){
      assert.deepEqual(batch.coverage?.map(m=>[m.id,m.state,m.questionId]),[[target.id,state,undefined]]);
      assert.equal(batch.reviewReceipt?.decision,path==='review'?'independent':'not_required');
      assert.equal(Boolean(batch.reviewReceipt?.reviewRunId),path==='review');
    }
    if(old){
      const current=await old.read();
      assert.equal(current.state,'superseded');
      assert.ok(!current.messages.some(m=>m.role==='user'));
      assert.equal(current.continuationId,undefined);
    }else assert.deepEqual(await f.questions(job.id),[]);
  }
  return {f,target,peer,outside,fact,proposal,old,turns,run,assessments,resolved};
}

for(const path of paths){
  for(const [variant,purpose] of [
    ['past',undefined],['past','attribution'],['quoted',undefined],['fallback',undefined],
  ] as const)test('semantic '+path+' admits '+variant+' / '+(purpose??'untyped')+' and keeps the neutral fact',async t=>{
    const s=await scenario(t,path,variant,{purpose,prior:variant==='past'&&path!=='replay'});
    const job=await s.run(()=>({json:{memories:[s.fact],coverage:[checked()],attributionAssessments:s.assessments()}}));
    await s.resolved(job,'checked');
    assert.equal(s.turns.length,1,'one deciding turn, no extra classifier');
    assertChallenge(s.turns[0],[s.proposal],s.old?.pending);
    const cards=await published(s.f);
    assert.equal(cards.length,1);
    const [card]=cards;
    assert.deepEqual([card.statement,card.uncertainty,card.admission,card.contextPriority],
      [s.fact.statement,s.fact.uncertainty,s.fact.admission,undefined]);
    assert.deepEqual(card.evidence.map(e=>[e.id,e.quote,e.offset]),[[s.target.id,weather,transcript.indexOf(weather)]]);
    assert.ok(card.evidence[0].contentHash&&card.evidence[0].revision);
    for(const batch of job.batches)assert.deepEqual(batch.coverage![0].memoryIds,[card.id]);
  });

  // Vary one surface at a time. A misleading attribution purpose cannot
  // outweigh a contrary judgment, including an obligation in just one answer.
  for(const [variant,purpose,outcome] of [
    ['future',undefined,'owner_decision'],['obligation',undefined,'mixed'],['obligation','attribution','mixed'],
    ['execute',undefined,'external_action'],['disclosure','attribution','permission'],
    ['fallback disclosure',undefined,'permission'],['unclear',undefined,'unclear'],
    ['past',undefined,'unclear'],
  ] as const)test('semantic '+path+' retains '+variant+' / '+(purpose??'untyped')+' on '+outcome,async t=>{
    const s=await scenario(t,path,variant,{purpose});
    // The disposition contradicts an attempted empty completion. If the host
    // requests a repair, the agent can repeat the original question verbatim.
    const job=await s.run((_turn,round)=>({json:{memories:[],attributionAssessments:s.assessments(outcome),
      coverage:[round===1?empty():waitingRow(s.proposal)]}}));
    assert.equal(job.status,'waiting_for_input',job.errorCode);
    assert.equal(job.errorCode,'memory_owner_input_required');
    const [pending,...others]=await s.f.questions(job.id);
    assert.deepEqual(others,[]);
    assert.equal(pending.state,'open');
    if(s.old)assert.deepEqual(await s.old.read(),s.old.pending);
    const q=s.proposal.question;
    assert.deepEqual([pending.prompt,pending.choices,pending.reason,pending.evidence],
      [q.prompt,q.choices,q.reason??s.proposal.reason,q.evidence.map(e=>({...e,ref:s.target.material.ref}))]);
    assert.ok(pending.messages.every(m=>m.role==='assistant'));
    const parent=job.batches[0].coverage![0];
    assert.deepEqual([parent.id,parent.state,parent.questionId],[s.target.id,'needs_owner_input',pending.id]);
    assert.deepEqual(await s.f.checkpoints(),[]);
    assert.deepEqual(await published(s.f),[]);
    assert.ok(s.turns.length<=3,'a protected question cannot trigger a polling loop');
    assertChallenge(s.turns[0],[s.proposal],s.old?.pending);
  });

  for(const purpose of [undefined,'attribution'] as const){
    test('semantic '+path+' explicit empty assessment / '+(purpose??'untyped'),async t=>{
      const s=await scenario(t,path,'past',{purpose});
      const job=await s.run(()=>({json:{memories:[],coverage:[empty()],attributionAssessments:s.assessments()}}));
      await s.resolved(job,'no_candidates');
      assert.equal(job.memoryCount,0);
      assert.equal(s.turns.length,1);
      assertChallenge(s.turns[0],[s.proposal],s.old?.pending);
      assert.deepEqual(await published(s.f),[]);
    });
  }

  // Use a structurally simple question accepted by the prior classifier so
  // these failures isolate completion semantics from the language gate.
  for(const [defect,purpose] of [
    ['bare empty',undefined],['bare empty','attribution'],['coverage only',undefined],['coverage only','attribution'],
    ['assessments only','attribution'],['checked without assessments',undefined],['checked without coverage',undefined],
    ['duplicate','attribution'],['foreign',undefined],['unknown disposition',undefined],['unread','attribution'],
  ] as const){
    test('semantic '+path+' cannot complete from '+defect+' / '+(purpose??'untyped'),async t=>{
      const s=await scenario(t,path,'plain',{purpose});
      const assessments=s.assessments();
      const valid={memories:[],coverage:[empty()],attributionAssessments:assessments};
      const attempts={
        'bare empty':{memories:[]},
        'coverage only':{memories:[],coverage:[empty()]},
        'assessments only':{memories:[],attributionAssessments:assessments},
        'checked without assessments':{memories:[s.fact],coverage:[checked()]},
        'checked without coverage':{memories:[s.fact],attributionAssessments:assessments},
        duplicate:{...valid,attributionAssessments:[...assessments,assessment('T01','permission')]},
        foreign:{...valid,attributionAssessments:[...assessments,assessment('T09')]},
        'unknown disposition':{...valid,attributionAssessments:[{target:'T01',disposition:'approved'},...assessments.slice(1)]},
        unread:{...valid,coverage:[{key:'T01',state:'incomplete',reason:'The final part of this range was unread.'}]},
      };
      const job=await s.run(()=>({json:attempts[defect]}));
      assert.notEqual(job.status,'completed','normal sparse coverage cannot stand in for an assessment');
      assert.deepEqual(await s.f.checkpoints(),[]);
      assert.deepEqual(await published(s.f),[]);
      assert.ok(!job.batches.some(b=>b.status==='completed'&&b.coverage?.some(m=>['checked','no_candidates'].includes(m.state))));
      if(s.old)assert.deepEqual(await s.old.read(),s.old.pending);
      assert.ok(s.turns.length<=4,'invalid verdicts must exhaust the bounded repair budget');
    });
  }

  for(const risk of ['owner commitment','standing preference','single source inference','invented quote'] as const){
    test('semantic '+path+' an attribution-only assessment cannot establish '+risk,async t=>{
      const s=await scenario(t,path,'past');
      const base=neutral(s.target.id,promise);
      const unsafe=risk==='invented quote'?neutral(s.target.id,'Fog lifted by noon.'):
        risk==='single source inference'?{...base,statement:'The owner might have promised to retrieve the buoy. ['+s.target.id+']',
          admission:{...base.admission,attribution:'inferred'}}:
        {...base,statement:(risk==='owner commitment'?'The owner promised to retrieve the buoy.':'The owner prefers all retrievals before low tide.')+' ['+s.target.id+']',
          admission:{...base.admission,layer:'memory',attribution:'user'},...(risk==='standing preference'?{contextPriority:'standing'}:{})};
      const job=await s.run((_turn,n)=>({json:{memories:[n===1?unsafe:s.fact],coverage:[checked()],attributionAssessments:s.assessments()}}));
      await s.resolved(job,'checked');
      assert.ok(s.turns.length>1,'the unsafe attempt must require a repair');
      assert.deepEqual((await published(s.f)).map(c=>[c.statement,c.admission.attribution,c.evidence.map(e=>e.quote)]),
        [[s.fact.statement,'observed',[weather]]]);
      assert.deepEqual(await s.f.node.memories.list({layer:'memory',status:'published'}),[]);
    });
  }

  test('semantic '+path+' requires actual delivery of a distinct original before publishing a tentative match',async t=>{
    const s=await scenario(t,path,'past',{peer:true}),peer=s.peer!;
    const outside=s.outside!;
    const possible={...neutral(s.target.id,promise),title:'Possible voice on deck',
      statement:'The relief navigator may have promised to retrieve the copper buoy. ['+s.target.id+'] ['+peer.id+']',
      admission:{layer:'observation',attribution:'inferred',scope:'Only the promise on the outbound crossing',reason:'Two independent accounts'},
      uncertainty:'The watch log supports a possible match but the microphone was shared.',
      evidence:[{id:s.target.id,quote:promise},{id:peer.id,quote:log}]};
    let guessed=false,read=false;
    const job=await s.run(turn=>{
      assert.ok(!turn.wire.includes(outside.text));
      if(!turn.results.length)return {tool:'context_evidence_catalog',args:{offset:0,length:8}};
      assert.ok(turn.results[0].includes(peer.id)&&!turn.results[0].includes(outside.id));
      assert.ok(!turn.results[0].includes(log));
      if(!guessed)guessed=true;
      else if(!turn.results.some(r=>r.includes(log)))return {tool:'context_evidence',args:range(peer)};
      else read=true;
      return {json:{memories:[possible],coverage:[checked()],attributionAssessments:s.assessments()}};
    });
    assert.ok(guessed&&read,'a guessed quotation and a catalog entry cannot supply a read receipt');
    await s.resolved(job,'checked');
    const [card,...extra]=await published(s.f);
    assert.deepEqual(extra,[]);
    assert.deepEqual([card.admission,card.statement,card.uncertainty],[possible.admission,possible.statement,possible.uncertainty]);
    assert.deepEqual(card.evidence.map(({id,quote})=>({id,quote})),possible.evidence);
    assert.ok(card.evidence.every(e=>e.revision&&e.contentHash));
  });
}

for(const path of ['direct','review'] as const){
  test('semantic '+path+' independently supported observations survive an honest mixed disposition',async t=>{
    const s=await scenario(t,path,'obligation',{prior:true});
    const job=await s.run(()=>({json:{memories:[s.fact],coverage:[waitingRow(s.proposal)],
      attributionAssessments:s.assessments('mixed')}}));
    assert.equal(job.status,'waiting_for_input',job.errorCode);
    assertChallenge(s.turns[0],[s.proposal]);
    const [pending,...extra]=await s.f.questions(job.id);
    assert.deepEqual(extra,[]);
    assert.equal(pending.state,'open');
    assert.deepEqual(pending.choices,s.proposal.question.choices);
    const [row]=job.batches[0].coverage!;
    assert.deepEqual([row.state,row.questionId],['needs_owner_input',pending.id]);
    const cards=await published(s.f);
    assert.deepEqual(cards.map(c=>[c.statement,c.admission,c.evidence.map(e=>e.quote)]),[[s.fact.statement,s.fact.admission,[weather]]]);
    assert.deepEqual(row.memoryIds,[cards[0].id]);
    assert.deepEqual(await s.f.checkpoints(),[]);
  });

  test('semantic '+path+' automatic model exclusion fences a late, fully assessed result',async t=>{
    const f=await autonomyFixture(t),{node}=f,p=node.memoryPipeline;
    if(path==='review')await node.memoryRecipeSettings.configure({sourceId:f.sourceId,recipes:[RANGE_SELECTION_PERSONAL_RECIPE]});
    const a=await ingestMessage(f,'crossing',transcript),q=offer(a.id);
    assert.equal(await node.sourcePipelines.drainMemory({
      create:input=>p.create(input),state:id=>p.state(id),cancel:(id,options)=>p.cancel(id,options),run:async()=>{},
    },true),1);
    const [selected]=await p.list(),before=await permissions(f);
    assert.equal(selected.automaticGrants?.length,1);
    const release=deferred();
    f.respond(async()=>{
      if(f.calls.length===1)return {json:{memories:[],coverage:[waitingRow(q)]}};
      await release.promise;
      return {json:{memories:[neutral(a.id)],coverage:[checked()],attributionAssessments:[assessment('T01')]}};
    });
    const work=p.run(selected.id);
    try{
      let settle;
      try{
        await t.waitFor(()=>assert.equal(f.calls.length,2),{timeout:10_000});
        assert.equal(Boolean(f.calls[1].draft),path==='review');
        settle=await excludeInFlight(f,selected.id,before.model.revision);
      }finally{release.resolve();}
      const job=await settle();
      assert.notEqual(job.status,'completed');
      assert.equal(f.calls.length,2);
      assert.deepEqual(await f.checkpoints(),[]);
      assert.deepEqual(await published(f),[]);
      assert.deepEqual(await f.questions(job.id),[]);
      await assertNoOwnerEffects(f,{...before,model:{...before.model,revision:before.model.revision+1,excludedSourceIds:[f.sourceId]}});
      assertChallenge(f.calls[1],[q]);
    }finally{
      await p.cancel(selected.id);
      await work;
    }
  });

  test('semantic '+path+' a missing second assessment must be repaired against both original proposals',async t=>{
    const f=await autonomyFixture(t),a=await f.add('bow',transcript),b=await f.add('helm','Second recording. '+transcript);
    const selected=await f.create([a,b],[],path==='review'?RANGE_SELECTION_PERSONAL_RECIPE:undefined);
    assert.equal(selected.batches.length,1);
    const before=await permissions(f);
    const proposals=selected.batches[0].coverage!.map(m=>offer(m.id,m.id===a.id?'quoted':'fallback'));
    const fact=neutral(a.id),turns:Turn[]=[];
    f.respond(turn=>{
      const first=memoryTargetAnchor(turn.members.findIndex(m=>m.id===a.id));
      const second=memoryTargetAnchor(turn.members.findIndex(m=>m.id===b.id));
      if(f.calls.length===1)return {json:{memories:[fact],coverage:proposals.map((q,i)=>waitingRow(q,memoryTargetAnchor(i)))}};
      turns.push(turn);
      return {json:{memories:[fact],coverage:[empty(second),checked(first)],
        attributionAssessments:turns.length===1?[assessment(first)]:[assessment(second),assessment(first)]}};
    });
    const job=await f.run(selected.id);
    assert.equal(job.status,'completed',job.errorCode);
    assert.equal(turns.length,2,'complete coverage alone must not consume the other question');
    for(const turn of turns){
      assert.equal(Boolean(turn.draft),path==='review');
      assertChallenge(turn,proposals);
    }
    const members=job.batches[0].coverage!;
    assert.equal(members.find(m=>m.id===a.id)?.state,'checked');
    assert.equal(members.find(m=>m.id===b.id)?.state,'no_candidates');
    assert.deepEqual(await f.questions(job.id),[]);
    assert.deepEqual(await f.checkpoints(),[a.id,b.id].sort());
    assert.deepEqual((await published(f)).map(c=>[c.statement,c.uncertainty]),[[fact.statement,fact.uncertainty]]);
    await assertNoOwnerEffects(f,before);
  });

  test('semantic '+path+' a peer assessment cannot override a decision, permission, action or passage declaration',async t=>{
    const f=await autonomyFixture(t);
    const protectedOffers=new Map<string,MemoryOwnerQuestion>();
    const targets=[await f.add('speaker',transcript)];
    for(const kind of ['decision','permission','external_action','declaration'] as const){
      const target=await f.add(kind,kind+' log. '+transcript);
      const proposal=offer(target.id,kind==='external_action'?'execute':kind==='permission'?'disclosure':'future',
        kind==='declaration'?'decision':kind).question;
      if(kind==='declaration'){
        proposal.prompt='Do you personally claim this exact passage as your own words?';
        proposal.choices=[{id:'affirm',declaration:'my_words'},{id:'deny',declaration:'not_my_words'}];
      }
      protectedOffers.set(target.id,proposal);
      targets.push(target);
    }
    const selected=await f.create(targets,[],path==='review'?RANGE_SELECTION_PERSONAL_RECIPE:undefined);
    assert.equal(selected.batches.length,1);
    const before=await permissions(f);
    const [speaker]=targets,proposed=offer(speaker.id);
    let attempts=0;
    f.respond(turn=>{
      const key=(id:string)=>memoryTargetAnchor(turn.members.findIndex(m=>m.id===id));
      const keep=[...protectedOffers].map(([id,question])=>waitingRow({question},key(id)));
      if(f.calls.length===1)return {json:{memories:[],coverage:[waitingRow(proposed,key(speaker.id)),...keep]}};
      assert.equal(Boolean(turn.draft),path==='review');
      // Attempt to erase every owner choice with a forged unanimous result.
      if(++attempts===1)return {json:{memories:[],coverage:targets.map(m=>empty(key(m.id))),
        attributionAssessments:targets.map(m=>assessment(key(m.id)))}};
      return {json:{memories:[],coverage:[empty(key(speaker.id)),...keep],attributionAssessments:[assessment(key(speaker.id))]}};
    });
    const job=await f.run(selected.id);
    assert.equal(job.status,'waiting_for_input',job.errorCode);
    assert.equal(job.errorCode,'memory_owner_input_required');
    assert.ok(attempts>=2);
    const questions=await f.questions(job.id);
    assert.equal(questions.length,protectedOffers.size);
    const calls=f.calls.length;
    for(const [id,q] of protectedOffers){
      const row=job.batches[0].coverage!.find(m=>m.id===id)!;
      assert.equal(row.state,'needs_owner_input');
      assert.deepEqual(row.question,JSON.parse(JSON.stringify(q)));
      const pending=questions.find(p=>p.id===row.questionId)!;
      assert.equal(pending.state,'open');
      assert.deepEqual([pending.prompt,pending.reason,pending.evidence.map(e=>[e.id,e.quote])],
        [q.prompt,q.reason,q.evidence.map(e=>[e.id,e.quote])]);
      if(q.choices.some(c=>'declaration' in c)){
        assert.deepEqual(pending.choices.map(c=>c.id),['affirm','deny']);
        assert.ok(pending.choices.every(c=>c.answer&&c.answer===c.label));
      }else assert.deepEqual(pending.choices,q.choices);
      const old=commands(f,job.id,pending),denied=await old.retry();
      assert.equal(denied.statusCode,409,denied.body);
      assert.deepEqual(await old.read(),pending);
    }
    assert.equal(f.calls.length,calls);
    assert.deepEqual(await f.checkpoints(),[speaker.id]);
    assert.deepEqual(await published(f),[]);
    await assertNoOwnerEffects(f,before);
  });

  test('semantic '+path+' ordinary extraction still uses the selected recipe without an assessment',async t=>{
    const f=await autonomyFixture(t),a=await f.add('weather',transcript);
    f.respond(turn=>{
      assert.equal(challenge(turn),undefined);
      return {json:{memories:[neutral(a.id)]}};
    });
    const job=await f.run((await f.create([a],[],path==='review'?RANGE_SELECTION_PERSONAL_RECIPE:undefined)).id);
    assert.equal(job.status,'completed',job.errorCode);
    assert.deepEqual(f.calls.map(turn=>Boolean(turn.draft)),path==='review'?[false,true]:[false]);
    assert.deepEqual(await f.checkpoints(),[a.id]);
    assert.equal(job.memoryCount,1);
  });
}

test('semantic an independent reviewer can raise and then resolve its own untyped proposal',async t=>{
  const f=await autonomyFixture(t),a=await f.add('radio',transcript),q=offer(a.id,'fallback');
  const selected=await f.create([a],[],RANGE_SELECTION_PERSONAL_RECIPE);
  const before=await permissions(f);
  f.respond(turn=>{
    if(!turn.draft)return {json:{memories:[]}};
    if(f.calls.length===2)return {json:{memories:[],coverage:[waitingRow(q)]}};
    return {json:{memories:[neutral(a.id)],coverage:[checked()],attributionAssessments:[assessment('T01')]}};
  });
  const job=await f.run(selected.id);
  assert.equal(job.status,'completed',job.errorCode);
  assert.deepEqual(f.calls.map(turn=>Boolean(turn.draft)),[false,true,true]);
  assertChallenge(f.calls[2],[q]);
  assert.equal(job.batches[0].reviewReceipt?.decision,'independent');
  assert.deepEqual(await f.questions(job.id),[]);
  assert.deepEqual((await published(f)).map(m=>m.statement),[neutral(a.id).statement]);
  assert.deepEqual(await f.checkpoints(),[a.id]);
  await assertNoOwnerEffects(f,before);
});
