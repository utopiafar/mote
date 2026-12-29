import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import type {QueryResult} from '@mote/shared';
import {createContextToolSession} from '../../../packages/agent/dist/context-tool-session.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {sha256} from '../src/evidence-store.js';
import {materialId} from '../src/materials.js';
import {MemoryPhaseOutputs} from '../src/memory-phase-outputs.js';
import type {MemoryBatch,MemoryJobDetail} from '../src/memory-pipeline.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import type {EvidenceRange,MemoryReviewReceipt} from '../src/memory-schema.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';
import {authorizeFixtureModels,fixtureTopicResult,setFixtureModelProcessing,withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

const at='2026-05-01T00:00:00Z',sourceId='generated-stations';
const reason='I did not finish assessing the supplied station entry.';
const range=({id,offset,length}:EvidenceRange)=>({id,offset,length});
const key=(value:EvidenceRange)=>JSON.stringify(range(value));
const byRange=(values:EvidenceRange[])=>values.map(key).sort();
type Passage=EvidenceRange&{quote:string};
type Target=MemoryWorkMember&{quote:string};
type Turn={batchId:string;runId:string;members:Target[];delivered:EvidenceRange[];authority?:string};
type Verdict={proofs:Passage[][];gaps:Target[]};
const independent=([a,b,,gap]:Target[]):Verdict=>({proofs:[[a,b]],gaps:[gap]});

function assessment(members:Target[],{proofs,gaps}:Verdict){
  const memories=proofs.map(proof=>{
    const evidence=proof.map(({quote,...item})=>({...range(item),quote}));
    const evidenceIds=[...new Set(evidence.map(item=>item.id))];
    return {title:'Station entry',domain:'personal',uncertainty:'Only the supplied records',
      statement:proof.map(item=>item.quote+' ['+item.id+']').join(' '),
      admission:{layer:'observation',attribution:'observed',scope:'Station log',reason:'Conditions during the trial'},
      evidenceIds,evidence};
  });
  const coverage=members.map(member=>{
    const candidateIndexes=proofs.flatMap((proof,i)=>proof.some(item=>key(item)===key(member))?[i]:[]);
    const row={key:member.key,candidateIndexes};
    return gaps.includes(member)?{...row,state:'incomplete',reason}
      :{...row,state:candidateIndexes.length?'checked':'no_candidates'};
  });
  return {memories,coverage};
}

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-assessment-'));
  const token='generated-station-owner',headers={authorization:'Bearer '+token};
  const config:ConfigurationPlatformOptions={path:join(dir,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
    version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
    execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment:{model:'generated-model',provider:'custom',
      protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-only',allowUnauthenticatedLocal:false}},
    diagnostics:{enabled:false},
  }};
  let node!:Awaited<ReturnType<typeof buildApp>>;
  let respond=independent,context:Passage|undefined;
  const calls:Turn[]=[],errors:unknown[]=[];
  async function open(){
    node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({
      configured:true,close:async()=>{},query:async input=>{
        const topic=fixtureTopicResult(input);
        if(topic)return topic;
        try{
          const {session,close}=await createContextToolSession(reader,input);
          try{
            const {batchId,phase}=input.traceContext!;
            assert.ok(batchId);
            assert.equal(phase,'extract');
            const work=input.taskContext!.memoryWork as {members:MemoryWorkMember[];workContract:string};
            assert.equal(work.workContract,'range-evaluation@1');
            const members=work.members.map((member,i)=>{
              const seed=session.seedEvidence[i];
              assert.equal(seed.id,member.id);
              assert.equal(seed.ocrText.length,member.length);
              return {...member,quote:seed.ocrText};
            });
            if(context){
              const page=await session.prepareDelivery('context_evidence',range(context),input.signal!);
              page.confirm();
              assert.ok(JSON.stringify(page.value).includes(context.quote));
            }
            const runId=randomUUID(),delivered=session.deliveredRanges;
            calls.push({batchId,runId,members,delivered,authority:node.modelAuthorization.currentKind});
            const output=assessment(members,respond(members));
            return {runId,answer:JSON.stringify(output),trace:[],evidenceReadRanges:delivered,
              evidenceDependencies:session.evidenceDependencies,
              citations:[...new Set(output.memories.flatMap(m=>m.evidenceIds))].map(id=>({id,capturedAt:at,appName:'Station',excerpt:''}))};
          }finally{close();}
        }catch(error){errors.push(error);throw error;}
      },
    })});
    await node.app.ready();
  }
  await open();
  t.after(async()=>{
    try{await node.app.close();}finally{await rm(dir,{recursive:true,force:true});}
    if(errors.length)throw errors[0];
  });
  await authorizeFixtureModels(node);
  await node.sources.register({id:sourceId,name:'Stations',kind:'custom',deviceId:'fixture',platform:'import'});
  await node.sourcePipelines.configure(sourceId,{settleSeconds:0});
  await node.memoryRecipeSettings.configure({sourceId,recipes:[SINGLE_PASS_PERSONAL_RECIPE]});
  const add=(externalId:string,text:string,revision='1')=>node.sources.upsert(sourceId,{
    externalId,revision,text,kind:'message',layer:'original',observedAt:at,document:{contentRole:'authored'},
  });
  const organize=async()=>{await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);};
  const path=(id:string)=>'/api/memory-jobs/'+id;
  const read=async(id:string)=>{
    const result=await node.app.inject({url:path(id),headers});
    assert.equal(result.statusCode,200,result.body);
    return result.json<MemoryJobDetail>();
  };
  const retry=(id:string,batchId:string)=>node.app.inject({method:'POST',url:path(id)+'/retry',headers,payload:{batchId}});
  const steps=async(id:string)=>(await node.executor.list({operationId:'memory:'+id})).items
    .filter(step=>step.operationId==='memory:'+id);
  const settle=async(id:string)=>{
    await node.memoryPipeline.run(id);
    await node.executor.drain((await steps(id)).filter(step=>step.kind==='memory.topics').map(step=>step.id));
    if(errors.length)throw errors[0];
    return read(id);
  };
  const automatic=async()=>{
    for(let i=0;i<4;i++)await add(String(i),'Station '+i+' opened at noon.');
    await organize();
    assert.equal(await node.sourcePipelines.drainMemory(node.memoryPipeline,true),1);
    const [job]=await node.memoryPipeline.list();
    const result=await settle(job.id);
    assert.equal(result.automaticGrants?.length,4);
    assert.equal(calls.length,1);
    assert.equal(calls[0].authority,'automatic');
    assert.equal(calls[0].members.length,4);
    assert.deepEqual(byRange(calls[0].delivered),byRange(calls[0].members));
    return result;
  };
  return {get node(){return node;},headers,calls,add,organize,read,retry,steps,settle,automatic,
    answer(fn:typeof respond,page?:Passage){respond=fn;context=page;},
    async restart(){await node.app.close();await open();},
    async retryBatch(id:string,batchId:string){
      const accepted=await retry(id,batchId);
      assert.equal(accepted.statusCode,202,accepted.body);
      return settle(id);
    },
  };
}
type Fixture=Awaited<ReturnType<typeof fixture>>;

