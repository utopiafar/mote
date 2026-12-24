import {escapeLiteral} from 'pg';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout} from 'node:timers/promises';
import {parseAnswer,type QueryInput} from '@mote/agent';
import {ProviderFailure,type QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {parseStoredJson} from '../src/private-storage.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {materialId} from '../src/materials.js';
import type {MemoryWorkMember} from '../src/memory-work-contract.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {reviewMemory} from '../src/memory-review.js';

// Entirely generated evidence. Exact boundaries reproduce a diary header and a
// sentence continuation being separated from the event's extraction target.
const header='Recorded on 2025-02-03. I am alone, reviewing my diary from 2024-01-01 through 2024-12-31. ';
const repair='I repaired my blue bicycle on April 20.';
const guest='My guest said, "I plan to buy a red bicycle." I plan a picnic next month. ';
const cat="I trimmed the toy cat's claws; the toy cat looked displeased.";
const beginning=header.padEnd(256,'.'),middle=(repair+' '+guest).padEnd(224,'.');
const diary=(beginning+middle+cat).padEnd(1024,'.');
assert.equal(diary.indexOf(repair),256);assert.equal(diary.indexOf(cat),480);assert.equal(diary.length,1024);
const instruction='Most of these recordings are my diary; a few are conversations or consultations with others. Filename dates are recording dates in UTC+8.';
const otherText='A generated continuation confirms this diary retrospective covers 2024.';
type Scenario='read-context'|'unread-quote'|'context-only-candidate'|'corrected-during-read'|'cross-original-context'|'review-only-context'|'unused-context-correction'|'unused-context-deletion'|'resume-review-capacity'|'first-review-automatic-window';
type Call={phase:string|undefined;target:{id:string;offset:number;length:number}[];seedIds:string[];readRanges:{id:string;offset:number;length:number}[];contextReads:{id:string;offset:number;length:number}[]};

async function until<T>(read:()=>Promise<T>,done:(value:T)=>boolean):Promise<T>{
 const deadline=Date.now()+15000;
 do{const value=await read();if(done(value))return value;await setTimeout(20);}while(Date.now()<deadline);
 throw Error('Generated HTTP Memory journey did not finish within 15 seconds');
}

async function fixture(t:TestContext,scenario:Scenario){
 const dataDir=mkdtempSync(join(tmpdir(),'mote-memory-context-http-')),token='generated-memory-context-owner';
 const resumeReview=scenario==='resume-review-capacity';
 const nativeReview=resumeReview||scenario==='first-review-automatic-window';
 const deployment=nativeReview
  ?{model:'gpt-6.1-terra',provider:'codex',protocol:'codex-app-server' as const,apiKey:'',allowUnauthenticatedLocal:false,reasoningEffort:'max' as const,maxTokens:65536,...(resumeReview?{contextWindow:400000}:{})}
  :{model:'generated-model',provider:'custom',protocol:'openai-completions' as const,baseUrl:'https://generated.invalid/v1',apiKey:'generated-unused-key',allowUnauthenticatedLocal:false,reasoningEffort:'high' as const};
 const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:2_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,memoryConcurrency:1},models:{deployment,embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const selectedOther=nativeReview||['cross-original-context','review-only-context','unused-context-correction','unused-context-deletion'].includes(scenario);
 // Capture the persisted extraction while the review is active. Completed jobs prune it.
 const reviewedDrafts=new Map<string,{id:string;json:string}[]>();
 const calls:Call[]=[],rejections:{code:string;feedback:string}[]=[],spyFailures:string[]=[];
 let otherId='',otherCaptureId='',otherMaterialRef='',materialRef='',corrected=false,firstReviewFailed=false;
 let node:Awaited<ReturnType<typeof buildApp>>;
 node=await buildApp(config,{backgroundWorker:false,prepareImport:async({workspace,inputPaths})=>{
  const records=[{externalId:'generated-diary',text:diary,title:'2025_02_03_20_45_27.md'},{externalId:'generated-unselected',text:otherText,title:'Generated independent continuation'}];
  writeFileSync(join(workspace,'records.jsonl'),records.map(record=>JSON.stringify({item:{...record,revision:'generated-v1',kind:'file',layer:'original',observedAt:'2025-02-03T12:45:27Z',document:{recordedAt:'2025-02-03T20:45:27+08:00',timeBasis:'recorded',contentRole:'transcript'}},evidencePaths:inputPaths})).join('\n')+'\n');
  return {summary:'Two generated independent diary originals'};
 },createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async(input:QueryInput):Promise<QueryResult>=>{
  if(input.traceContext?.phase==='review'&&input.traceContext.batchId){
   const batch=input.traceContext.batchId;
   const draft=await node.store.db.get("SELECT id,metadata_json::text AS json FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract'", [batch]) as {id:string;json:string}|undefined;
   if(draft)reviewedDrafts.set(batch,[...(reviewedDrafts.get(batch)??[]),draft]);
  }
  const targets=(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members;
  if((scenario==='unused-context-correction'||scenario==='unused-context-deletion')&&targets.length===1&&targets[0].offset===256&&targets[0].length===256&&input.traceContext?.phase==='extract'&&!corrected){
   corrected=true;
   if(scenario==='unused-context-correction'){const other=(await node.materials.get(otherMaterialRef))!;await node.materials.correctContext(other.id,other.revision,'third_party');}
   else{const deleted=await node.app.inject({method:'DELETE',url:'/api/captures/'+otherCaptureId,headers:{authorization:'Bearer '+token}});assert.equal(deleted.statusCode,200,deleted.body);}
  }
  const {startBridge}=await import('../../../packages/agent/dist/bridge.js');
  const bridge=await startBridge(reader,input,24);
  try{
   const members=(input.taskContext!.memoryWork as {members:MemoryWorkMember[]}).members,member=members[0],target=members.map(({id,offset,length})=>({id,offset,length}));
   assert.equal(member.attributionContext?.itemAnnotations?.[0].note,instruction);
   const call:Call={phase:input.traceContext?.phase,target,seedIds:[...(input.evidenceIds??[])],readRanges:[],contextReads:[]};calls.push(call);
   const tool=async(name:string,args:Record<string,unknown>)=>{
    const response=await fetch(bridge.url+'/'+name,{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify(args)});
    return {status:response.status,body:await response.json()};
   };
   const read=async(offset:number,length:number)=>{
    const result=await tool('context_evidence',{id:member.id,offset,length});
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.data[0].ocrText,diary.slice(offset,offset+length));
    call.contextReads.push({id:member.id,offset,length});
   };
   const claim=(title:string,statement:string,spans:{quote:string;offset:number}[])=>({domain:'personal',title,statement:statement+` [${member.id}]`,uncertainty:'The generated diary supports the narrator inference; guest plans remain attributed to the guest. A future picnic is not completed.',admission:{layer:'observation',reason:'A concrete generated diary experience',scope:'The retrospective 2024 diary only',attribution:'inferred'},evidenceIds:[member.id],evidence:spans.map(span=>({id:member.id,...span}))});
   const memories:any[]=[];
   if(target.length===1&&target[0].offset===256&&target[0].length===256){
    assert.ok(input.evidenceReadRanges?.some(range=>range.id===member.id&&range.offset===0&&range.length===diary.length),'the frozen selected original remains readable after configured initial partitioning');
    const denied=await tool('context_evidence',{id:selectedOther?randomUUID():otherId,offset:0,length:12});assert.equal(denied.status,400,'an original outside this job selection has no read grant');
    const prefilled=resumeReview&&input.traceContext?.phase==='review';
    assert.equal(input.modelBudget?.contextWindow,prefilled?400000:undefined,'the complete review must fit the configured window before sharing pages');
    if(prefilled){
     assert.equal(input.modelBudget?.maxTokens,128000,'the full native output allowance remains reserved');
     assert.deepEqual(input.evidenceRanges?.slice(0,target.length),target,'the original target remains the first seed');
    }
    const ordinary=await tool('evidence',{ids:[member.id],offset:0,length:header.length});assert.equal(ordinary.status,prefilled?200:400,'the evidence tool can reread only seeds delivered to this attempt');
    const prefix={quote:header,offset:0},event={quote:repair,offset:256};
    if(scenario==='unread-quote'&&input.traceContext?.phase==='extract'){
     const invalid=claim('Unread diary context','The owner repaired a blue bicycle in 2024',[prefix,event]);
     const answer=JSON.stringify({memories:[invalid],coverage:[{key:member.key,state:'checked',candidateIndexes:[0]}]});
     const result=parseAnswer(JSON.stringify({answer,citationIds:[member.id]}),bridge.records);
     const failure=await input.validateOutput!({...result,trace:bridge.trace,runId:randomUUID(),evidenceReadRanges:bridge.deliveredRanges});
     assert.ok(failure,'authorization alone never proves original text was delivered');assert.match(failure.code,/quote|scope/);rejections.push(failure);
    }
    if(!prefilled)await read(0,header.length);
    await read(480,cat.length);
    if(scenario==='context-only-candidate'&&input.traceContext?.phase==='extract'){
     const invalid=claim('Context-only diary header','The owner recorded a diary on 2025-02-03',[prefix]);
     const answer=JSON.stringify({memories:[invalid],coverage:[{key:member.key,state:'checked',candidateIndexes:[0]}]});
     const result=parseAnswer(JSON.stringify({answer,citationIds:[member.id]}),bridge.records);
     const failure=await input.validateOutput!({...result,trace:bridge.trace,runId:randomUUID(),evidenceReadRanges:bridge.deliveredRanges});
     assert.ok(failure,'reading context cannot produce a separate card unrelated to this target');assert.match(failure.feedback,/exact supporting quote wholly within a listed target range/);assert.match(failure.feedback,/context-only claim/);rejections.push(failure);
    }
    memories.push(claim('Generated bicycle repair','The owner reported repairing a blue bicycle on 2024-04-20',[prefix,event]),claim('Generated toy-cat reaction','The toy cat looked displeased after claw trimming',[{quote:cat.slice(0,32),offset:480},{quote:cat,offset:480}]));
    if(nativeReview||scenario==='cross-original-context'||scenario==='review-only-context'&&input.traceContext?.phase==='review'){
     if(prefilled)assert.equal(bridge.seedEvidence.find(record=>record.id===otherId)?.ocrText,otherText);
     else {
      const context=await tool('context_evidence',{id:otherId,offset:0,length:otherText.length});assert.equal(context.status,200,JSON.stringify(context.body));assert.equal(context.body.data[0].ocrText,otherText);
      call.contextReads.push({id:otherId,offset:0,length:otherText.length});
     }
     memories[0].evidenceIds.push(otherId);memories[0].evidence.push({id:otherId,quote:otherText,offset:0});
     memories[0].statement+=` [${otherId}]`;
    }
    if(resumeReview&&input.traceContext?.phase==='review'&&!firstReviewFailed){
     firstReviewFailed=true;
     throw new ProviderFailure({category:'permanent',code:'processing_limit'});
    }
    if(scenario==='corrected-during-read'&&input.traceContext?.phase==='review'&&!corrected){
     corrected=true;const material=(await node.materials.get(materialRef))!;await node.materials.correctContext(material.id,material.revision,'third_party');
    }
   }
   const answer=JSON.stringify({memories,coverage:members.map(targetMember=>({key:targetMember.key,state:memories.length&&targetMember.key===member.key?'checked':'no_candidates',candidateIndexes:targetMember.key===member.key?memories.map((_memory,index)=>index):[]}))});
   const result=parseAnswer(JSON.stringify({answer,citationIds:[...new Set(memories.flatMap(memory=>memory.evidenceIds))]}),bridge.records);
   call.readRanges=bridge.deliveredRanges;
   return {...result,trace:bridge.trace,runId:randomUUID(),evidenceReadRanges:bridge.deliveredRanges,evidenceDependencies:bridge.evidenceDependencies,sourceContextDependencies:bridge.sourceContextDependencies};
  }catch(error){spyFailures.push(error instanceof Error?error.message:String(error));throw error;}finally{await bridge.close();}
 }})});
 await node.lifecycle.save({revision:node.configService.revision,settings:{...node.lifecycle.settings(),batchCharacters:256}});
 await node.app.ready();t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+token,'x-mote-ingress-version':'2'},api=(method:'GET'|'POST'|'PUT'|'DELETE',url:string,payload?:unknown)=>node.app.inject({method,url,headers,payload});
 const created=await api('POST','/api/imports',{instruction,files:[{name:'generated.md',dataBase64:Buffer.from(diary).toString('base64')}]});assert.equal(created.statusCode,202,created.body);
 const importId=created.json().id;
 await until(async()=>(await api('GET','/api/imports/'+importId)).json(),job=>job.status==='awaiting_confirmation');
 const confirmation=await api('POST','/api/imports/'+importId+'/confirm');assert.equal(confirmation.statusCode,202,confirmation.body);
 const imported=await until(async()=>(await api('GET','/api/imports/'+importId)).json(),job=>job.status==='completed');
 await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);
 const material=(await node.materials.get(materialId(imported.sourceId,'generated-diary')))!;assert.ok(material);materialRef=material.ref;
 const other=(await node.materials.get(materialId(imported.sourceId,'generated-unselected')))!;assert.ok(other);otherMaterialRef=other.ref;otherId=(await node.materials.input(other.ref,['source-body']))!.evidenceIds[0];
 otherCaptureId=(await node.store.evidence(imported.captureIds)).find(record=>record.provenance?.externalId==='generated-unselected')!.id;
 const source=await api('GET',`/api/materials/${material.id}/read?offset=0&length=1024`);assert.equal(source.statusCode,200,source.body);assert.equal(source.json().text,diary);assert.equal(source.json().material.attributionContext.itemAnnotations[0].note,instruction);
 const selected=[...(await node.materials.input(material.ref,['source-body']))!.evidenceIds,...(selectedOther?[otherId]:[])];
 const start=await api('POST','/api/memory-jobs',{evidenceIds:selected,recipes:[{id:'mote.personal-memory',version:'5'}]});assert.equal(start.statusCode,202,start.body);
 const done=await until(async()=>(await api('GET','/api/memory-jobs/'+start.json().id)).json(),job=>['completed','failed','cancelled','superseded'].includes(job.status));
 return {get node(){return node;},api,done,calls,reviewedDrafts,rejections,material,selected,spyFailures,otherId,otherCaptureId,otherMaterialRef,importId,async restart(){await node.app.close();node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,async query(){throw Error('No model in import-deletion restart');},async close(){}}});}};
}

