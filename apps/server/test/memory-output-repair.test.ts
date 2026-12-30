import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import type {MemoryJobDetail} from '../src/memory-pipeline.js';
import {RANGE_SELECTION_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {autonomyFixture,dialogue,fact,observation,question,quote,range} from './fixtures/memory-autonomy.js';
import {ingestMessage,published} from './fixtures/memory-attribution-review.js';
import {waiting} from './fixtures/memory-historical-wait.js';
import {assessment,assertChallenge,assertNoOwnerEffects,checked,permissions} from './fixtures/memory-semantic.js';

const marker='PRIVATE_FIXTURE';
const refs=Array.from({length:9},(_,i)=>marker+i);
const finding='The 🟠 lens passed.';
const prefix=dialogue+' 🔬 ';
const votes=[assessment('T01'),assessment('presented')];
const patch=(path:string,value:unknown)=>({path,value});

// Only the historical wait is seeded. The retry command, HTTP Direct Host,
// extraction, review receipt, publication and question retirement are real.
async function replay(t:TestContext,repeated=false,limitedAt?:number){
  const f=await autonomyFixture(t);
  const old=await waiting(t,f,'lens',{text:prefix+finding+(repeated?' '+finding:''),memories:id=>[observation(id)]});
  const original=(await f.api('GET','/api/memory-jobs/'+old.job.id)).json<MemoryJobDetail>();
  const {id}=old.a,prior=await published(f),before=await permissions(f);
  assert.equal(prior.length,1);
  const keep=observation(id),extra=observation(id,finding);
  const good={memories:[keep,extra],coverage:[checked('T01',[0,1])],attributionAssessments:votes};
  const withSpan=(span:object)=>({...good,memories:[keep,{...extra,evidence:[span]}]});
  const run=async(...answers:unknown[])=>{
    f.respond(turn=>{
      assertChallenge(turn,[question(id)],old.pending);
      assert.deepEqual(turn.members.map(m=>m.id),[id]);
      assert.ok(f.calls.length<=3,'the replay budget is one initial response and two repairs');
      return {json:answers[Math.min(f.calls.length,answers.length)-1],finishReason:f.calls.length===limitedAt?'length':undefined};
    });
    const accepted=await old.retry();
    assert.equal(accepted.statusCode,202,accepted.body);
    await f.node.memoryPipeline.run(old.job.id);
    f.check();
    const response=await f.api('GET','/api/memory-jobs/'+old.job.id);
    assert.equal(response.statusCode,200,response.body);
    const job=response.json<MemoryJobDetail>();
    assert.deepEqual(job.authorizedChunks,original.authorizedChunks);
    assert.deepEqual(job.configuration,original.configuration);
    const [parent,child]=job.batches;
    assert.equal(job.batches.length,2);
    assert.equal(child.attempts,1);
    assert.deepEqual(child.evidenceRanges,[range(old.a)]);
    assert.deepEqual(parent.reviewReceipt,original.batches[0].reviewReceipt);
    assert.deepEqual(await f.node.memories.get(prior[0].id),prior[0]);
    await assertNoOwnerEffects(f,before);
    return {job,parent,child};
  };
  async function held(...answers:unknown[]){
    const {job,parent,child}=await run(...answers);
    assert.deepEqual([job.status,job.errorCode,child.status],['waiting_for_input','memory_owner_input_required','failed']);
    assert.deepEqual(parent.coverage,original.batches[0].coverage);
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await f.questions(job.id),[old.pending]);
    assert.deepEqual(await published(f),prior);
    assert.deepEqual(child.memoryIds,[]);
    assert.deepEqual(await f.checkpoints(),[]);
    return {job,child};
  }
  async function completed(calls:number,...answers:unknown[]){
    const {job,parent,child}=await run(...answers);
    assert.deepEqual([job.status,child.status,f.calls.length],['completed','completed',calls]);
    assert.equal(job.priorValidationFailure,undefined);
    assert.equal((await old.read()).state,'superseded');
    assert.deepEqual(await f.checkpoints(),[id]);
    const cards=await published(f);
    assert.deepEqual(cards.map(c=>c.statement).sort(),good.memories.map(c=>c.statement).sort());
    const added=cards.find(c=>c.id!==prior[0].id)!;
    assert.deepEqual([added.admission.layer,added.admission.attribution],['observation','observed']);
    assert.deepEqual(added.evidence.map(e=>[e.id,e.quote,e.offset,e.length]),[[id,finding,prefix.length,finding.length]]);
    assert.equal(added.reviewReceipt?.decision,'not_required');
    assert.deepEqual(JSON.parse(JSON.stringify(added.reviewReceipt)),child.reviewReceipt);
    assert.equal(child.evaluation?.resultHash,added.reviewReceipt.resultHash);
    for(const batch of [parent,child]){
      assert.equal(batch.coverage![0].state,'checked');
      assert.deepEqual([...batch.coverage![0].memoryIds].sort(),[prior[0].id,added.id].sort());
    }
    return child;
  }
  return {id,f,good,keep,extra,withSpan,completed,held};
}