function blocked(job:MemoryJobDetail){
  assert.equal(job.status,'failed');
  assert.equal(job.errorCode,'memory_evaluation_incomplete');
  const failures=job.batches.filter(batch=>batch.status==='failed');
  assert.equal(failures.length,1);
  assert.equal(failures[0].errorCode,'memory_evaluation_incomplete');
  return failures[0];
}

// Read the original phase through its integrity-checking reader while a gap is outstanding.
async function originalDraft(f:Fixture,id:string,turn:Turn){
  const outputs=new MemoryPhaseOutputs(f.node.store,f.node.memoryPipeline.engine);
  const phases=(await f.steps(id)).filter(s=>s.pool==='memory.phase'&&s.input.batchId===turn.batchId&&s.input.phase==='extract');
  for(const step of phases){
    const {generation,inputHash}=step.input;
    assert.equal(typeof generation,'string');
    assert.equal(typeof inputHash,'string');
    const saved=await outputs.read<{rawDraft:QueryResult;result:QueryResult;reviewReceipt:MemoryReviewReceipt}>(step.id,String(inputHash));
    if(saved?.result.runId!==turn.runId)continue;
    assert.equal(step.state,'succeeded');
    assert.equal(saved.rawDraft.runId,turn.runId);
    assert.equal(saved.reviewReceipt.decision,'not_required');
    assert.equal(saved.reviewReceipt.draftRunId,turn.runId);
    assert.equal(saved.reviewReceipt.resultHash,sha256(saved.result.answer));
    return {generation,inputHash,saved};
  }
  assert.fail('The validated extraction for this exact run was lost');
}