const failureSummary=(f:Awaited<ReturnType<typeof fixture>>)=>JSON.stringify({spyFailures:f.spyFailures,batches:f.done.batches.map((batch:any)=>({offset:batch.evidenceRanges[0]?.offset,length:batch.evidenceRanges[0]?.length,status:batch.status,error:batch.errorCode,failures:batch.validationFailures}))});

test('Central shares exact authorized pages on the first independent review and reuses the same extraction on retry',{timeout:30000},async t=>{
 const f=await fixture(t,'resume-review-capacity');
 assert.equal(f.done.status,'failed',failureSummary(f));
 const failed=f.done.batches.find((batch:any)=>batch.phase==='review'&&batch.errorCode==='processing_limit');
 assert.ok(failed,failureSummary(f));
 const extraction=async ()=>await f.node.store.db.all("SELECT id,(metadata_json#>>'{output_hash}') AS output_hash FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1 AND revision='extract'", [failed.id]);
 const saved=await extraction();
 assert.equal(saved.length,1);
 const retry=await f.api('POST','/api/memory-jobs/'+f.done.id+'/retry');
 assert.equal(retry.statusCode,202,retry.body);
 const done=await until(async()=>(await f.api('GET','/api/memory-jobs/'+f.done.id)).json(),job=>['completed','failed','cancelled','superseded'].includes(job.status));
 assert.equal(done.status,'completed',failureSummary({...f,done}));
 assert.equal(done.configuration.fingerprint,f.done.configuration.fingerprint);
 const reviews=f.reviewedDrafts.get(failed.id)!;
 assert.equal(reviews.length,2);
 for(const {id,json} of reviews){
  assert.equal(id,saved[0].id);
  assert.equal(JSON.parse(json).output_hash,saved[0].output_hash);
 }
 assert.deepEqual(await extraction(),[],'successful settlement purges the private draft');
 const reviewed=done.batches.find((batch:any)=>batch.id===failed.id);
 assert.deepEqual(reviewed.evidenceRanges,failed.evidenceRanges);
 assert.equal(reviewed.reviewReceipt.decision,'independent');
 assert.equal(reviewed.evaluation.assessedTargets,1);
 const middle=f.calls.filter(call=>call.target.length===1&&call.target[0].offset===256&&call.target[0].length===256);
 assert.deepEqual(middle.map(call=>call.phase),['extract','review','review']);
 assert.equal(middle[0].contextReads.length,3);
 for(const call of middle.slice(1))assert.deepEqual(call.contextReads,[{id:middle[0].target[0].id,offset:480,length:cat.length}]);
 const memory=(await Promise.all(done.memoryIds.map(async (id:string)=>await f.node.memories.get(id)))).find((value:any)=>value.title==='Generated bicycle repair');
 assert.ok(memory.evidence.some((span:any)=>span.id===f.otherId&&span.quote===otherText));
});