for(const variant of ['canonical','equivalent','wrong UTF-16','overflow then unique'] as const){
  test('replay publishes the exact observation once / '+variant,async t=>{
    const r=await replay(t);
    const wrong=r.withSpan({id:r.id,quote:finding,offset:[...prefix].length,
      ...(variant==='wrong UTF-16'?{length:[...finding].length}:{})});
    const equivalent={...r.good,coverage:[{key:' member_0 ',state:' checked '}],
      memories:[r.keep,{...r.extra,admission:{...r.extra.admission,attribution:' observed '}}]};
    const overflow={...r.good,coverage:[{...r.good.coverage[0],contextRefs:refs}]};
    const child=variant==='overflow then unique'
      ?await r.completed(2,overflow,wrong,r.withSpan({id:r.id,quote:marker}))
      :await r.completed(1,variant==='canonical'?r.good:variant==='equivalent'?equivalent:wrong);
    assert.equal(child.validationFailures?.length??0,variant==='overflow then unique'?1:0);
    if(variant==='overflow then unique')assert.partialDeepStrictEqual(child.validationFailures![0],{
      origin:'memory',repairAttempt:0,repairLimit:2,terminal:false,details:{fieldPath:'coverage[0].contextRefs',maxItems:8},
    });
  });
}

for(const scenario of ['key and state','anchor','missing vote','overflow then ambiguous'] as const){
  test('three completed outputs leave one actionable diagnosis per rejection / '+scenario,async t=>{
    const r=await replay(t,scenario==='overflow then ambiguous');
    const {f,id,good,keep}=r;
    await f.node.diagnostics.configure({enabled:true,level:'warn',debug:false,traceEnabled:false});
    const owner={...observation(id,quote,'The owner tested the lens.'),
      admission:{...keep.admission,layer:'memory',attribution:'user'}};
    const unsafe={...good,memories:[keep,owner]};
    const badQuestion={...question(id).question,purpose:'attribution',choices:[{id:'mine',declaration:'my_words'}]};
    // Two distinct ways to reach host_validation without a MemoryStore error.
    // Neither is an inference about the unknown cause in the historical run.
    const anchor=r.withSpan({anchor:marker});
    const missing={...good,attributionAssessments:[votes[0]]};
    const cases={
      'key and state':[
        {...unsafe,coverage:[{key:marker,state:marker}]},unsafe,
        {...good,coverage:[{key:'T01',state:'needs_owner_input',question:badQuestion}]},
      ],
      anchor:[anchor,anchor,anchor],
      'missing vote':[missing,missing,missing],
      'overflow then ambiguous':[
        {...good,coverage:[{...good.coverage[0],contextRefs:refs}]},
        r.withSpan({id,quote:finding,offset:[...prefix].length}),r.withSpan({id,quote:marker}),
      ],
    };
    const {job,child}=await r.held(...cases[scenario]);
    assert.equal(f.calls.length,3);
    assert.equal(child.errorCode,'invalid_model_output');
    const failures=child.validationFailures??[],receipt=child.failureReceipt;
    assert.equal(receipt?.causeCode,'host_validation');
    assert.ok(receipt?.runId);
    const logs=f.node.diagnostics.events().items.filter(e=>e.event==='agent.memory_validation_failed'&&e.batchId===child.id);
    const page=await f.api('GET','/api/memory-jobs');
    assert.equal(page.statusCode,200);
    const summary=page.json().items.find((item:{id:string})=>item.id===job.id);
    assert.doesNotMatch(JSON.stringify({failures,receipt,logs,prior:summary.priorValidationFailure}),
      /PRIVATE_FIXTURE|amber lens|owner tested|lens passed|SPEAKER_|"feedback"|"prompt"|"quote":/);
    assert.equal(failures.length,3,'identical failures in successive responses are separate attempts');
    assert.deepEqual(job.priorValidationFailure,{...failures[2],batchId:child.id,batchIndex:child.index});
    assert.deepEqual(summary.priorValidationFailure,job.priorValidationFailure);
    const origin=scenario==='anchor'?'parser':scenario==='missing vote'?'attribution':'memory';
    assert.equal(logs.length,3);
    for(const [i,failure] of failures.entries()){
      const step={origin,attempt:1,repairAttempt:i,repairLimit:2,terminal:i===2,runId:receipt.runId};
      assert.partialDeepStrictEqual(failure,{...step,phase:'extract'});
      assert.partialDeepStrictEqual(logs[i],{...step,validationCode:failure.code,validationPhase:'extract',jobId:job.id});
      assert.equal(logs[i].problem,failure.details?.problem);
      assert.equal(logs[i].fieldPath,failure.details?.fieldPath);
    }
    if(scenario==='key and state'){
      assert.deepEqual(failures[0].details?.schemaIssues?.map(i=>i.fieldPath),['coverage[0].key','coverage[0].state']);
      assert.partialDeepStrictEqual(failures[1],{code:'scope',details:{candidateIndex:1,problem:'ambiguous_attribution'}});
      assert.partialDeepStrictEqual(failures[2].details,{fieldPath:'coverage[0].question',problem:'invalid_declaration'});
    }else if(scenario==='overflow then ambiguous'){
      assert.partialDeepStrictEqual(failures[0].details,{fieldPath:'coverage[0].contextRefs',maxItems:8,problem:'too_big'});
      assert.equal(failures[0].details?.candidateIndex,undefined,'a coverage row is not a candidate');
      assert.ok(['quote_ambiguous','quote_offset_mismatch'].includes(failures[1].code));
      assert.partialDeepStrictEqual(failures[2],{code:'quote_not_found',details:{candidateIndex:1,spanIndex:0}});
    }else{
      const problem=scenario==='anchor'?'invalid_anchor':'missing_assessment';
      assert.deepEqual(failures.map(row=>row.details?.problem),[problem,problem,problem]);
    }
  });
}