// Observe only the generated checkpoint keys. Selections, retries and changes
// to the originals all go through the corresponding production services.
async function checkpointKeys(f:Fixture){
  const rows=await f.node.store.db.all<{key:string}>('SELECT key FROM memory_checkpoints ORDER BY key');
  return rows.map(row=>row.key);
}

async function checkpoints(f:Fixture,job:MemoryJobDetail,assessed:EvidenceRange[]){
  const keys=assessed.map(item=>{
    const chunk=job.authorizedChunks.find(chunk=>key(chunk)===key(item));
    assert.ok(chunk);
    return chunk.key;
  });
  assert.deepEqual(await checkpointKeys(f),keys.sort());
}

function member(batch:MemoryBatch,target:Target){
  const row=batch.coverage?.find(item=>item.anchorKey===target.anchorKey);
  assert.ok(row);
  assert.deepEqual(range(row),range(target));
  assert.equal(row.fingerprint,target.fingerprint);
  return row;
}

function onlyGap(turn:Turn,gap:Target){
  assert.deepEqual(turn.members.map(range),[range(gap)]);
  assert.deepEqual(turn.delivered,[range(gap)]);
  assert.equal(turn.members[0].anchorKey,gap.anchorKey);
  assert.equal(turn.members[0].fingerprint,gap.fingerprint);
}

test('fully assessed direct work publishes once and has no retryable gap',async t=>{
  const f=await fixture(t);
  f.answer(([a,b])=>({proofs:[[a,b]],gaps:[]}));
  const done=await f.automatic();
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(done.memoryCount,1);
  assert.deepEqual(done.batches[0].coverage?.map(row=>row.state),['checked','checked','no_candidates','no_candidates']);
  await checkpoints(f,done,f.calls[0].members);
  assert.equal((await f.retry(done.id,done.batches[0].id)).statusCode,409);
  assert.equal(f.calls.length,1);
});