test('Central keeps first-review pages on demand with the automatic native window',{timeout:30000},async t=>{
 const f=await fixture(t,'first-review-automatic-window');
 assert.equal(f.done.status,'completed',failureSummary(f));
 const middle=f.calls.filter(call=>call.target.length===1&&call.target[0].offset===256&&call.target[0].length===256);
 assert.deepEqual(middle.map(call=>call.phase),['extract','review']);
 assert.deepEqual(middle[1].contextReads,middle[0].contextReads);
 assert.equal(middle[1].contextReads.length,3);
 const reviewed=f.done.batches.find((batch:any)=>batch.evidenceRanges[0]?.offset===256&&batch.evidenceRanges[0]?.length===256);
 assert.equal(reviewed.reviewReceipt.decision,'independent');
 assert.equal(reviewed.evaluation.assessedTargets,1);
});

test('HTTP diary import preserves model-selected retrospective and continuation reads through configured range extraction, independent review and publication',{timeout:30000},async t=>{
 const f=await fixture(t,'read-context');assert.equal(f.done.status,'completed',failureSummary(f));
 assert.ok(f.done.batches.every((batch:any)=>!batch.supersededBy),'processing never recursively halves the originally selected ranges');
 const middle=f.calls.filter(call=>call.target[0].offset===256&&call.target[0].length===256);assert.deepEqual(middle.map(call=>call.phase),['extract','review']);
 for(const call of middle){assert.deepEqual(call.contextReads.map(range=>({offset:range.offset,length:range.length})),[{offset:0,length:header.length},{offset:480,length:cat.length}]);assert.ok(call.readRanges.some(range=>range.offset===0&&range.length>=header.length));assert.ok(call.readRanges.some(range=>range.offset<=480&&range.offset+range.length>=480+cat.length));}
 const leaf=f.done.batches.find((batch:any)=>batch.evidenceRanges[0]?.offset===256&&batch.evidenceRanges[0]?.length===256);
 const phaseRow=f.reviewedDrafts.get(leaf.id)![0];
 const draft=parseStoredJson<{result:{evidenceReadRanges:unknown}}>(JSON.parse(String(phaseRow.json)).private).result;
 assert.deepEqual(draft.evidenceReadRanges,middle[0].readRanges,'private phase recovery preserves actual delivery, not the broader authorization catalog');
 assert.equal(f.done.memoryIds.length,2);
 for(const id of f.done.memoryIds){const response=await f.api('GET','/api/memories/'+id);assert.equal(response.statusCode,200,response.body);const memory=response.json();assert.equal(memory.reviewReceipt.decision,'independent');assert.notEqual(memory.reviewReceipt.draftRunId,memory.reviewReceipt.reviewRunId);assert.ok(memory.evidence.every((span:any)=>span.externalId===f.material.id&&span.revision===f.material.revision&&diary.slice(span.offset,span.offset+span.length)===span.quote));}
 const saved=await Promise.all(f.done.memoryIds.map(async (id:string)=>await f.node.memories.get(id)));assert.ok(saved.some((memory:any)=>memory.statement.includes('2024-04-20')));assert.ok(saved.some((memory:any)=>memory.evidence.some((span:any)=>span.offset===480&&span.quote===cat)));
 assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,4,'only exact independently reviewed leaf targets are checkpointed');
});