for(const veto of [false,true])test('a parser rejection cannot erase an earlier '+(veto?'owner veto':'attribution-only vote'),async t=>{
  const r=await replay(t);
  const bad={...r.withSpan({anchor:marker}),attributionAssessments:[votes[0],assessment('presented',veto?'permission':'attribution_only')]};
  if(veto)await r.held(bad,r.good,r.good);
  else await r.completed(2,bad,r.good);
});

// Reuse the existing conversation patch vocabulary. Paths are the Host's
// frozen slots. Neither an omitted row nor a patch can select another slot.
for(const phase of ['extract','review','manual'] as const)for(const clean of [true,false]){
  test('independent Memory results / '+phase+(clean?' / clean':' / mixed schema, quote and attribution repairs'),async t=>{
    const f=await autonomyFixture(t),text=prefix+finding+' The lamp cooled.';
    const a=phase==='manual'?await ingestMessage(f,'log',text):await f.add('log',text);
    const {id}=a,first=observation(id),second=observation(id,finding),keep=observation(id,'The lamp cooled.');
    const third=observation(id,quote,'An unidentified participant reported testing the amber lens.');
    const invalid=[
      {...first,title:null},{...second,evidence:[{id,quote:marker}]},
      {...third,statement:'The owner tested the amber lens. ['+id+']',admission:{...third.admission,attribution:'user',layer:'memory'}},
      keep,
    ];
    const fixes=[patch('memories[0].title',first.title),patch('memories[1].evidence[0]',second.evidence[0]),patch('memories[2]',third)];
    const expected=[first,second,third,keep];
    const answers:unknown[]=clean?[{memories:expected}]:[{memories:invalid},{patches:fixes.slice(0,2)},{patches:fixes.slice(2)}];
    // Only the ordinary manual request uses the third existing repair here.
    // A malformed middle response cannot roll back either accepted field.
    if(!clean&&phase==='manual')answers.splice(2,0,{patches:[fixes[2],fixes[2]]});
    const prompts:string[]=[];
    function checkPrompts(){
      if(clean)return assert.deepEqual(prompts,[]);
      assert.match(prompts[0],/patches/);
      for(const {path} of fixes)assert.ok(prompts[0].includes(path),path);
      for(const code of ['invalid_type','quote_not_found','ambiguous_attribution'])assert.ok(prompts[0].includes(code),code);
      assert.doesNotMatch(prompts.join(''),/PRIVATE_FIXTURE|The lamp cooled|memories\[3\]/);
      assert.equal(prompts.length,answers.length-1);
      for(const prompt of prompts.slice(1)){
        assert.doesNotMatch(prompt,/memories\[[01]\]/);
        assert.match(prompt,/memories\[2\]/);
      }
    }
    let n=0;
    f.respond(async turn=>{
      if(phase==='review'&&!turn.draft)return {json:{memories:[keep]}};
      if(n){
        assert.deepEqual(await published(f),[]);
        assert.deepEqual(await f.checkpoints(),[]);
        prompts.push(JSON.parse(turn.wire).messages.at(-1).content);
      }
      const value=answers[Math.min(n++,answers.length-1)];
      return {json:phase==='manual'?{answer:value,citationIds:[id]}:value};
    });
    if(phase==='manual'){
      const response=await f.api('POST','/api/memories/extract',{});
      f.check();
      checkPrompts();
      assert.equal(response.statusCode,200,response.body);
    }else{
      const selected=await f.create([a],[],phase==='review'?RANGE_SELECTION_PERSONAL_RECIPE:undefined);
      const done=await f.run(selected.id);
      checkPrompts();
      assert.equal(done.status,'completed',done.errorCode);
      assert.deepEqual(await f.checkpoints(),[id]);
      const batch=done.batches[0],history=batch.validationFailures??[];
      const run=phase==='review'?batch.reviewReceipt?.reviewRunId:batch.reviewReceipt?.draftRunId;
      assert.ok(run);
      assert.deepEqual(history.map(row=>[row.phase,row.runId]),clean?[]:[[phase,run],[phase,run]]);
      history.forEach((failure,i)=>assert.partialDeepStrictEqual(failure,{origin:'memory',repairAttempt:i,repairLimit:3,terminal:false}));
      assert.equal(batch.evaluation?.selectedCandidates,4);
      assert.deepEqual([...batch.coverage![0].memoryIds].sort(),[...done.memoryIds].sort());
    }
    assert.equal(f.calls.length,answers.length+Number(phase==='review'));
    const cards=await published(f);
    assert.deepEqual(cards.map(c=>c.statement).sort(),expected.map(c=>c.statement).sort());
    assert.ok(cards.every(c=>c.admission.attribution==='observed'&&c.reviewReceipt?.decision===(phase==='review'?'independent':'not_required')));
    assert.deepEqual(cards.map(c=>c.evidence[0].quote).sort(),[fact,finding,quote,'The lamp cooled.'].sort());
  });
}

