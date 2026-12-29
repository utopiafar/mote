import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import {createContextToolSession} from '../../../../packages/agent/dist/context-tool-session.js';
import {buildApp} from '../../src/app.js';
import type {ConfigurationPlatformOptions} from '../../src/config.js';
import {sha256} from '../../src/evidence-store.js';
import {materialId} from '../../src/materials.js';
import {MemoryPhaseOutputs} from '../../src/memory-phase-outputs.js';
import type {MemoryJobDetail} from '../../src/memory-pipeline.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../../src/memory-range-selection-policy.js';
import type {EvidenceRange,MemoryReviewReceipt} from '../../src/memory-schema.js';
import type {MemoryOwnerQuestion,MemoryWorkMember} from '../../src/memory-work-contract.js';
import {at,observation,question} from './memory-autonomy.js';
import {authorizeFixtureModels,fixtureTopicResult,withFixtureOwnerModelWork} from './model-authorization.js';

type Challenge=MemoryOwnerQuestion&{target:string};
type Turn={batchId:string;runId:string;members:MemoryWorkMember[];ids:string[];questions:Challenge[]};
type Verdict={checked?:string[];incomplete?:string[];ask?:string};
type Saved={result:QueryResult&{unresolvedAttribution?:string[]};rawDraft:QueryResult;reviewReceipt:MemoryReviewReceipt};
const range=({id,offset,length}:EvidenceRange)=>({id,offset,length});
const ordered=(ranges:EvidenceRange[])=>ranges.map(range).sort((a,b)=>a.id.localeCompare(b.id)||a.offset-b.offset);

export function blocked(job:MemoryJobDetail,code='memory_evaluation_incomplete'){
  assert.equal(job.status,'failed',job.errorCode);
  const failed=job.batches.filter(batch=>batch.status==='failed');
  assert.equal(failed.length,1);
  assert.equal(failed[0].errorCode,code);
  return failed[0];
}