for(const scenario of ['unread-quote','context-only-candidate'] as const)test(`HTTP configured-range Memory rejects ${scenario} before saving the corrected independently reviewed target`,{timeout:30000},async t=>{
 const f=await fixture(t,scenario);assert.equal(f.done.status,'completed',failureSummary(f));assert.equal(f.rejections.length,1);assert.equal(f.done.memoryIds.length,2);
 assert.ok(f.done.batches.some((batch:any)=>batch.validationFailures?.some((failure:any)=>failure.phase==='extract')));
 assert.ok((await Promise.all(f.done.memoryIds.map(async (id:string)=>!(await f.node.memories.get(id)).title.includes('Unread')&&!(await f.node.memories.get(id)).title.includes('Context-only')))).every(Boolean));
});

test('HTTP configured-range Memory cannot publish context read before an owner correction supersedes the selected Material',{timeout:30000},async t=>{
 const f=await fixture(t,'corrected-during-read');assert.notEqual(f.done.status,'completed');assert.equal(f.done.memoryIds.length,0);assert.equal((await f.node.memories.list()).length,0);assert.equal(await f.node.materials.get(f.material.ref),undefined);
 assert.equal((await f.node.materials.get(f.material.id))!.attributionContext?.ownerRelation,'third_party');
});

test('HTTP selected originals allow cross-original context citations after the reviewer reads its own authorized pages',{timeout:30000},async t=>{
 const f=await fixture(t,'cross-original-context');assert.equal(f.done.status,'completed',failureSummary(f));assert.equal(f.done.memoryIds.length,2);
 const middle=f.calls.filter(call=>call.target.length===1&&call.target[0].offset===256&&call.target[0].length===256);assert.deepEqual(middle.map(call=>call.phase),['extract','review']);
 assert.ok(!middle[0].seedIds.includes(f.otherId),'cross-original context is not an extraction seed');assert.ok(!middle[1].seedIds.includes(f.otherId),'background stays outside the initial independent review');
 assert.ok(middle[1].contextReads.some(range=>range.id===f.otherId),'the reviewer independently reads the linked original from its existing grant');
 for(const call of middle)assert.ok(call.readRanges.some(range=>range.id===f.otherId&&range.offset===0&&range.length===otherText.length));
 const memory=(await Promise.all(f.done.memoryIds.map(async (id:string)=>await f.node.memories.get(id)))).find((memory:any)=>memory.title==='Generated bicycle repair')!;
 assert.deepEqual(new Set(memory.evidenceIds),new Set(f.selected));assert.ok(memory.evidence.some((span:any)=>span.id===f.otherId&&span.quote===otherText));
 const leaf=f.done.batches.find((batch:any)=>batch.evidenceRanges.length===1&&batch.evidenceRanges[0].offset===256&&batch.evidenceRanges[0].length===256);
 assert.deepEqual(leaf.coverage.map((member:any)=>member.id),[f.selected[0]],'context-original support does not enlarge target coverage');
 assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,5,'the context original gets only its own separately reviewed checkpoint');
});