for(const invalid of [false,true])test('replay retains an earlier field repair and rejects a stale write / '+invalid,async t=>{
  const r=await replay(t),{good,extra,keep,id}=r;
  const first={...good,memories:[keep,{...extra,title:null,evidence:[{id,quote:marker}]}]};
  const title=patch('memories[1].title',extra.title),proof=patch('memories[1].evidence[0]',extra.evidence[0]);
  const second={patches:[title]};
  if(invalid){
    const {child}=await r.held(first,second,{patches:[proof,{...title,value:'Changed'}]});
    assert.equal(r.f.calls.length,3);
    assert.partialDeepStrictEqual(child.validationFailures?.at(-1),{origin:'repair',repairAttempt:2,terminal:true});
  }else{
    const child=await r.completed(3,first,second,{patches:[proof]});
    assert.deepEqual(child.validationFailures?.map(e=>e.code),['schema','quote_not_found']);
  }
});

for(const delivered of [true,false])test('repair requires actual context delivery / '+delivered,async t=>{
  const f=await autonomyFixture(t),a=await f.add('trial',dialogue),b=await f.add('index','🔬 '+finding,'authored');
  const keep=observation(a.id),linked={...observation(a.id,quote,'The lens test was reported. ['+b.id+']'),
    evidence:[{id:a.id,quote},{id:b.id,quote:finding,offset:2}]};
  const initial={memories:[keep,{...linked,title:null}],evidenceReadRanges:[range(b)]};
  let sent=false;
  f.respond(turn=>{
    if(delivered&&!turn.results.length)return {tool:'context_evidence',args:range(b)};
    assert.deepEqual(turn.seeds.map(seed=>seed.id),[a.id]);
    assert.equal(turn.results.some(page=>page.includes(finding)),delivered);
    if(!sent){sent=true;return {json:initial};}
    return {json:{patches:[patch('memories[1].title',linked.title)]}};
  });
  const job=await f.run((await f.create([a],[b])).id);
  assert.ok(sent);
  if(!delivered){
    assert.equal(job.status,'failed');
    assert.deepEqual(await published(f),[]);
    assert.deepEqual(await f.checkpoints(),[]);
    return;
  }
  assert.deepEqual([job.status,f.calls.length],['completed',3]);
  assert.deepEqual(await f.checkpoints(),[a.id]);
  const cards=await published(f);
  assert.equal(cards.length,2);
  const card=cards.find(c=>c.statement===linked.statement)!;
  assert.deepEqual(card.evidence.map(e=>[e.id,e.offset]),[[a.id,dialogue.indexOf(quote)],[b.id,3]]);
  const links=await f.node.store.db.all<{target_id:string}>(
    "SELECT target_id FROM evidence_links WHERE owner_type='memory_batch' AND owner_id=$1 AND role='evidence'",[job.batches[0].id]);
  assert.ok(links.some(row=>row.target_id===b.id));
  await f.node.materials.forget(b.material.id);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.deepEqual((await published(f)).map(c=>c.statement),[keep.statement]);
});

for(const last of ['patch','full'])for(const veto of [false,true]){
 test('repair review 4 / vote patch at output limit / '+last+' / veto '+veto,async t=>{
  const r=await replay(t,false,2);
  const partial={...r.good,attributionAssessments:[votes[0]]};
  const edit=(rows:typeof votes)=>({patches:[patch('attributionAssessments',rows)]});
  const limited=edit([votes[0],assessment('presented',veto?'permission':'attribution_only')]);
  const chain=[partial,limited,last==='patch'?edit(votes):r.good];
  const child=veto?(await r.held(...chain)).child:await r.completed(3,...chain);
  assert.equal(r.f.calls.length,3,'a length-limited answer is never accepted');
  assert.equal(child.validationFailures?.[0].details?.problem,'missing_assessment');
  assert.equal(child.validationFailures?.[1].details?.problem,'output_limit');
 });
}

for(const mode of ['explicit','combined','sequential','rewrite']){
  test('repair review 9 / partial assessment and explicit coverage / '+mode,async t=>{
    const r=await replay(t),{good}=r;
    const partial={memories:good.memories,attributionAssessments:[votes[0]]};
    const votesOnly={patches:[patch('attributionAssessments',votes)]};
    if(mode==='explicit')await r.completed(2,{...partial,coverage:good.coverage},votesOnly);
    if(mode==='combined')await r.completed(2,partial,good);
    if(mode==='sequential')await r.completed(3,partial,votesOnly,good);
    if(mode==='rewrite'){
      const changed={...good,memories:[{...r.keep,title:'Unrelated change'},r.extra]};
      await r.held(partial,votesOnly,changed);
    }
  });
}