test('ordinary incomplete work survives restart and exact owner retries assess only the remaining gap',async t=>{
  const f=await fixture(t),first=await f.automatic(),selected=blocked(first);
  const [initial]=f.calls,[a,b,empty,gap]=initial.members;
  const draft=await originalDraft(f,first.id,initial);
  const evaluated=first.batches.find(batch=>batch.id===initial.batchId)!;
  assert.deepEqual(JSON.parse(draft.saved.rawDraft.answer),assessment(initial.members,independent(initial.members)));
  assert.equal(draft.saved.rawDraft.answer,draft.saved.result.answer);
  assert.equal(evaluated.evaluation?.assessedTargets,3);
  assert.equal(evaluated.evaluation?.incompleteTargets,1);
  assert.deepEqual(evaluated.reviewReceipt,draft.saved.reviewReceipt);
  assert.equal(member(evaluated,gap).state,'incomplete');
  assert.equal(member(evaluated,gap).reason,reason);
  assert.deepEqual(member(evaluated,gap).memoryIds,[]);
  await checkpoints(f,first,evaluated.status==='completed'?[a,b,empty]:[]);
  await f.restart();
  await f.settle(first.id);
  assert.deepEqual(await originalDraft(f,first.id,initial),draft);
  assert.equal((await f.retry(first.id,randomUUID())).statusCode,409);
  assert.equal(f.calls.length,1,'neither startup nor a stale selection may authorize a model call');

  // Select the actual failed batch. An already blocked whole draft also has to
  // take this route. Delivery of the gap a second time still proves no assessment.
  f.answer(members=>({proofs:[],gaps:members}));
  const again=await f.retryBatch(first.id,selected.id);
  assert.equal(f.calls.length,2);
  onlyGap(f.calls[1],gap);
  const parked=blocked(again),parent=again.batches.find(batch=>batch.id===initial.batchId)!;
  assert.equal(parent.status,'completed');
  assert.notEqual(parent.id,parked.id);
  assert.equal(parent.evaluation?.resultHash,draft.saved.reviewReceipt.resultHash);
  assert.equal(parent.evaluation?.assessedTargets,3);
  assert.equal(parent.evaluation?.incompleteTargets,1);
  assert.equal(parent.evaluation?.selectedCandidates,1);
  assert.deepEqual(parent.reviewReceipt,draft.saved.reviewReceipt);
  assert.deepEqual(await originalDraft(f,first.id,initial),draft);
  assert.deepEqual(parked.evidenceRanges,[range(gap)]);
  assert.equal(member(parked,gap).state,'incomplete');
  assert.equal(member(parent,gap).state,'incomplete');
  assert.deepEqual(member(parent,gap).continuationBatchIds,[parked.id]);
  assert.equal((await f.node.executor.get(parked.id))?.state,'blocked');
  assert.equal(again.memoryCount,1);
  const [savedId]=again.memoryIds;
  for(const target of [a,b]){
    assert.equal(member(parent,target).state,'checked');
    assert.deepEqual(member(parent,target).memoryIds,[savedId]);
  }
  assert.equal(member(parent,empty).state,'no_candidates');
  assert.deepEqual(member(parent,empty).memoryIds,[]);
  await checkpoints(f,again,[a,b,empty]);
  const saved=await f.node.memories.get(savedId);
  assert.equal(saved.status,'published');
  assert.equal(saved.runId,initial.runId);
  assert.deepEqual(saved.reviewReceipt,draft.saved.reviewReceipt);
  assert.deepEqual(saved.evidenceIds,[a.id,b.id]);
  assert.deepEqual(saved.evidence.map(({id,offset,length,quote,contentHash})=>({id,offset,length,quote,hash:contentHash})),
    [a,b].map(target=>({...range(target),quote:target.quote,hash:target.fingerprint})));

  await f.restart();
  assert.deepEqual(await originalDraft(f,first.id,initial),draft);
  assert.equal((await f.retry(first.id,parent.id)).statusCode,409);
  assert.equal(f.calls.length,2);
  f.answer(([target])=>({proofs:[[target]],gaps:[]}));
  const done=await f.retryBatch(first.id,parked.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(f.calls.length,3);
  onlyGap(f.calls[2],gap);
  assert.deepEqual(f.calls.map(call=>call.authority),['automatic','automatic','automatic']);
  assert.deepEqual(done.configuration,first.configuration);
  assert.deepEqual(done.automaticGrants,first.automaticGrants);
  assert.equal(done.memoryCount,2);
  const child=done.batches.find(batch=>batch.id===parked.id)!,linked=done.batches.find(batch=>batch.id===parent.id)!;
  assert.equal(child.reviewReceipt?.draftRunId,f.calls[2].runId);
  assert.equal(child.memoryIds.length,1);
  const [added]=child.memoryIds;
  assert.notEqual(added,savedId);
  assert.deepEqual((await f.node.memories.get(added)).evidenceIds,[gap.id]);
  assert.equal(member(linked,gap).state,'checked');
  assert.deepEqual(member(linked,gap).memoryIds,[added]);
  assert.deepEqual(member(linked,gap).continuationBatchIds,[child.id]);
  assert.equal(member(linked,gap).reason,undefined);
  for(const target of [a,b,empty])assert.deepEqual(member(linked,target),member(parent,target));
  assert.deepEqual(linked.reviewReceipt,parent.reviewReceipt);
  await f.restart();
  assert.deepEqual(await f.node.memories.get(savedId),saved);
  assert.deepEqual((await f.read(done.id)).batches,done.batches);
  await checkpoints(f,done,initial.members);
  assert.equal((await f.retry(done.id,child.id)).statusCode,409);
  for(const step of await f.steps(done.id))assert.equal(await f.node.modelAuthorization.stepAuthority(step.id),'automatic-memory:'+done.id);
  assert.equal(f.calls.length,3);
});

test('an incomplete window with shared evidence withholds its dependent claim but keeps the independent proof',async t=>{
  const f=await fixture(t);
  const first='The east station opened.',last='The west station closed.',text=first+'\n\n'+last;
  const other='The log was recorded on Sunday.',background='The trial took place in April.';
  await f.add('windows',text);
  await f.add('date',other);
  await f.add('context',background);
  await f.organize();
  const evidence=async(name:string)=>{
    const material=await f.node.materials.get(materialId(sourceId,name));
    assert.ok(material);
    const body=await f.node.materials.input(material.ref,['source-body']);
    assert.ok(body?.ready);
    assert.equal(body.evidenceIds.length,1);
    return body.evidenceIds[0];
  };
  const log=await evidence('windows'),date=await evidence('date'),context=await evidence('context');
  const page={id:context,offset:0,length:background.length,quote:background};
  const targets=[{id:log,offset:0,length:first.length},{id:log,offset:text.indexOf(last),length:last.length},
    {id:date,offset:0,length:other.length}];
  // Candidate 0 needs the incomplete window. Candidate 1 uses the same log
  // and date but a different exact window, plus a real context-only read.
  f.answer(([east,west,day])=>({proofs:[[west,day],[east,day,page]],gaps:[west]}),page);
  const job=await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.create({
    evidenceIds:[log,date,context],evidenceRanges:targets,contextEvidenceRanges:[range(page)],
    recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
  }));
  const partial=await withFixtureOwnerModelWork(f.node,()=>f.settle(job.id)),failed=blocked(partial);
  const [initial]=f.calls,[east,west,day]=initial.members;
  assert.deepEqual(initial.members.map(range),targets);
  assert.deepEqual(byRange(initial.delivered),byRange([...targets,page]));
  assert.notEqual(east.anchorKey,west.anchorKey);
  const draft=await originalDraft(f,job.id,initial);
  assert.equal(JSON.parse(draft.saved.result.answer).memories.length,2);
  assert.deepEqual(member(partial.batches[0],west).memoryIds,[]);
  await f.restart();
  assert.deepEqual(await originalDraft(f,job.id,initial),draft);
  f.answer(()=>({proofs:[],gaps:[]}));
  const done=await f.retryBatch(job.id,failed.id);
  assert.equal(f.calls.length,2);
  onlyGap(f.calls[1],west);
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(done.memoryCount,1);
  assert.equal(await f.node.memories.count(),1);
  const [id]=done.memoryIds,card=await f.node.memories.get(id);
  assert.equal(card.status,'published');
  assert.equal(card.runId,initial.runId);
  assert.equal(card.reviewReceipt?.draftRunId,initial.runId);
  assert.deepEqual(card.evidenceIds,[log,date,context]);
  assert.deepEqual(card.evidence.map(({id,offset,length,quote})=>({id,offset,length,quote})),
    [east,day,page].map(({id,offset,length,quote})=>({id,offset,length,quote})));
  const parent=done.batches.find(b=>b.id===initial.batchId)!;
  for(const target of [east,day]){
    assert.equal(member(parent,target).state,'checked');
    assert.deepEqual(member(parent,target).memoryIds,[id]);
  }
  assert.equal(member(parent,west).state,'no_candidates');
  assert.deepEqual(member(parent,west).memoryIds,[]);
  assert.deepEqual(member(parent,west).continuationBatchIds,[f.calls[1].batchId]);
  assert.equal(done.batches.some(b=>b.coverage?.some(row=>row.id===context)),false);
  await checkpoints(f,done,targets);

  // A quotation retained as context must still invalidate the card when replaced.
  const visible=async()=>f.node.featureServices.evidenceReader.agent({diagnostics:f.node.diagnostics}).memories!({id});
  assert.equal((await visible()).items.length,1);
  await f.add('context','The trial took place in June.','2');
  await f.organize();
  await f.restart();
  assert.deepEqual((await visible()).items,[]);
  assert.equal(f.calls.length,2);
});