test('releasing a read context original purges its private draft; explicit Material forgetting still removes published dependent Memory',{timeout:30000},async t=>{
 const f=await fixture(t,'cross-original-context');assert.equal(f.done.status,'completed',failureSummary(f));
 const leaf=f.done.batches.find((batch:any)=>batch.evidenceRanges.length===1&&batch.evidenceRanges[0].offset===256&&batch.evidenceRanges[0].length===256);
 const prior=f.reviewedDrafts.get(leaf.id)![0];assert.ok(String(prior.json).includes(otherText),'the private stage really contains the additional original');
 const dependent=(await Promise.all(f.done.memoryIds.map(async (id:string)=>await f.node.memories.get(id)))).find((memory:any)=>memory.evidenceIds.includes(f.otherId))!;
 const deleted=await f.api('DELETE','/api/captures/'+f.otherCaptureId);assert.equal(deleted.statusCode,200,deleted.body);
 assert.equal(await f.node.store.db.get("SELECT metadata_json::text AS json FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1", [leaf.id]),undefined,'a retired context original cannot remain in a reusable private target phase output');
 const withdrawn=await f.api('GET','/api/memories/'+dependent.id);assert.equal(withdrawn.statusCode,410,withdrawn.body);assert.ok(!withdrawn.body.includes(dependent.statement));assert.equal((await f.api('GET','/api/captures/'+f.otherCaptureId)).statusCode,404);
 await f.node.materials.forget(f.otherMaterialRef.split('@')[0].replace('material:',''));const removed=await f.api('GET','/api/memories/'+dependent.id);assert.equal(removed.statusCode,404,removed.body);
 assert.ok((await f.node.memories.list()).some(memory=>memory.title==='Generated toy-cat reaction'&&memory.status==='published'),'the separately supported target event remains available');
});