function permissionRow(id:string,proof:string){
  return {key:'T01',state:'needs_owner_input',question:{
    purpose:'permission',prompt:'May I share this passage with the trial team?',reason:'Sharing requires permission.',
    choices:[{id:'private',label:'Keep private',answer:'Keep the passage private.'}],evidence:[{id,quote:proof}],
  }};
}

for(const mode of ['proof only','missing question','changed patch','changed fallback']){
  test('repair review 5 / preserve the owner decision / '+mode,async t=>{
    const f=await autonomyFixture(t),a=await f.add('trial',dialogue),before=await permissions(f);
    const row=permissionRow(a.id,quote),initial=mode==='missing question'?{...row,question:undefined}:permissionRow(a.id,marker);
    const changed={...row.question,purpose:'decision',prompt:'Which trial should be repeated?',reason:'Select a trial.',choices:[]};
    const fix={patches:[patch('coverage[0].question',row.question)]};
    const answers:unknown[]=[{memories:[],coverage:[initial]}];
    if(mode==='changed patch')answers.push({patches:[patch('coverage[0].question',changed)]});
    if(mode==='changed fallback')answers.push({memories:[],coverage:[{...row,question:changed}]});
    answers.push(mode==='missing question'?{memories:[],coverage:[row]}:fix);
    f.respond(()=>({json:answers[Math.min(f.calls.length,answers.length)-1]}));
    const job=await f.run((await f.create([a])).id);
    const first=job.batches[0].validationFailures?.[0];
    assert.equal(first?.code,mode==='missing question'?'schema':'quote_not_found');
    assert.match(first?.details?.fieldPath??'',/^coverage\[0\](?:\.question\b|$)/);
    assert.deepEqual([job.status,f.calls.length],['waiting_for_input',answers.length]);
    const pending=await f.questions(job.id),stored=job.batches[0].coverage![0];
    assert.deepEqual(pending.map(q=>q.prompt),[row.question.prompt]);
    assert.equal(stored.questionId,pending[0].id);
    assert.deepEqual(stored.question,row.question);
    assert.deepEqual(await published(f),[]);
    assert.deepEqual(await f.checkpoints(),[]);
    await assertNoOwnerEffects(f,before);
  });
}

for(const [drop,emptyOffset] of [[false,undefined],[true,undefined],[false,0],[false,4]] as const)
test('repair review 6 / strict anchor failure and a sibling permission / '+(emptyOffset===undefined?'drop '+drop:'empty quote '+emptyOffset+' to 0'),async t=>{
  const f=await autonomyFixture(t),a=await f.add('one',fact),b=await f.add('two',finding);
  const before=await permissions(f),sources=new Map([[a.id,a.text],[b.id,b.text]]);
  f.respond(turn=>{
    assert.equal(turn.members.length,2);
    const [one,two]=turn.members;
    const good=observation(two.id,sources.get(two.id)!);
    if(drop&&f.calls.length>1)return {json:{memories:[]}};
    const delivered=turn.seeds.find(seed=>seed.id===two.id)?.anchoredText;
    const match=delivered?.match(/^\[(S\d+)\] (.+)$/u);
    assert.ok(match);
    assert.equal(match[2],sources.get(two.id));
    const proof=emptyOffset===undefined?{anchor:match[1],quote:'mistyped'}:{anchor:match[1],quote:'',offset:emptyOffset};
    const invalid={...good,evidence:[proof]};
    return {json:{memories:[f.calls.length===1?invalid:good],coverage:[permissionRow(one.id,sources.get(one.id)!)]}};
  });
  const job=await f.run((await f.create([a,b])).id);
  assert.equal(job.batches.length,1);
  assert.partialDeepStrictEqual(job.batches[0].validationFailures?.[0],{origin:'parser',details:{problem:'invalid_anchor'}});
  await assertNoOwnerEffects(f,before);
  // Both empty quotes get the same exact whole-segment replacement at zero.
  const moved=emptyOffset!==undefined&&emptyOffset!==0;
  if(drop||moved){
    if(moved)assert.partialDeepStrictEqual(job.batches[0].validationFailures?.at(-1),
      {origin:'repair',terminal:true,details:{problem:'invalid_patch'}});
    assert.equal(job.status,'failed');
    assert.deepEqual(await f.checkpoints(),[]);
    assert.deepEqual(await published(f),[]);
    assert.deepEqual(await f.questions(job.id),[]);
  }else{
    assert.deepEqual([job.status,f.calls.length],['waiting_for_input',2]);
    assert.deepEqual((await f.questions(job.id)).map(q=>q.prompt),[permissionRow(a.id,fact).question.prompt]);
    const [one,two]=f.calls[0].members;
    assert.deepEqual(job.batches[0].coverage?.map(c=>[c.id,c.state]),[[one.id,'needs_owner_input'],[two.id,'checked']]);
    assert.deepEqual(job.batches[0].coverage?.[0].question,permissionRow(one.id,sources.get(one.id)!).question);
    const cards=await published(f);
    assert.deepEqual(cards.map(c=>c.evidence[0].id),[two.id]);
    assert.deepEqual(cards[0].evidence.map(e=>[e.quote,e.offset]),[[sources.get(two.id),0]]);
  }
});

