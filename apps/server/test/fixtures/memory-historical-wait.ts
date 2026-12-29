import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import type {OwnerQuestion,QueryResult} from '@mote/shared';
import {MemoryPhaseOutputs} from '../../src/memory-phase-outputs.js';
import {memoryReviewReceipt,reviewMemory} from '../../src/memory-review.js';
import {readMemoryWorkCoverage,type MemoryOwnerQuestion,type MemoryWorkMember} from '../../src/memory-work-contract.js';
import {dialogue,question,type AutonomyFixture} from './memory-autonomy.js';

type LegacyOutput={
  question:(member:MemoryWorkMember)=>MemoryOwnerQuestion|undefined;
  memberReason?:(member:MemoryWorkMember)=>string|undefined;
  memories?:unknown[]|((members:MemoryWorkMember[])=>unknown[]);
};

// Supply a generated pre-E response only for the designated direct extraction
// phases. All writes (including legacy questions) use normal commit validation.
// No fixture overrides discovery, authorization, replay, publication or replies.
export async function historical(t:TestContext,f:AutonomyFixture,selected:Awaited<ReturnType<AutonomyFixture['create']>>,legacy:LegacyOutput){
  const phases=new Map<string,QueryResult>();
  for(const batch of selected.batches){
    const members=batch.coverage!;
    const coverage=members.flatMap(member=>{
      const question=legacy.question(member);
      return question?[{key:member.key,state:'needs_owner_input',question,reason:legacy.memberReason?.(member)}]:[];
    });
    if(!coverage.length)continue;
    const evidenceIds=batch.evidenceRanges.map(r=>r.id);
    const records=await f.node.memories.readCurrentEvidence(evidenceIds);
    const memories=typeof legacy.memories==='function'?legacy.memories(members):legacy.memories??[];
    const draft:QueryResult={answer:JSON.stringify({memories,coverage}),runId:randomUUID(),trace:[],
      citations:records.map(({id,capturedAt,appName})=>({id,capturedAt,appName,excerpt:''}))};
    const result=await reviewMemory({question:'Generated pre-E assessment',skill:'memory-strategy',responseMode:'memory-extraction',
      evidenceIds,evidenceRanges:batch.evidenceRanges,
      validateOutput:async value=>{
        readMemoryWorkCoverage(value,members,id=>records.find(r=>r.id===id)?.ocrText);
        await f.node.memories.extract(value,'generated-autonomy',{validateOnly:true,profile:'personal',
          workContract:'range-evaluation@1',evidenceRanges:batch.evidenceRanges});
        return undefined;
      },
    },draft,async()=>{throw Error('No reviewer for a direct recipe');},
    {strategy:null,recipe:batch.strategy,deletions:f.node.memories.deletions});
    phases.set(batch.id,result);
  }
  assert.ok(phases.size);
  const run=MemoryPhaseOutputs.prototype.run;
  const hook=t.mock.method(MemoryPhaseOutputs.prototype,'run',function(this:MemoryPhaseOutputs,options:Parameters<typeof run>[0]){
    const result=phases.get(options.batchId);
    if(!result)return run.call(this,options);
    assert.equal(options.phase,'extract');
    return run.call(this,{...options,execute:async()=>({result,reviewReceipt:memoryReviewReceipt(result),draftOrigin:'mote'})});
  });
  let job;
  try{
    job=selected.automaticGrants?.length?await f.node.memoryPipeline.run(selected.id):await f.run(selected.id);
    f.check();
  }finally{hook.mock.restore();}
  assert.equal(job.status,'waiting_for_input',job.errorCode);
  assert.equal(job.errorCode,'memory_owner_input_required');
  const questions=await f.questions(job.id);
  assert.ok(questions.length&&questions.every(q=>q.state==='open'));
  return {job,questions};
}

export function commands(f:AutonomyFixture,id:string,pending:OwnerQuestion){
  const path='/api/memory-jobs/'+id+'/retry?target=attribution';
  const questionPath='/api/owner-questions/'+pending.id;
  const command={questionId:pending.id,expectedRevision:pending.revision,requestId:randomUUID()};
  return {path,command,pending,retry:()=>f.api('POST',path,command),
    read:async()=>{
      const response=await f.api('GET',questionPath);assert.equal(response.statusCode,200,response.body);
      return response.json() as OwnerQuestion;
    },
    close:async(action:'unknown'|'ignore'|'defer')=>{
      const body={expectedRevision:pending.revision};
      const response=action==='ignore'?await f.api('POST',questionPath+'/ignore',body):
        await f.api('POST',questionPath+'/reply',{...body,action,requestId:randomUUID()});
      assert.equal(response.statusCode,200,response.body);
    }};
}
export async function waiting(t:TestContext,f:AutonomyFixture,key='trial',
  options:{text?:string;authored?:boolean;proposal?:(id:string)=>MemoryOwnerQuestion;memories?:(id:string)=>unknown[]}={}){
  const a=await f.add(key,options.text??dialogue,options.authored?'authored':'transcript');
  const row=options.proposal?.(a.id)??question(a.id).question;
  const {job,questions}=await historical(t,f,await f.create([a]),{question:()=>row,memories:options.memories?.(a.id)});
  assert.equal(questions.length,1);assert.equal(questions[0].prompt,row.prompt);
  assert.equal(job.batches[0].coverage![0].questionId,questions[0].id);
  return {job,a,...commands(f,job.id,questions[0])};
}
