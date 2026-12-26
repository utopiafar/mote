import {openTestStore} from './helpers/pg-test-harness.js';
import {forgetFixtureOriginal} from './fixtures/forget-original.js';
import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {MemoryPipeline,type MemoryPipelineQuery} from '../src/memory-pipeline.js';
import {MemoryLifecycle} from '../src/memory-lifecycle.js';
import {registerMemoryExtensions} from '../src/lifecycle-extensions.js';
import {FileStore} from '../src/files.js';
import {WorkingMemory} from '../src/working-memory.js';
import {Conversations} from '../src/conversations.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,noteCapture,ProviderFailure} from '@mote/shared';
import {randomUUID} from 'node:crypto';
import {memoryProfile} from '../src/memory-profiles.js';
const empty={answer:'{"memories":[]}',citations:[],trace:[],runId:'fixture'};
test('an authored note can carry coding meaning without inventing a repository identity',async t=>{
 const {store,memories}=await fixture(t),text='Generated: for Harbor I prefer importing first, charts later, for this phase only.';
 const id=randomUUID();await store.ingest(noteCapture({id,deviceId:'fixture',deviceName:'Generated',platform:'import',capturedAt:'2026-06-01T10:00:00Z',text}));
 const claim={domain:'coding',title:'Harbor phase preference',statement:`Import first [${id}]`,uncertainty:'This phase only',admission:{layer:'memory',reason:'Owner preference',scope:'Harbor phase',attribution:'user'},evidenceIds:[id],evidence:[{id,quote:text}],coding:{kind:'preference',scope:'session',applicability:'Harbor, current phase; repository not identified',validation:'user_confirmed'}};
 const extract=async (candidate:unknown)=>await memories.extract(await fixtureMemoryResult(memories,{...empty,answer:JSON.stringify({memories:[candidate]}),citations:[{id,capturedAt:'2026-06-01T10:00:00Z',appName:'Generated',excerpt:text}]}),'fixture',{});
 const saved=(await extract(claim)).items[0];assert.equal(saved.domain,'coding');assert.equal(saved.coding?.scope,'session');assert.equal(saved.scopeRefs,undefined);
 await assert.rejects(async ()=>await extract({...claim,coding:{...claim.coding,scope:'project'}}),{code:'coding_scope'});
 await assert.rejects(async ()=>await extract({...claim,coding:{...claim.coding,validation:'explanation is not an enum'}}),error=>{
  assert.equal((error as {code:string}).code,'coding_contract');assert.match((error as {repairInstruction:string}).repairInstruction,/user_confirmed/);assert.ok(!(error as {repairInstruction:string}).repairInstruction.includes('explanation is not an enum'));return true;
 });
 await assert.rejects(async ()=>await extract({...claim,applicability:'wrong nesting'}),{code:'coding_contract'});
 const correction=await memories.correct(saved.id,{version:saved.version,title:'Corrected Harbor preference',statement:'Generated owner correction: import first only during setup.',uncertainty:'Setup only'});
 const original=(await store.evidence(correction.evidenceIds))[0];assert.equal(original.metadata?.memoryCorrection?.scopeRefs.length,0);assert.equal(memoryProfile(original).skill,'coding-memory');
});
const item=(id:string,session='s1',coding=true)=>({externalId:id,revision:'1',observedAt:'2026-09-15T01:00:00Z',kind:'message',layer:'snapshot',text:'Use a transaction; the rollback test passed.',document:coding?{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:session,projectKey:'project-a',eventId:id,role:'user',part:0,parts:1}}:undefined});
async function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'mote-coding-memory-')),store=await openTestStore(dir),sources=new SourceStore(store),{memories}=memorySource(sources);await sources.register({id:'coding',name:'Generated coding',kind:'coding-agent',deviceId:'fixture',platform:'macos'});t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});return {store,sources,memories};}
async function select(sources:SourceStore,sourceId:string,input:ReturnType<typeof item>){
 const c=input.document?.coding;
 if(!c)return publishMemorySource(sources,sourceId,input);
 const {store}=sources,materials=new MaterialStore(store),original=await sources.upsert(sourceId,input);
 const {provider,projectKey,sessionId}=c,externalId=JSON.stringify([provider,projectKey,sessionId]);
 const identity='projectIdentity' in c&&c.projectIdentity==='unknown'?{projectIdentity:'unknown' as const}:{};
 const material=await materials.publish({id:materialId(sourceId,externalId),kind:'mote.coding-session',schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,title:'Generated session',
   origin:{sourceId,externalId,deviceId:(await sources.getSource(sourceId)).deviceId,provider,projectKey,sessionId,...identity,firstAt:input.observedAt,lastAt:input.observedAt},
   members:[{id:'original',kind:'capture',ref:'capture:'+original.id}],
   blocks:[{id:'body',kind:'text',format:'markdown-fragment',text:input.text,memberIds:['original']}],
   artifacts:[{key:'conversation',state:'ready'}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
 const anchors=await materials.evidenceIds(material.ref);
 assert.equal(anchors.length,1);
 return {id:anchors[0],originalId:original.id,ref:material.ref};
}
test('profiles isolate personal material and different coding sessions, zero results checkpoint and origin replay is idempotent',async t=>{
 const {store,sources,memories}=await fixture(t),ids=[];for(const input of [item('a'),item('b','s2'),item('c','s1',false)])ids.push((await select(sources,'coding',input)).id);
 const calls:MemoryPipelineQuery[]=[];const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{calls.push(input);return empty;}}});
 const job=await pipeline.create({evidenceIds:ids,originKey:'coding-fixture'});assert.equal(job.totalBatches,3);assert.equal((await pipeline.run(job.id)).status,'completed');assert.deepEqual(calls.map(c=>c.skill),['coding-memory','coding-memory','memory-extraction']);assert.equal((await pipeline.create({evidenceIds:ids})).totalBatches,0);assert.equal((await pipeline.create({evidenceIds:ids,originKey:'coding-fixture'})).id,job.id);await pipeline.close();
});
test('unresolved Coding projects keep separate sessions while their owner expressions can produce personal memories',async t=>{
 const {store,sources,memories}=await fixture(t),ids:string[]=[],calls:MemoryPipelineQuery[]=[];
 for(const [session,text] of [['unknown-a','Generated owner: I prefer early trains for family visits.'],['unknown-b','Generated owner: I prefer written itineraries for family visits.']]){
  const source=item(session,session);ids.push((await select(sources,'coding',{...source,text,document:{...source.document,coding:{...source.document!.coding!,projectKey:'unresolved-project',projectName:'Harbor',projectIdentity:'unknown'}}})).id);
 }
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{
  calls.push(input);assert.equal(input.evidenceIds.length,1);const record=(await memories.readEvidence(input.evidenceIds))[0];
  return {...empty,citations:[{id:record.id,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],answer:JSON.stringify({memories:[{domain:'personal',title:'Generated family travel preference',statement:`${record.ocrText} [${record.id}]`,uncertainty:'Owner expression in one unresolved session',admission:{layer:'memory',reason:'Explicit owner preference',scope:'Family travel as expressed',attribution:'user'},evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]})};
 }}});
 const created=await pipeline.create({evidenceIds:ids}),job=await pipeline.run(created.id);assert.equal(job.status,'completed');assert.equal(calls.length,2);assert.equal(job.memoryIds.length,2);
 const saved=await Promise.all(job.memoryIds.map(async id=>await memories.get(id)));assert.ok(saved.every(memory=>memory.domain==='personal'&&memory.coding===undefined));
 assert.deepEqual(saved.flatMap(memory=>memory.scopeRefs!.map(ref=>ref.sessionId)).sort(),['unknown-a','unknown-b']);assert.ok(saved.every(memory=>memory.scopeRefs!.length===1&&memory.scopeRefs![0].projectIdentity==='unknown'));
 await pipeline.close();
});
test('coding candidates require exact original quotes, typed applicability and host-owned scope references',async t=>{
 const {sources,memories}=await fixture(t),ack=await sources.upsert('coding',item('a')),text=item('a').text;
 const claim={title:'Transaction boundary',statement:`Rollback was verified [${ack.id}]`,uncertainty:'Only the recorded test was checked',evidenceIds:[ack.id],evidence:[{id:ack.id,offset:0,quote:text}],coding:{kind:'pitfall',scope:'project',applicability:'When writes must commit together',validation:'tested'}};
 const result={...empty,answer:JSON.stringify({memories:[claim]}),citations:[{id:ack.id,capturedAt:'2026-09-15T01:00:00Z',appName:'Generated',excerpt:text}]};
 const saved=(await memories.extract(await fixtureMemoryResult(memories,result),'fixture',{profile:'coding'})).items[0];assert.equal(saved.domain,'coding');assert.equal(saved.status,'proposed');assert.deepEqual(saved.scopeRefs,[{sourceId:'coding',deviceId:'fixture',provider:'codex',sessionId:'s1',projectKey:'project-a'}]);
 await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,{...result,answer:JSON.stringify({memories:[{...claim,coding:{...claim.coding,scope:'shared'}}]})}),'fixture',{profile:'coding'}),/Only principles/);
 await assert.rejects(async ()=>await memories.extract({...result,answer:JSON.stringify({memories:[{...claim,evidence:undefined}]})},'fixture',{profile:'coding'}),/require/);
});
test('a queued coding batch from an older profile cannot checkpoint the new extraction policy',async t=>{
 const {store,sources,memories}=await fixture(t),ack=await select(sources,'coding',item('a'));let calls=0;
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>{calls++;return empty;}}});
 const job=await pipeline.create({evidenceIds:[ack.id]});
 const row=await store.db.get('SELECT json::text AS json FROM memory_batches WHERE job_id=$1', [job.id]) as {json:string};
 const batch=JSON.parse(row.json);batch.chunks[0].profileVersion='coding-memory@0';
 await store.db.run('UPDATE memory_batches SET json=$1 WHERE id=$2', [JSON.stringify(batch),batch.id]);
 const failed=await pipeline.run(job.id);assert.equal(failed.status,'superseded');assert.equal(failed.errorCode,'skill_changed');assert.equal(calls,0);
 const current=await pipeline.create({evidenceIds:[ack.id]});assert.equal(current.totalBatches,1);assert.equal((await pipeline.run(current.id)).status,'completed');assert.equal(calls,1);await pipeline.close();
});
test('host addresses unique exact coding quotes only inside authorized ranges, without repairing supplied offsets',async t=>{
 const {sources,memories}=await fixture(t),text='🌱 repeat; unique\\noutput; repeat';
 const ack=await sources.upsert('coding',{...item('quotes'),text});
 const claim={title:'Quoted lesson',statement:`A bounded observation [${ack.id}]`,uncertainty:'Fixture only',evidenceIds:[ack.id],coding:{kind:'pitfall',scope:'session',applicability:'This fixture',validation:'observed'}};
 const extract=async (quote:string,offset?:number,ranges?:{id:string;offset:number;length:number}[])=>await memories.extract(await fixtureMemoryResult(memories,{...empty,citations:[{id:ack.id,capturedAt:'2026-09-15T01:00:00Z',appName:'Fixture',excerpt:text}],answer:JSON.stringify({memories:[{...claim,evidence:[{id:ack.id,quote,offset}]}]})}),'fixture',{profile:'coding',evidenceRanges:ranges});
 assert.equal((await extract('unique\\noutput')).items[0].evidence[0].offset,text.indexOf('unique'));
 await assert.rejects(async ()=>await extract('repeat'),{code:'quote_ambiguous'});await assert.rejects(async ()=>await extract('unique\\noutput',0),{code:'quote_offset_mismatch'});
 await assert.rejects(async ()=>await extract('unique\noutput'),{code:'quote_not_found'});
 await assert.rejects(async ()=>await extract('unique\\noutput',undefined,[{id:ack.id,offset:0,length:3}]),{code:'quote_range'});
 const at=text.lastIndexOf('repeat');assert.equal((await extract('repeat',undefined,[{id:ack.id,offset:at,length:6}])).items[0].evidence[0].offset,at);
});
test('coding uploads share durable threshold-or-maximum-wait admission; legacy queued originals and replay remain safe',async t=>{
 const {store,sources,memories}=await fixture(t);let configured=false,now=0;const calls:MemoryPipelineQuery[]=[];
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>configured},phases:{query:async input=>{calls.push(input);assert.equal(input.responseMode,'memory-extraction');return empty;}}});
 const a=await select(sources,'coding',item('a'));
 // A legacy pending original is never an authorization to read raw Coding
 // text. The ready semantic artifact must carry the published session block.
 await store.db.exec('CREATE TABLE coding_memory_inbox(evidence_id TEXT PRIMARY KEY,group_key TEXT,ready_at INTEGER)');
 await store.db.run('INSERT INTO coding_memory_inbox VALUES($1,$2,$3)', [a.originalId,'legacy-session',0]);
 const interpret=async(selected:Awaited<ReturnType<typeof select>>)=>{
   const [record]=await memories.readEvidence([selected.id]);
   const key=sha256(selected.id);
   await store.archive.save(key,key,key,{kind:'semantic',text:'Generated scoped interpretation',
     metadata:{evidenceRanges:[{id:selected.id,offset:0,length:record.ocrText.length}]}},
     [{id:selected.originalId,fingerprint:(await store.archive.fingerprint(selected.originalId))!}],'fixture','1','fixture');
 };
 const lifecycle=new MemoryLifecycle(store,()=>configured,()=>now),files=new FileStore(store,sources),working=new WorkingMemory(store,new Conversations(store));
 await registerMemoryExtensions({lifecycle,store,files,memories,pipeline,working,model:()=> 'fixture',query:async()=>empty,semanticArtifacts:async ids=>ids});
 const settings=lifecycle.settings();for(const key of ['consolidation','working','insights'] as const)settings[key].enabled=false;settings.extraction.minChanges=2;await lifecycle.configure(settings);
 now=6*3600000;await lifecycle.tick();assert.equal(calls.length,0,'wait for model');configured=true;await lifecycle.tick();assert.equal(calls.length,0,'unaggregated evidence does not fabricate artifact coverage');
 const before=(await store.db.get('SELECT count(*) n FROM changes'))!.n;
 await assert.rejects(sources.upsert('coding',item('rollback'),undefined,()=>{throw Error('fixture rollback');}),/fixture rollback/);assert.equal((await store.db.get('SELECT count(*) n FROM changes'))!.n,before);
 const b=await select(sources,'coding',item('b','s2'));await store.archive.aggregate(100);await interpret(a);await interpret(b);now=0;await lifecycle.tick();assert.equal(calls.length,2,'quantity threshold admits both ready segments without an interval barrier');now=6*3600000;await lifecycle.tick();
 assert.equal(calls.length,2);assert.ok(calls.some(c=>c.evidenceIds.includes(a.id)));assert.ok(calls.every(c=>c.skill==='coding-memory'));
 await sources.upsert('coding',item('a'));now+=6*3600000;await lifecycle.tick();assert.equal(calls.length,2,'duplicate acknowledgements do not generate work');
 await lifecycle.close();await pipeline.close();
});