for(const mode of ['clean','incremental','full','rewrite']){
  test('repair review 7 / semantic rejection after supplying admission / '+mode,async t=>{
    const f=await autonomyFixture(t),a=await f.add('trial',dialogue),keep=observation(a.id);
    const safe=observation(a.id,quote,'An unidentified speaker reported testing the amber lens.');
    const personal={...safe,statement:'The owner tested the amber lens. ['+a.id+']'};
    const admission={...safe.admission,layer:'memory',attribution:'user'};
    const good={memories:[safe,keep]};
    const answers:unknown[]=[{memories:[{...personal,admission:undefined},keep]},
      {patches:[patch('memories[0].admission',admission)]}];
    if(mode==='rewrite')answers.push({memories:[safe,{...keep,title:'Different trial'}]});
    answers.push(mode==='incremental'?{patches:[patch('memories[0]',safe)]}:good);
    f.respond(()=>({json:mode==='clean'?good:answers[Math.min(f.calls.length,answers.length)-1]}));
    const job=await f.run((await f.create([a])).id),history=job.batches[0].validationFailures??[];
    if(mode!=='clean'){
      assert.equal(history[0].details?.fieldPath,'memories[0].admission');
      assert.equal(history[1].details?.problem,'ambiguous_attribution');
    }
    assert.deepEqual([job.status,f.calls.length],['completed',mode==='clean'?1:answers.length]);
    assert.deepEqual(await f.checkpoints(),[a.id]);
    const cards=await published(f);
    assert.deepEqual(cards.map(c=>c.statement).sort(),[safe.statement,keep.statement].sort());
    assert.ok(cards.every(c=>c.title===keep.title&&c.admission.layer==='observation'&&c.admission.attribution==='observed'));
  });
}

for(const mode of ['clean','add','replace','remove','drop sibling','undelivered','add with explicit links','relink sibling']){
  test('repair review 8 / context-only candidate / '+mode,async t=>{
    const f=await autonomyFixture(t),a=await f.add('trial',dialogue),b=await f.add('copy',quote,'authored');
    const keep=observation(a.id),target=observation(a.id,quote),context=observation(b.id,quote);
    const linked={...observation(a.id,quote,quote+' ['+b.id+']'),evidence:[...context.evidence,...target.evidence]};
    const withoutContext=mode==='undelivered';
    const relink=mode==='relink sibling';
    const coverage=mode==='add with explicit links'||relink?[checked('T01',[0,1])]:undefined;
    let replies=0;
    f.respond(turn=>{
      if(!withoutContext&&!turn.results.length)return {tool:'context_evidence',args:range(b)};
      assert.deepEqual(turn.seeds.map(s=>s.id),[a.id]);
      assert.equal(turn.results.some(text=>text.includes(quote)),!withoutContext);
      replies++;
      // The same valid retry would also add a missing link for the untouched sibling.
      if(mode!=='clean'&&replies===1)return {json:{memories:[context,keep],coverage:relink?[checked('T01',[0])]:coverage}};
      const memories=mode==='remove'?[keep]:mode==='drop sibling'?[]:[mode==='replace'?target:linked,keep];
      return {json:{memories,coverage}};
    });
    const job=await f.run((await f.create([a],[b])).id);
    if(mode!=='clean'&&!withoutContext)assert.partialDeepStrictEqual(job.batches[0].validationFailures?.[0].details,
      {problem:'missing_target_support',candidateIndex:0});
    if(relink)assert.partialDeepStrictEqual(job.batches[0].validationFailures?.at(-1),
      {origin:'repair',terminal:true,details:{problem:'invalid_patch'}});
    if(mode==='drop sibling'||withoutContext||relink){
      assert.equal(job.status,'failed');
      assert.deepEqual(await published(f),[]);
      assert.deepEqual(await f.checkpoints(),[]);
      return;
    }
    assert.deepEqual([job.status,replies],['completed',mode==='clean'?1:2]);
    const cards=await published(f);
    if(coverage)assert.deepEqual(job.batches[0].coverage?.map(c=>[c.id,c.state,[...c.memoryIds].sort()]),
      [[a.id,'checked',cards.map(c=>c.id).sort()]]);
    assert.deepEqual(await f.checkpoints(),[a.id]);
    assert.deepEqual(cards.map(c=>c.statement).sort(),[keep.statement,...(mode==='remove'?[]:[mode==='replace'?target.statement:linked.statement])].sort());
    const fixed=cards.find(c=>c.statement!==keep.statement);
    if(mode!=='remove')assert.deepEqual(fixed?.evidence.map(e=>[e.id,e.offset]),
      [...(mode==='replace'?[]:[[b.id,0]]),[a.id,dialogue.indexOf(quote)]]);
    await f.node.materials.forget(b.material.id);
    assert.deepEqual((await published(f)).map(c=>c.statement).sort(),[keep.statement,...(mode==='replace'?[target.statement]:[])].sort());
  });
}