test('a reviewer-only context read gains durable dependencies; ordinary deletion and import forgetting have distinct outcomes',{timeout:30000},async t=>{
 const f=await fixture(t,'review-only-context');assert.equal(f.done.status,'completed',failureSummary(f));
 const middle=f.calls.filter(call=>call.target.length===1&&call.target[0].offset===256&&call.target[0].length===256);assert.deepEqual(middle.map(call=>call.phase),['extract','review']);
 assert.ok(middle.every(call=>!call.seedIds.includes(f.otherId)),'neither phase receives the additional original as an initial seed');
 assert.ok(!middle[0].readRanges.some(range=>range.id===f.otherId));assert.ok(middle[1].readRanges.some(range=>range.id===f.otherId));
 const leaf=f.done.batches.find((batch:any)=>batch.evidenceRanges.length===1&&batch.evidenceRanges[0].offset===256&&batch.evidenceRanges[0].length===256);
 const draft=f.reviewedDrafts.get(leaf.id)![0];assert.ok(!String(draft.json).includes(otherText),'extraction did not preserve a body it never read');
 assert.ok(await f.node.store.db.get("SELECT 1 FROM evidence_links WHERE owner_type='memory_batch' AND owner_id=$1 AND target_id=$2 AND role='evidence'", [leaf.id,f.otherId]),'review-only disclosure becomes a durable batch dependency');
 const dependent=(await Promise.all(f.done.memoryIds.map(async (id:string)=>await f.node.memories.get(id)))).find((memory:any)=>memory.evidenceIds.includes(f.otherId))!;assert.ok(dependent);
 const deleted=await f.api('DELETE','/api/captures/'+f.otherCaptureId);assert.equal(deleted.statusCode,200,deleted.body);
 assert.equal(await f.node.store.db.get("SELECT metadata_json::text AS json FROM memory_phase_drafts WHERE kind='memory_phase_output' AND item_id=$1", [leaf.id]),undefined);
 const withdrawn=await f.api('GET','/api/memories/'+dependent.id);assert.equal(withdrawn.statusCode,410,withdrawn.body);assert.ok(!withdrawn.body.includes(dependent.statement));assert.equal((await f.api('GET','/api/captures/'+f.otherCaptureId)).statusCode,404);
 assert.equal((await f.node.memories.get(dependent.id)).id,dependent.id);
 await f.node.store.db.exec(`
   CREATE FUNCTION generated_import_failure() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION 'generated import source failure'; END $$;
   CREATE TRIGGER generated_import_source_failure BEFORE DELETE ON sources FOR EACH ROW
     WHEN (OLD.id=${escapeLiteral(f.material.origin.sourceId)}) EXECUTE FUNCTION generated_import_failure()`);
 assert.notEqual((await f.api('DELETE','/api/imports/'+f.importId)).statusCode,200);
 assert.equal((await f.node.memories.get(dependent.id)).id,dependent.id,'failed source withdrawal rolls back Memory with the source');
 assert.equal((await f.node.sources.getSource(f.material.origin.sourceId)).enabled,true);
 await f.node.store.db.exec('DROP TRIGGER generated_import_source_failure ON sources; DROP FUNCTION generated_import_failure()');
 const forgotten=await f.api('DELETE','/api/imports/'+f.importId);assert.equal(forgotten.statusCode,200,forgotten.body);assert.equal(forgotten.json().retainedSharedSource,false);const removed=await f.api('GET','/api/memories/'+dependent.id);assert.equal(removed.statusCode,404,removed.body);
 await assert.rejects(async ()=>await f.node.memories.get(dependent.id),{statusCode:404});
 assert.equal((await f.node.featureServices.evidenceReader.agent({diagnostics:f.node.diagnostics}).memories!({id:dependent.id})).items.length,0);await f.restart();assert.equal((await f.api('GET','/api/memories/'+dependent.id)).statusCode,404);assert.equal((await f.node.featureServices.evidenceReader.agent({diagnostics:f.node.diagnostics}).memories!({id:dependent.id})).items.length,0);await assert.rejects(async ()=>await f.node.memories.publish(dependent.id,dependent.version),{statusCode:404});
});