// Only the provider is scripted. Each turn reads the real generated Material
// blocks and returns the session's actual delivery and dependency receipts.
export async function continuationFixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-continuation-'));
  const token='generated-continuation-owner',headers={authorization:'Bearer '+token};
  const config:ConfigurationPlatformOptions={path:join(dir,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
    version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
    execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment:{model:'generated-model',provider:'custom',
      protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-only',allowUnauthenticatedLocal:false}},
    diagnostics:{enabled:false},
  }};
  let node!:Awaited<ReturnType<typeof buildApp>>;
  const calls:Turn[]=[],errors:unknown[]=[],refused:{batchId:string;ids:string[]}[]=[];
  let answer:(turn:Turn)=>Verdict=()=>assert.fail('Unexpected extraction');
  let limit:'preflight'|'overflow'|undefined;
  async function open(){
    node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({
      configured:true,close:async()=>{},query:async input=>{
        const topic=fixtureTopicResult(input);
        if(topic)return topic;
        try{
          const {batchId,phase}=input.traceContext!;
          assert.ok(batchId);
          assert.equal(phase,'extract');
          const {members,untrustedAttribution}=input.taskContext!.memoryWork as {
            members:MemoryWorkMember[];untrustedAttribution?:{questions:Challenge[];presented?:unknown};
          };
          const ids=members.map(m=>m.id);
          if(limit&&ids.length>1){
            refused.push({batchId,ids});
            throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false},
              'Generated capacity refusal',limit==='overflow'?{source:'runtime',stage:'startup',code:'input_too_large'}:undefined);
          }
          const {session,close}=await createContextToolSession(reader,input);
          try{
            const questions=untrustedAttribution?.questions??[],runId=randomUUID();
            assert.equal(untrustedAttribution?.presented,undefined);
            const turn={batchId,runId,members,ids,questions};
            calls.push(turn);
            assert.deepEqual(ordered(session.deliveredRanges),ordered(members));
            if(questions.length&&input.evidenceReadRangeFormat==='paged'){
              const page=await session.prepareDelivery('context_evidence_catalog',{offset:0,length:8},input.signal!);
              page.confirm();
            }
            const {checked=[],incomplete=[],ask}=answer(turn);
            const memories=checked.map(id=>{
              const seed=session.seedEvidence.find(item=>item.id===id);
              assert.ok(seed);
              return observation(id,seed.ocrText);
            });
            const coverage=members.map(({id,key})=>{
              if(id===ask)return {...question(id),key,candidateIndexes:[]};
              if(incomplete.includes(id))return {key,state:'incomplete',candidateIndexes:[],reason:'This entry remains unassessed.'};
              const index=checked.indexOf(id);
              return {key,state:index<0?'no_candidates':'checked',candidateIndexes:index<0?[]:[index]};
            });
            // Fresh challenges only. The semantic contract reserves "presented"
            // for replay of an existing owner question.
            const assessments=questions.map(({target})=>({target,disposition:'attribution_only'}));
            const result={runId,answer:JSON.stringify({memories,coverage,...(questions.length?{attributionAssessments:assessments}:{})}),
              citations:checked.map(id=>({id,capturedAt:at,appName:'Trial',excerpt:''})),trace:session.trace,
              evidenceReadRanges:session.deliveredRanges,evidenceDependencies:session.evidenceDependencies};
            if(questions.length)assert.equal(await input.validateOutput!(result),undefined);
            return result;
          }finally{close();}
        }catch(error){
          if(!(error instanceof ProviderFailure))errors.push(error);
          throw error;
        }
      },
    })});
    await node.app.ready();
  }
  t.after(async()=>{
    try{await node?.app.close();}finally{await rm(dir,{recursive:true,force:true});}
    if(errors.length)throw errors[0];
  });
  await open();
  await authorizeFixtureModels(node);

  async function add(key:string,...texts:string[]){
    const sourceId='generated-'+key;
    await node.sources.register({id:sourceId,name:'Trial '+key,kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
    const original=await node.sources.upsert(sourceId,{externalId:key,revision:'1',text:texts.join('\n\n'),
      kind:'message',layer:'original',observedAt:at,document:{contentRole:'transcript'}});
    const blocks=texts.map((text,index)=>({id:'entry-'+index,kind:'text' as const,format:'plain' as const,text,memberIds:[original.id]}));
    const material=await node.materials.publish({
      id:materialId(sourceId,key),kind:'mote.note',schemaVersion:1,title:'Trial '+key,
      origin:{sourceId,externalId:key,deviceId:'generated'},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
      blocks,artifacts:[{key:'source-body',state:'ready',blockIds:blocks.map(block=>block.id)}],
      coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
    });
    await node.materialMemoryWork.observe(material.id,['material'],{inputKey:material.revision,change:'rebuild',automatic:false});
    assert.ok(await node.materialMemoryWork.readyForMemory(material.ref));
    const ids=await node.materials.evidenceIds(material.ref);
    assert.equal(new Set(ids).size,texts.length);
    return ids;
  }
  const steps=async(id:string)=>(await node.executor.list({operationId:'memory:'+id})).items;
  async function saved(jobId:string,turn:Turn){
    const outputs=new MemoryPhaseOutputs(node.store,node.memoryPipeline.engine);
    for(const step of await steps(jobId)){
      if(step.input.batchId!==turn.batchId||step.input.phase!=='extract'||step.state!=='succeeded')continue;
      const value=await outputs.read<Saved>(step.id,String(step.input.inputHash));
      if(value?.result.runId!==turn.runId)continue;
      assert.equal(value.rawDraft.runId,turn.runId);
      assert.equal(value.reviewReceipt.decision,'not_required');
      assert.equal(value.reviewReceipt.draftRunId,turn.runId);
      assert.equal(value.reviewReceipt.resultHash,sha256(value.result.answer));
      return value;
    }
    assert.fail('Lost the validated direct verdict while recovery was outstanding');
  }
  const read=(id:string)=>node.memoryPipeline.get(id);
  async function settle(id:string){
    await node.memoryPipeline.run(id);
    await node.executor.drain((await steps(id)).filter(s=>s.kind==='memory.topics').map(s=>s.id));
    if(errors.length)throw errors[0];
    return read(id);
  }
  const create=(evidenceIds:string[],contextTime=at)=>withFixtureOwnerModelWork(node,()=>node.memoryPipeline.create({
    evidenceIds,contextTime,timeZone:'UTC',recipes:[SINGLE_PASS_PERSONAL_RECIPE],
  }));
  const run=(id:string)=>withFixtureOwnerModelWork(node,()=>settle(id));
  async function retry(id:string,batchId:string){
    const res=await node.app.inject({method:'POST',url:'/api/memory-jobs/'+id+'/retry',headers,payload:{batchId}});
    assert.equal(res.statusCode,202,res.body);
    return settle(id);
  }
  async function checkpoints(job:MemoryJobDetail,ids:string[]){
    const expected=job.authorizedChunks.filter(c=>ids.includes(c.id)).map(c=>c.key);
    assert.equal(expected.length,ids.length);
    const rows=await node.store.db.all<{key:string}>('SELECT key FROM memory_checkpoints WHERE key=ANY($1::text[])',
      [job.authorizedChunks.map(c=>c.key)]);
    assert.deepEqual(rows.map(row=>row.key).sort(),expected.sort());
  }
  return {get node(){return node;},headers,calls,refused,steps,saved,create,run,settle,retry,read,add,checkpoints,
    respond(fn:typeof answer){answer=fn;},
    rejectLargeRequests(mode:NonNullable<typeof limit>){limit=mode;},
    async restart(){await node.app.close();await open();},
  };
}
export type ContinuationFixture=Awaited<ReturnType<typeof continuationFixture>>;