test('consolidation retains coding contracts and checkpoints each domain across a failed mixed window',async t=>{
 const {store,sources,memories}=await fixture(t);let now=0,failCoding=true;const calls:string[]=[];
 const personal=(await select(sources,'coding',item('personal','s1',false))).id,session=await select(sources,'coding',item('coding')),coding=session.id;
 const result=(id:string,isCoding:boolean,consolidated=false)=>({...empty,answer:JSON.stringify({memories:[{admission:{layer:'memory',reason:'Reusable transaction invariant',scope:'Generated project',attribution:'user'},...(consolidated?{relatedMemoryIds:[originals.find(m=>m.evidenceIds.includes(id))!.id]}:{}),title:consolidated?'Consolidated':'Episode',statement:`${consolidated?'Consolidated':'Observed'} transaction [${id}]`,uncertainty:'Generated evidence only',evidenceIds:[id],evidence:[{id,offset:0,quote:item('a').text}],...(isCoding?{coding:{kind:'pitfall',scope:'project',applicability:'Atomic writes',validation:'tested'}}:{})}]}),citations:[{id,capturedAt:'2026-09-15T01:00:00Z',appName:'Generated',excerpt:item('a').text}]});
 const lifecycle=new MemoryLifecycle(store,()=>true,()=>now),pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async()=>empty}});
 const files=new FileStore(store,sources),working=new WorkingMemory(store,new Conversations(store));
 await registerMemoryExtensions({lifecycle,store,files,memories,pipeline,working,model:()=> 'fixture',query:async input=>{assert.equal(input.responseMode,'memory-extraction');const selected=JSON.parse(input.question.slice(input.question.lastIndexOf('\n')+1)) as string[];assert.equal(selected.length,1);const isCoding=(await memories.get(selected[0])).domain==='coding';calls.push(isCoding?'coding':'personal');if(isCoding&&failCoding)throw new ProviderFailure({category:'transient',code:'provider_unavailable',executionStarted:false,retryAfterMs:120000});input.onEvidence?.(await memories.readEvidence([isCoding?coding:personal]));return result(isCoding?coding:personal,isCoding,true);}});
 const settings=lifecycle.settings();for(const key of ['working','insights'] as const)settings[key].enabled=false;settings.consolidation.minChanges=2;await lifecycle.configure(settings);
 const originals=[(await memories.extract(await fixtureMemoryResult(memories,result(personal,false)),'fixture')).items[0],(await memories.extract(await fixtureMemoryResult(memories,result(coding,true)),'fixture',{profile:'coding'})).items[0]];
 now=24*3600000;await lifecycle.tick();assert.deepEqual(calls,['personal','personal','coding']);assert.equal((await memories.page({tier:'consolidated'})).items.length,1);
 const waiting=(await lifecycle.view()).extensions.find(extension=>extension.id==='consolidation')!;assert.equal(waiting.status,'retry_wait');assert.equal(waiting.failures,1);assert.equal(waiting.retryAt,now+120000);assert.deepEqual(JSON.parse(waiting.active!.checkpoint!).completed,['personal']);
 failCoding=false;now+=121000;await lifecycle.tick();assert.deepEqual(calls,['personal','personal','coding','coding','coding'],'completed personal generation is not repeated');
 const consolidated=(await memories.page({tier:'consolidated',level:'detail'})).items;assert.equal(consolidated.length,2);
 const code=consolidated.find(m=>m.domain==='coding')!;assert.equal(code.coding?.scope,'project');assert.deepEqual(code.scopeRefs,[{sourceId:'coding',deviceId:'fixture',provider:'codex',sessionId:'s1',projectKey:'project-a'}]);assert.deepEqual((await memories.get(code.id)).relatedMemoryIds,[originals[1].id]);
 await forgetFixtureOriginal(store,session.originalId);await assert.rejects(async ()=>await memories.get(code.id));assert.equal((await memories.page({tier:'consolidated'})).items.length,1);
 await lifecycle.close();await pipeline.close();
});

test('identical project and session labels on different sources and devices never share extraction batches',async t=>{
 const {store,sources,memories}=await fixture(t);
 for(const [id,deviceId] of [['other-source','fixture'],['other-device','fixture-2']])await sources.register({id,name:id,kind:'coding-agent',deviceId,platform:'macos'});
 const evidenceIds=[];for(const source of ['coding','other-source','other-device'])evidenceIds.push((await select(sources,source,item(source))).id);
 const calls:MemoryPipelineQuery[]=[];
 const pipeline=fixtureMemoryPipeline({store,memories,admission:memorySource(sources).admission,models:{model:()=> 'fixture',configured:()=>true},phases:{query:async input=>{calls.push(input);return empty;}}});
 const job=await pipeline.create({evidenceIds});assert.equal(job.totalBatches,3);await pipeline.run(job.id);
 assert.equal(calls.length,3);assert.ok(calls.every(call=>call.evidenceIds.length===1));await pipeline.close();
});