test('complementary incomplete generations of the same batch cannot complete each other',async t=>{
  const f=await fixture(t);
  f.answer(([a,,olderGap])=>({proofs:[[a]],gaps:[olderGap]}));
  // Keep generation one uncommitted even on hosts that already publish
  // independent rows on first assessment. Both verdicts come from the public workflow.
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  let earlier:MemoryJobDetail;
  try{earlier=await f.automatic();}finally{await restore();}
  const [original]=f.calls,[batch]=earlier.batches;
  assert.equal(batch.status,'failed');
  assert.ok(batch.errorCode==='memory_evaluation_incomplete'||batch.errorCode==='memory_publication_failed',batch.errorCode);
  assert.equal(batch.evaluation?.assessedTargets,3);
  assert.equal(batch.evaluation?.incompleteTargets,1);
  assert.deepEqual(earlier.memoryIds,[]);
  await checkpoints(f,earlier,[]);
  const old=await originalDraft(f,earlier.id,original);
  // A rolled-back publication can project failed rows. Use the saved verdict
  // itself to establish which anchor this generation actually assessed.
  const oldRows=JSON.parse(old.saved.result.answer).coverage as {key:string;state:string}[];
  assert.deepEqual(oldRows.map(row=>row.key),original.members.map(target=>target.anchorKey));
  assert.deepEqual(oldRows.map(row=>row.state),['checked','no_candidates','incomplete','no_candidates']);
  const confirm=await f.node.app.inject({method:'POST',url:'/api/owner-identity/confirm',headers:f.headers,
    payload:{canonicalName:'Generated Observer'}});
  assert.equal(confirm.statusCode,200,confirm.body);
  await f.restart();
  f.answer(independent);
  const second=await f.retryBatch(earlier.id,batch.id),selected=blocked(second);
  assert.equal(f.calls.length,2);
  const latest=f.calls[1],[a,b,nowComplete,gap]=latest.members;
  assert.equal(latest.batchId,batch.id);
  assert.deepEqual(latest.members.map(m=>m.anchorKey),original.members.map(m=>m.anchorKey));
  const current=await originalDraft(f,second.id,latest);
  assert.notEqual(current.generation,old.generation);
  assert.notEqual(current.inputHash,old.inputHash);
  assert.equal(member(second.batches[0],gap).state,'incomplete');
  assert.equal(second.batches[0].reviewReceipt?.draftRunId,latest.runId);
  await f.restart();

  f.answer(members=>({proofs:[],gaps:members}));
  const pending=await f.retryBatch(second.id,selected.id);
  assert.equal(f.calls.length,3);
  onlyGap(f.calls[2],gap);
  assert.equal(member(blocked(pending),gap).state,'incomplete');
  assert.equal(member(pending.batches[0],nowComplete).state,'no_candidates');
  await checkpoints(f,pending,[a,b,nowComplete]);
  assert.equal(await f.node.memories.count(),1);
  const card=await f.node.memories.get(pending.memoryIds[0]);
  assert.equal(card.runId,latest.runId);
  assert.deepEqual(card.evidenceIds,[a.id,b.id]);
  assert.deepEqual(card.reviewReceipt,current.saved.reviewReceipt);
  assert.deepEqual(await originalDraft(f,pending.id,latest),current);
});