for(const scenario of ['unused-context-correction','unused-context-deletion'] as const)test(`HTTP Memory rejects already-disclosed catalog metadata after ${scenario} before a possible body read`,{timeout:30000},async t=>{
 const f=await fixture(t,scenario);assert.equal(f.done.memoryIds.length,0,failureSummary(f));
 assert.notEqual(f.done.status,'completed');assert.ok(f.done.batches.some((batch:{errorCode?:string})=>batch.errorCode==='context_evidence_restricted'));
 // The custom fixture mutates inside its extraction callback. The real host
 // final fence refuses that output before invoking a reviewer or publishing.
 // Native first-request fencing is covered by memory-catalog-metadata-http.
 const middle=f.calls.filter(call=>call.target.length===1&&call.target[0].offset===256&&call.target[0].length===256);assert.deepEqual(middle.map(call=>call.phase),['extract']);
 for(const call of middle){assert.ok(!call.seedIds.includes(f.otherId));assert.ok(!call.readRanges.some(range=>range.id===f.otherId));assert.ok(!call.contextReads.some(range=>range.id===f.otherId));}
 assert.ok(f.done.batches.filter((batch:{errorCode?:string})=>batch.errorCode==='context_evidence_restricted').every((batch:{attempts:number})=>batch.attempts===1),'metadata revocation is not a provider retry');
});