for(const location of ['observation','permission'])for(const boundary of ['same speaker','[Speaker B]','(Speaker B)']){
  test('repair review 2 / offset across '+boundary+' / '+location,async t=>{
    const f=await autonomyFixture(t),same=boundary==='same speaker';
    const text='[Speaker A] left '+(same?'':boundary+' ')+'right',a=await f.add('trial',text);
    const evidence=[{id:a.id,offset:same?text.indexOf('right')-1:text.indexOf('left'),quote:'right'}];
    const row=permissionRow(a.id,'right');
    f.respond(()=>({json:location==='permission'?{memories:[],coverage:[{...row,question:{...row.question,evidence}}]}:
      {memories:[{...observation(a.id,'right'),evidence}]}}));
    const job=await f.run((await f.create([a])).id),cards=await published(f);
    if(!same){
      assert.equal(job.status,'failed');
      assert.deepEqual(cards,[]);
      assert.deepEqual(await f.questions(job.id),[]);
      assert.deepEqual(await f.checkpoints(),[]);
    }else{
      assert.equal(f.calls.length,1);
      const asks=location==='permission';
      assert.equal(job.status,asks?'waiting_for_input':'completed');
      const span=asks?job.batches[0].coverage![0].question!.evidence[0]:cards[0].evidence[0];
      assert.deepEqual([span.id,span.quote,span.offset],[a.id,'right',text.indexOf('right')]);
    }
  });
}

for(const mode of ['same passage','replacement','complete fallback','malformed then fallback']){
  test('repair review 2 / repeated words in a single member / '+mode,async t=>{
    const f=await autonomyFixture(t),text='Speaker A: Ready now.\nSpeaker B: Ready now.',a=await f.add('trial',text);
    const first=text.indexOf('Ready'),last=text.lastIndexOf('Ready'),base=observation(a.id,'Ready now.');
    const span={id:a.id,quote:'Ready now.',offset:mode==='same passage'?first:last};
    const full=(proof:object)=>({memories:[{...base,evidence:[proof]}]});
    f.respond(()=>{
      if(f.calls.length===1)return {json:full({...span,offset:first,quote:'Readyy now.'})};
      if(f.calls.length===2&&mode==='malformed then fallback')return {json:{replacement:null}};
      return {json:mode.includes('fallback')?full(span):{replacement:span}};
    });
    const job=await f.run((await f.create([a])).id);
    assert.equal(job.batches[0].validationFailures?.[0].code,'quote_not_found');
    if(mode==='same passage'){
      assert.deepEqual([job.status,f.calls.length],['completed',2]);
      assert.deepEqual((await published(f)).map(c=>c.evidence[0].offset),[first]);
    }else{
      assert.equal(job.status,'failed');
      assert.deepEqual(await published(f),[]);
      assert.deepEqual(await f.checkpoints(),[]);
    }
  });
}

for(const field of ['schema','quote'])for(const count of [32,33]){
  test('repair review 10 / complete correction of '+count+' '+field+' issues with one frozen sibling',async t=>{
    const f=await autonomyFixture(t),lines=Array.from({length:count},(_,i)=>'Trial '+(100+i)+' passed.');
    const a=await f.add('log',[fact,...lines].join(' '),'authored');
    const keep=observation(a.id),rows=lines.map(line=>observation(a.id,line));
    const invalid=rows.map(row=>field==='schema'?{...row,title:null}:{...row,evidence:[{id:a.id,quote:marker}]});
    f.respond(async()=>{
      assert.deepEqual(await published(f),[]);
      assert.deepEqual(await f.checkpoints(),[]);
      if(f.calls.length===1)return {json:{memories:[keep,...invalid]}};
      if(f.calls.length===2)return {json:{memories:[{...keep,title:'Unrequested rewrite'},...rows]}};
      return {json:{memories:[keep,...rows]}};
    });
    const done=await f.run((await f.create([a])).id),batch=done.batches[0],details=batch.validationFailures?.[0].details;
    const issues=field==='schema'?details?.schemaIssues:details?.quoteIssues;
    const omitted=field==='schema'?details?.omittedSchemaIssues:details?.omittedQuoteIssues;
    assert.equal(issues?.length,32);
    assert.equal(omitted??0,count-32);
    assert.deepEqual([done.status,f.calls.length],['completed',3]);
    const cards=await published(f);
    assert.deepEqual(cards.map(c=>c.statement).sort(),[keep,...rows].map(row=>row.statement).sort());
    assert.ok(cards.every(c=>c.title===keep.title));
    assert.deepEqual([...batch.coverage![0].memoryIds].sort(),[...done.memoryIds].sort());
    assert.deepEqual(await f.checkpoints(),[a.id]);
  });
}