test('a scoped owner retry cannot convert excluded automatic work to manual permission across restart',async t=>{
  const f=await fixture(t),job=await f.automatic(),selected=blocked(job);
  const draft=await originalDraft(f,job.id,f.calls[0]);
  const prior=await checkpointKeys(f);
  await setFixtureModelProcessing(f.node,'off');
  const policy=await f.node.modelAuthorization.view();
  const exclusion=await f.node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers:f.headers,
    payload:{action:'exclude',revision:policy.revision,operationId:randomUUID(),excludedSourceIds:[sourceId]}});
  assert.equal(exclusion.statusCode,200,exclusion.body);
  await f.restart();
  const accepted=await f.retry(job.id,selected.id);
  assert.equal(accepted.statusCode,202,accepted.body);
  for(const resume of [false,true]){
    if(resume){await f.restart();await setFixtureModelProcessing(f.node,'on');}
    await f.node.executor.drain([selected.id]);
    const parked=await f.read(job.id),batch=parked.batches.find(b=>b.id===selected.id)!;
    assert.equal(batch.status,'pending');
    assert.equal(batch.errorCode,'background_model_authorization_required');
    assert.deepEqual(parked.automaticGrants,job.automaticGrants);
    assert.deepEqual(parked.memoryIds,job.memoryIds);
    assert.deepEqual(await checkpointKeys(f),prior);
    assert.equal(f.calls.length,1);
    assert.deepEqual(await originalDraft(f,job.id,f.calls[0]),draft);
    for(const step of await f.steps(job.id))assert.equal(await f.node.modelAuthorization.stepAuthority(step.id),'automatic-memory:'+job.id);
  }
});

test('replacement of the unresolved original rejects the frozen batch without dispatching or checkpointing it',async t=>{
  const f=await fixture(t),job=await f.automatic(),selected=blocked(job);
  const gap=f.calls[0].members[3];
  const input=job.workPackage!.inputs!.find(item=>item.ref===gap.materialRef)!;
  const material=await f.node.materials.get(input.materialId);
  assert.ok(material);
  await f.add(material.origin.externalId,'Replacement station entry.','2');
  await f.organize();
  await f.restart();
  const before=await f.read(job.id);
  const prior=await checkpointKeys(f),chunk=job.authorizedChunks.find(item=>key(item)===key(gap));
  assert.ok(chunk);
  assert.ok(!prior.includes(chunk.key));
  assert.equal((await f.retry(job.id,selected.id)).statusCode,409);
  const after=await f.read(job.id);
  assert.deepEqual(after.batches,before.batches);
  assert.deepEqual(after.memoryIds,before.memoryIds);
  assert.equal(f.calls.length,1);
  assert.deepEqual(await checkpointKeys(f),prior);
});