for(const omitted of [false,true])test('repair boundary 4 / fresh assessment initially omits permission '+omitted,async t=>{
  const f=await autonomyFixture(t),a=await f.add('speaker',dialogue),b=await f.add('draft',finding,'authored');
  const before=await permissions(f),who=question(a.id);
  who.question.purpose='attribution';
  const keep={...permissionRow(b.id,finding),key:'T02',reason:'Only the owner may release the trial report.'};
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[a.id,b.id]);
    if(f.calls.length===1)return {json:{memories:[],coverage:[who,keep]}};
    assertChallenge(turn,[who]);
    assert.partialDeepStrictEqual(turn.task,{memoryWork:{untrustedAttribution:{
      ownerRequired:[{target:keep.key,...keep.question,memberReason:keep.reason,reasonSource:'question'}],
    }}});
    if(f.calls.length===2)return {json:omitted?{memories:[]}:{memories:[],coverage:[keep]}};
    return {json:{memories:[],coverage:[{key:who.key,state:'no_candidates'},keep],attributionAssessments:[assessment(who.key)]}};
  });
  const job=await f.run((await f.create([a,b])).id),batch=job.batches[0];
  assert.partialDeepStrictEqual(batch.validationFailures?.[0],{
    origin:'attribution',repairAttempt:0,repairLimit:2,details:{problem:'missing_assessment'},
  });
  assert.deepEqual([job.status,f.calls.length],['waiting_for_input',3]);
  const pending=await f.questions(job.id);
  assert.deepEqual(pending.map(q=>[q.state,q.prompt,q.choices]),[['open',keep.question.prompt,keep.question.choices]]);
  assert.deepEqual(batch.coverage?.map(c=>[c.id,c.state]),[[a.id,'no_candidates'],[b.id,keep.state]]);
  const stored=batch.coverage![1];
  assert.deepEqual([stored.questionId,stored.question,stored.reason],[pending[0].id,keep.question,keep.reason]);
  assert.deepEqual(await f.checkpoints(),[a.id]);
  assert.deepEqual(await published(f),[]);
  await assertNoOwnerEffects(f,before);
});

for(const mode of ['one','four','change valid proof'])test('repair boundary 5 / permission evidence / '+mode,async t=>{
  const lines=['Amber passed.','Blue passed.','Green failed.','Red failed.','The draft is private.'];
  const f=await autonomyFixture(t),a=await f.add('report',lines.join(' ')+' Further work is planned.','authored');
  const before=await permissions(f),row=permissionRow(a.id,lines[0]);
  const evidence=lines.map(quote=>({id:a.id,quote})),correct={...row.question,evidence};
  const bad=evidence.map((span,i)=>i<(mode==='four'?4:1)?{...span,quote:span.quote+'x'}:span);
  const changed=[...evidence.slice(0,-1),{id:a.id,quote:'Further work is planned.'}];
  f.respond(()=>{
    if(f.calls.length===1)return {json:{memories:[],coverage:[{...row,question:{...correct,evidence:bad}}]}};
    const rewrite=mode==='change valid proof'&&f.calls.length===2;
    return {json:{patches:[patch('coverage[0].question',rewrite?{...correct,evidence:changed}:correct)]}};
  });
  const job=await f.run((await f.create([a])).id),batch=job.batches[0];
  assert.partialDeepStrictEqual(batch.validationFailures?.[0],{origin:'memory',code:'quote_not_found',
    repairAttempt:0,repairLimit:3,details:{fieldPath:'coverage[0].question',spanIndex:0}});
  assert.deepEqual([job.status,f.calls.length],['waiting_for_input',mode==='change valid proof'?3:2]);
  assert.deepEqual(batch.coverage?.[0].question,correct);
  assert.deepEqual((await f.questions(job.id)).map(q=>q.evidence.map(e=>[e.id,e.quote])),[lines.map(line=>[a.id,line])]);
  assert.deepEqual(await published(f),[]);
  assert.deepEqual(await f.checkpoints(),[]);
  await assertNoOwnerEffects(f,before);
});

for(const [explicit,checkedIndexes,emptyIndexes] of [
  [true,[0],[]],[false,undefined,undefined],[null,null,null],
] as const)test('repair boundary 6 / omit rejected inference / explicit links '+explicit,async t=>{
  const f=await autonomyFixture(t),a=await f.add('trial',dialogue),before=await permissions(f);
  const base=observation(a.id,quote,'The owner tested the amber lens.');
  const claim={...base,admission:{...base.admission,layer:'memory',attribution:'user'}};
  f.respond(()=>{
    const initial=f.calls.length===1;
    return {json:{memories:initial?[claim]:[],coverage:[{key:'T01',state:initial?'checked':'no_candidates',
      candidateIndexes:initial?checkedIndexes:emptyIndexes}]}};
  });
  const job=await f.run((await f.create([a])).id),batch=job.batches[0];
  assert.partialDeepStrictEqual(batch.validationFailures?.[0],{origin:'memory',code:'scope',
    details:{problem:'ambiguous_attribution',candidateIndex:0}});
  assert.deepEqual([job.status,f.calls.length],['completed',2]);
  assert.deepEqual(batch.coverage?.map(c=>[c.id,c.state,c.memoryIds]),[[a.id,'no_candidates',[]]]);
  assert.deepEqual(await f.checkpoints(),[a.id]);
  assert.deepEqual(await published(f),[]);
  assert.deepEqual(await f.questions(job.id),[]);
  await assertNoOwnerEffects(f,before);
});
