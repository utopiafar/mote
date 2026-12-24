import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {reviewMemory,memoryReviewReceipt} from '../src/memory-review.js';
import {MaterialStore} from '../src/materials.js';
import {SourcePipelineRuntime} from '../src/source-pipelines.js';

async function fixture(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-automatic-memory-'));let store=await openTestStore(directory),memories=new MemoryStore(store),sources=new SourceStore(store);
 await sources.register({id:'generated',name:'Generated fixtures',kind:'custom',deviceId:'fixture',platform:'import'});
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 return {get store(){return store;},get memories(){return memories;},async add(text:string,date='2026-01-01T00:00:00Z',externalId=randomUUID()){return (await sources.upsert('generated',{externalId,revision:'1',observedAt:date,kind:'message',layer:'original',text})).id;},async restart(options:ConstructorParameters<typeof Store>[1]={},beforeMemoryStore?:(store:Store)=>void){await store.close();store=await openTestStore(directory,options);beforeMemoryStore?.(store);memories=new MemoryStore(store);sources=new SourceStore(store);}};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
// Explicit privacy erasure uses the strict SQL participant; ordinary owner
// release keeps the remaining semantic refusal, exercised by retention tests.
async function eraseOriginal(f:Fixture,id:string){await f.store.db.transaction(async()=>{await f.store.deleteInTransaction(id);});}
async function output(f:Fixture,ids:string[],statement='Generated personal conclusion',extra:Record<string,unknown>={}):Promise<QueryResult>{return {answer:JSON.stringify({memories:[{title:'Generated Memory',statement:statement+' '+ids.map(id=>`[${id}]`).join(' '),uncertainty:'Generated fixture, no real personal data.',evidenceIds:ids,evidence:await Promise.all(ids.map(async id=>({id,quote:(await f.store.evidence([id]))[0].ocrText}))),admission:{layer:'memory',scope:'fixture',reason:'Explicit owner statement in generated evidence',attribution:'user'},...extra}]}),runId:randomUUID(),trace:[],citations:await Promise.all(ids.map(async id=>({id,capturedAt:(await f.store.evidence([id]))[0].capturedAt,appName:'Generated fixture',excerpt:''})))};}
async function reviewed(f:Fixture,result:QueryResult,options:{signal?:AbortSignal;onQuery?:(input:QueryInput)=>Promise<void>|void;skill?:QueryInput['skill']}={}){
 let comparisons=0;
 const input:QueryInput={question:'Extract generated memory',signal:options.signal,skill:options.skill??'memory-extraction',responseMode:'memory-extraction',evidenceIds:result.citations.map(c=>c.id)};
 const answer=await reviewMemory(input,result,async query=>{
   if(query.question.startsWith('Host Memory deletion review.'))comparisons++;
   await options.onQuery?.(query);
   return {...result};
 },{deletions:f.memories.deletions});
 return {result:answer,receipt:memoryReviewReceipt(answer)!,comparisons};
}
async function save(f:Fixture,result:QueryResult){const r=await reviewed(f,result);return (await f.memories.extract(await fixtureMemoryResult(f.memories,r.result),'fixture',{reviewReceipt:r.receipt})).items;}

test('reviewed memories and supersession become active atomically, preserving time-scoped history',async t=>{
 const f=await fixture(t),oldId=await f.add('I currently prefer afternoon meetings.'),newId=await f.add('From February I prefer morning meetings.','2026-02-01T00:00:00Z');
 const [old]=await save(f,await output(f,[oldId],'Afternoon preference',{validFrom:'2026-01-01T00:00:00Z'}));assert.equal(old.status,'published');
 const [next]=await save(f,await output(f,[oldId,newId],'Morning preference',{validFrom:'2026-02-01T00:00:00Z',relations:[{kind:'supersedes',memoryId:old.id,version:old.version,fingerprint:old.fingerprint}]}));
 assert.equal(next.status,'published');assert.equal((await f.memories.get(old.id)).supersededBy,next.id);
 assert.deepEqual((await f.memories.page({asOf:'2026-01-15T00:00:00Z'})).items.map(m=>m.id),[old.id]);assert.deepEqual((await f.memories.page({asOf:'2026-02-15T00:00:00Z'})).items.map(m=>m.id),[next.id]);assert.equal((await f.memories.page({includeHistory:true})).items.length,2);
});

test('a relation loses its version race to an owner correction without partial automatic writes',async t=>{
 const f=await fixture(t),id=await f.add('Generated scoped preference.'),[old]=await save(f,await output(f,[id]));
 const reviewedReplacement=await reviewed(f,await output(f,[id],'Generated replacement',{relations:[{kind:'supersedes',memoryId:old.id,version:old.version,fingerprint:old.fingerprint}]}));
 const corrected=await f.memories.correct(old.id,{version:old.version,title:'Owner correction',statement:'This preference concerns only one project.'});
 await assert.rejects(async ()=>await f.memories.extract(await fixtureMemoryResult(f.memories,reviewedReplacement.result),'fixture',{reviewReceipt:reviewedReplacement.receipt}),{statusCode:409});
 assert.equal((await f.memories.get(old.id)).supersededBy,corrected.id);assert.equal((await f.memories.page({includeHistory:true})).items.length,2);
});

test('deleting an unpublished supersession proposal does not require an unestablished ancestor edge',async t=>{
 const f=await fixture(t),id=await f.add('Generated original for a proposal.'),[old]=await save(f,await output(f,[id]));
 const proposal=(await f.memories.extract(await fixtureMemoryResult(f.memories,await output(f,[id],'Generated draft replacement',{relations:[{kind:'supersedes',memoryId:old.id,version:old.version,fingerprint:old.fingerprint}]})),'fixture')).items[0];
 const stale=(await f.memories.extract(await fixtureMemoryResult(f.memories,await output(f,[id],'Another generated draft',{relations:[{kind:'supersedes',memoryId:old.id,version:old.version,fingerprint:old.fingerprint}]})),'fixture')).items[0];
 await f.store.db.run("UPDATE memories SET json=jsonb_set(json,'{status}',to_jsonb('stale'::text)) WHERE id=$1", [stale.id]);
 assert.equal(proposal.status,'proposed');assert.equal((await f.memories.get(old.id)).supersededBy,undefined);
 assert.equal((await f.memories.delete(proposal.id)).deleted,1);
 assert.equal((await f.memories.get(old.id)).supersededBy,undefined);
 assert.ok((await f.memories.deletions.export())[0].dependencies.includes(id));
 assert.equal((await f.memories.delete(stale.id)).deleted,1,'an invalidated proposal also has no established supersession edge');
});

test('archive restore distinguishes a corrected unpublished proposal from an established supersession',async t=>{
 const source=await fixture(t),id=await source.add('Generated archive proposal original.'),[old]=await save(source,await output(source,[id]));
 const proposal=(await source.memories.extract(await fixtureMemoryResult(source.memories,await output(source,[id],'Generated unpublished proposal',{relations:[{kind:'supersedes',memoryId:old.id,version:old.version,fingerprint:old.fingerprint}]})),'fixture')).items[0];
 const corrected=await source.memories.correct(proposal.id,{version:proposal.version,title:'Owner correction of draft',statement:'Generated owner correction of an unpublished proposal.'});
 assert.equal((await source.memories.get(proposal.id)).version,2);
 assert.equal((await source.memories.get(old.id)).supersededBy,undefined,'the proposed relation was never applied');
 const restored=await fixture(t);await restored.store.importArchive(await source.store.exportArchive(2_000_000));
 assert.equal((await restored.memories.get(proposal.id)).status,'stale');
 assert.equal((await restored.memories.get(proposal.id)).staleReason,'restored_archive');
 assert.equal((await restored.memories.delete(corrected.id)).deleted,1);
 assert.ok((await restored.memories.deletions.export())[0].dependencies.includes(id));
 assert.equal((await restored.memories.get(old.id)).supersededBy,undefined);

 const actual=await fixture(t),firstId=await actual.add('Generated published archive original.'),[first]=await save(actual,await output(actual,[firstId]));
 const [published]=await save(actual,await output(actual,[firstId],'Published replacement',{relations:[{kind:'supersedes',memoryId:first.id,version:first.version,fingerprint:first.fingerprint}]}));
 const next=await actual.memories.correct(published.id,{version:published.version,title:'Owner correction of published',statement:'Generated correction of published replacement.'});
 const corrupted=await fixture(t);await corrupted.store.importArchive(await actual.store.exportArchive(2_000_000));
 assert.equal((await corrupted.memories.get(published.id)).version,3);
 await corrupted.store.db.run("UPDATE memories SET json=(json #- '{supersededBy}') WHERE id=$1", [first.id]);
 await assert.rejects(async ()=>await corrupted.memories.delete(next.id),{statusCode:409},'a published relation missing its reverse edge fails closed after restore');
 assert.equal((await corrupted.memories.deletions.export()).length,0);
 assert.equal((await corrupted.memories.get(next.id)).status,'stale');
});

test('deletion survives restart and deterministically rejects duplicated originals and another strategy version',async t=>{
 const f=await fixture(t),text='I tried a pottery workshop once.',id=await f.add(text),[old]=await save(f,await output(f,[id],'Pottery is a lasting hobby'));
 await f.memories.delete(old.id);assert.equal((await f.store.evidence([id])).length,1);await f.restart();
 const duplicate=await f.add(text),paraphrase=await output(f,[duplicate],'The user has an enduring enthusiasm for ceramics');
 const check=await reviewed(f,paraphrase);assert.equal(check.comparisons,0);assert.deepEqual(JSON.parse(check.result.answer).memories,[]);
 assert.equal((await f.memories.extract(await fixtureMemoryResult(f.memories,check.result),'fixture',{reviewReceipt:check.receipt,skillVersion:'entirely-different-strategy@9'})).items.length,0);assert.equal((await f.memories.list()).length,0);
});

for(const rejectAll of [false,true])test(`deletion filter remaps selected candidate ownership when ${rejectAll?'all candidates':'the first and middle candidates'} are removed`,async t=>{
 const f=await fixture(t),id=await f.add('Generated deletion routing original.'),freshId=await f.add('Generated independent fresh original.','2026-02-01T00:00:00Z'),[old]=await save(f,await output(f,[id],'Generated removed conclusion'));
 await f.memories.delete(old.id);await f.restart();
 const candidates=await Promise.all(Array.from({length:4},async (_,index)=>({...JSON.parse((await output(f,[rejectAll||index%2===0?id:freshId])).answer).memories[0],title:'Generated candidate '+index})));
 const coverage=[{key:'a'.repeat(64),state:'checked',candidateIndexes:[0,1,2,3]},{key:'b'.repeat(64),state:'checked',candidateIndexes:[0,2]},{key:'c'.repeat(64),state:'incomplete',candidateIndexes:[0,2],reason:'Generated final passage was not assessed'}];
 const draft={...await output(f,[id,freshId]),answer:JSON.stringify({memories:candidates,coverage})};
 const checked=await f.memories.deletions.review({question:'Generated deletion constraints',responseMode:'memory-extraction',evidenceIds:[id,freshId],taskContext:{turns:[],memoryWork:{workContract:'range-evaluation@1'}}},draft);
 const value=JSON.parse(checked.answer);assert.deepEqual(value.memories.map((candidate:{title:string})=>candidate.title),rejectAll?[]:['Generated candidate 1','Generated candidate 3']);
 assert.deepEqual(value.coverage,[{...coverage[0],state:rejectAll?'no_candidates':'checked',candidateIndexes:rejectAll?[]:[0,1]},{...coverage[1],state:'no_candidates',candidateIndexes:[]},{...coverage[2],candidateIndexes:[]}]);
 assert.equal((await f.memories.list()).length,0);assert.equal((await f.store.evidence([id]))[0].ocrText,'Generated deletion routing original.');
});

test('deleting a twice-corrected Memory tracks every superseded original and allows reconsideration on fresh evidence',async t=>{
 const f=await fixture(t),text='Generated owner wanted an Android quick-recording entry for a sample project.',originalId=await f.add(text),[original]=await save(f,await output(f,[originalId],'Generated quick-recording plan'));
 const unrelatedId=await f.add('Generated unrelated preference for a different sample.'),[unrelated]=await save(f,await output(f,[unrelatedId],'Unrelated generated preference'));
 const first=await f.memories.correct(original.id,{version:original.version,title:'First owner correction',statement:'Generated correction: it was a tentative idea, not a completed feature.'});
 const current=await f.memories.correct(first.id,{version:first.version,title:'Second owner correction',statement:'Generated correction: retain the tentative scope for this sample project only.'});
 // Later metadata revisions do not erase the content fingerprint pinned by
 // the supersession relation or make an explicit deletion impossible.
 await f.store.db.run("UPDATE memories SET json=jsonb_set(json,'{version}',to_jsonb(4)) WHERE id=$1", [first.id]);
 await f.memories.delete(current.id);
 const deletion=(await f.memories.deletions.export())[0],expected=[originalId,first.evidenceIds[0],current.evidenceIds[0]].sort();
 assert.deepEqual([...deletion.dependencies].sort(),expected);
 assert.equal((await f.store.evidence([originalId])).length,1,'deletion retains the original');
 assert.equal((await f.memories.get(unrelated.id)).status,'published','unrelated Memory remains');
 assert.equal((await f.memories.get(original.id)).supersededBy,first.id,'historical Memory is not resurrected');
 await f.restart();
 const replay=await f.add(text),candidate=await output(f,[replay],'A lasting Android quick-recording preference');
 const blocked=await reviewed(f,candidate,{skill:'coding-memory'});
 assert.equal(blocked.comparisons,0,'reimported old event is rejected deterministically with no extra LLM judge call');
 assert.deepEqual(JSON.parse(blocked.result.answer).memories,[]);
 assert.equal((await f.memories.extract(await fixtureMemoryResult(f.memories,blocked.result),'fixture',{reviewReceipt:blocked.receipt,skillVersion:'changed-recipe@9'})).items.length,0);
 const fresh=await f.add('Generated later owner confirms using the quick entry every day.','2026-02-01T00:00:00Z');
 const reconsidered=await reviewed(f,await output(f,[replay,fresh],'Generated quick-recording preference with new support'));
 assert.equal(reconsidered.comparisons,0);assert.equal((await f.memories.extract(await fixtureMemoryResult(f.memories,reconsidered.result),'fixture',{reviewReceipt:reconsidered.receipt})).items[0].status,'published');
});

test('missing or mismatched supersession ancestors do not leave a partial deletion intent',async t=>{
 const f=await fixture(t),id=await f.add('Generated correction lineage original.'),[old]=await save(f,await output(f,[id]));
 const current=await f.memories.correct(old.id,{version:old.version,title:'Generated correction',statement:'Generated correction note.'});
 const unchanged=(await f.store.db.get('SELECT json::text AS json FROM memories WHERE id=$1', [current.id]))!.json;
 await f.store.db.run("UPDATE memories SET json=jsonb_set(json,'{relations,0,fingerprint}',to_jsonb($1::text)) WHERE id=$2", ['0'.repeat(64),current.id]);
 await assert.rejects(async ()=>await f.memories.delete(current.id),{statusCode:409});
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_deletions'))!.n,0);
 assert.ok(await f.store.db.get('SELECT id FROM memories WHERE id=$1', [current.id]));
 await f.store.db.run('UPDATE memories SET json=$1 WHERE id=$2', [unchanged,current.id]);
 await f.store.db.run('DELETE FROM memories WHERE id=$1', [old.id]);
 await assert.rejects(async ()=>await f.memories.delete(current.id),{statusCode:409});
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_deletions'))!.n,0);
 assert.ok(await f.store.db.get('SELECT id FROM memories WHERE id=$1', [current.id]));
});

test('a cyclic stored supersession lineage fails closed before changing deletion state',async t=>{
 const f=await fixture(t),id=await f.add('Generated original for a malformed cycle.'),[old]=await save(f,await output(f,[id]));
 const first=await f.memories.correct(old.id,{version:old.version,title:'First correction',statement:'Generated first correction.'});
 const current=await f.memories.correct(first.id,{version:first.version,title:'Second correction',statement:'Generated second correction.'});
 // Simulate a corrupt persisted graph whose pins and reverse pointers look
 // individually valid. A traversal still must stop at the repeated node.
 const firstStored=await f.memories.get(first.id),currentStored=await f.memories.get(current.id);
 firstStored.relations=[{kind:'supersedes',memoryId:current.id,fingerprint:current.fingerprint,version:current.version}];
 firstStored.correction={memoryId:current.id,fingerprint:current.fingerprint,noteId:first.evidenceIds[0]};
 currentStored.version=(currentStored.version??1)+1;currentStored.supersededBy=first.id;
 await f.store.db.run('UPDATE memories SET json=$1 WHERE id=$2', [JSON.stringify(firstStored),first.id]);
 await f.store.db.run('UPDATE memories SET json=$1 WHERE id=$2', [JSON.stringify(currentStored),current.id]);
 await assert.rejects(async ()=>await f.memories.delete(current.id),{statusCode:409});
 assert.equal((await f.store.db.get('SELECT count(*) n FROM memory_deletions'))!.n,0);
 assert.ok(await f.store.db.get('SELECT id FROM memories WHERE id=$1', [current.id]));
});

test('deleted evidence alone stays suppressed while genuinely new evidence allows reconsideration',async t=>{
 const f=await fixture(t),id=await f.add('I tried pottery once.'),[old]=await save(f,await output(f,[id],'Pottery is a lasting hobby'));await f.memories.delete(old.id);
 const denied=await reviewed(f,await output(f,[id],'Pottery remains my lasting hobby'));assert.equal(denied.comparisons,0);assert.equal(JSON.parse(denied.result.answer).memories.length,0);
 const fresh=await f.add('I have now joined a weekly pottery club because this is my long-term hobby.','2026-03-01T00:00:00Z');
 const allowed=await reviewed(f,await output(f,[id,fresh],'Pottery has become an ongoing hobby'));
 assert.equal(allowed.comparisons,0);assert.equal((await f.memories.extract(await fixtureMemoryResult(f.memories,allowed.result),'fixture',{reviewReceipt:allowed.receipt})).items[0].status,'published');
});

test('an independent later expression is new evidence and unrelated private deletions never trigger extra calls',async t=>{
 const f=await fixture(t),text='I enjoy pottery.',id=await f.add(text),[old]=await save(f,await output(f,[id]));await f.memories.delete(old.id);
 const later=await f.add(text,'2026-02-01T00:00:00Z');
 const result=await reviewed(f,await output(f,[later]));
 assert.equal(result.comparisons,0);assert.equal((await f.memories.extract(await fixtureMemoryResult(f.memories,result.result),'fixture',{reviewReceipt:result.receipt})).items.length,1);
 const blocked=await reviewed(f,await output(f,[id]));
 assert.equal(blocked.comparisons,0);assert.equal(JSON.parse(blocked.result.answer).memories.length,0);
});

test('a cached or in-flight verdict cannot commit after a new deletion, and cancellation issues no receipt',async t=>{
 const f=await fixture(t),id=await f.add('Generated preference'),draft=await output(f,[id]),[old]=await save(f,draft);
 const prior=await reviewed(f,{...draft,answer:draft.answer.replace('Generated personal conclusion','Different wording')});await f.memories.delete(old.id);
 await assert.rejects(async ()=>await f.memories.extract(await fixtureMemoryResult(f.memories,prior.result),'fixture',{reviewReceipt:prior.receipt}),{statusCode:409});
 const abort=new AbortController();await assert.rejects(reviewed(f,draft,{signal:abort.signal,onQuery:()=>abort.abort()}),{name:'AbortError'});assert.equal((await f.memories.list()).length,0);
});

test('deletion invalidates dependent consolidation cards and raw retention removes private deletion payloads',async t=>{
 const f=await fixture(t),id=await f.add('Generated owner statement'),[old]=await save(f,await output(f,[id]));
 const parent=await output(f,[id],'Synthesis with an explicitly new relationship',{relatedMemoryIds:[old.id]});const reviewedParent=await reviewed(f,parent);
 const derived=(await f.memories.extract(await fixtureMemoryResult(f.memories,reviewedParent.result),'fixture',{tier:'consolidated',relatedMemoryIds:[old.id],reviewReceipt:reviewedParent.receipt})).items[0];
 await f.memories.delete(old.id);assert.equal((await f.memories.get(derived.id)).staleReason,'memory_deleted');assert.equal((await f.memories.list()).length,0);
 assert.equal(Number((await f.store.db.get('SELECT count(*) n FROM memory_deletions'))!.n),1);
 await f.store.prune('2027-01-01T00:00:00Z');assert.equal(Number((await f.store.db.get('SELECT count(*) n FROM memory_deletions'))!.n),0);assert.equal(Number((await f.store.db.get("SELECT count(*) n FROM evidence_links WHERE owner_type='memory_deletion'"))!.n),0);
});

test('reopening never publishes proposed drafts or removes checkpoints; explicit fresh review activates them',async t=>{
 const f=await fixture(t),id=await f.add('Legacy generated statement'),draft=await output(f,[id]);
 const pending=(await f.memories.extract(await fixtureMemoryResult(f.memories,draft),'fixture')).items[0];await f.store.db.run('INSERT INTO memory_checkpoints VALUES($1,$2,$3)', ['legacy-key',id,new Date().toISOString()]);await f.restart();
 assert.equal((await f.memories.get(pending.id)).status,'proposed');assert.equal(Number((await f.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n),1);
 const [active]=await save(f,draft);assert.equal(active.id,pending.id);assert.equal(active.status,'published');
 const id2=await f.add('Reviewed legacy generated statement','2026-02-01T00:00:00Z'),draft2=await output(f,[id2]),legacy=(await f.memories.extract(await fixtureMemoryResult(f.memories,draft2),'fixture',{reviewReceipt:{policy:'bounded-exact-review@1',decision:'independent',draftRunId:'legacy',reviewRunId:'legacy-review',checkedAt:new Date().toISOString()}})).items[0];
 assert.equal(legacy.status,'proposed');await f.restart();assert.equal((await f.memories.get(legacy.id)).status,'proposed');
});

test('changing a source revision with only unrelated appended text does not make its old proof new',async t=>{
 const f=await fixture(t),external='stable-document',id=await f.add('I tried pottery once.','2026-01-01T00:00:00Z',external),[old]=await save(f,await output(f,[id],'Pottery is a lasting hobby'));await f.memories.delete(old.id);
 const sources=new SourceStore(f.store),changed=(await sources.upsert('generated',{externalId:external,revision:'2',observedAt:'2026-02-01T00:00:00Z',kind:'message',layer:'original',text:'I tried pottery once. The generated sky is cloudy.'})).id;
 const draft=await output(f,[changed],'Pottery is a lasting hobby',{evidence:[{id:changed,quote:'I tried pottery once.'}]});
 const denied=await reviewed(f,draft);assert.equal(denied.comparisons,0);assert.equal(JSON.parse(denied.result.answer).memories.length,0);
});

test('deletion removes matching candidates during review and a simultaneous second deletion fences the review',async t=>{
 const f=await fixture(t),id=await f.add('Generated interest'),draft=await output(f,[id]),[old]=await save(f,draft);
 const input:QueryInput={question:'Generated extraction',contextTime:'2026-01-01T00:00:00Z',skill:'memory-extraction',evidenceIds:[id],evidenceRanges:[{id,offset:0,length:18}],validateOutput:()=>undefined};let reviews=0,comparisons=0;
 const query=async(request:QueryInput)=>{if(request.question.startsWith('Host Memory deletion review.'))comparisons++;reviews++;return {...draft};};
 const options={snapshot:()=> 'fixed-original',deletions:f.memories.deletions};await reviewMemory(input,draft,query,options);assert.equal(reviews,1);
 await f.memories.delete(old.id);const checked=await reviewMemory(input,draft,query,options);assert.equal(reviews,2);assert.equal(comparisons,0);assert.equal(JSON.parse(checked.answer).memories.length,0);
 const unrelated=await f.add('A genuinely independent new record.','2026-03-01T00:00:00Z'),[second]=await save(f,await output(f,[unrelated]));
 await assert.rejects(reviewed(f,draft,{onQuery:async ()=>{await f.memories.delete(second.id);}}),{statusCode:409});
});

test('portable archives retain deletion intent, reject identity tampering atomically, and reject incomplete archives',async t=>{
 const f=await fixture(t),id=await f.add('Generated temporary interest'),[old]=await save(f,await output(f,[id]));await f.memories.delete(old.id);
 const archive=await f.store.exportArchive(2_000_000),restored=await fixture(t);await restored.store.importArchive(archive);
 const checked=await reviewed(restored,await output(restored,[id],'Paraphrased generated interest'));assert.equal(checked.comparisons,0);assert.equal(JSON.parse(checked.result.answer).memories.length,0);
 await restored.store.importArchive(archive);assert.equal(Number((await restored.store.db.get('SELECT count(*) n FROM memory_deletions'))!.n),1);
 const bad=await structuredClone(archive);bad.memoryDeletions[0].originKeys=['event:'+sha256('tampered')];const target=await fixture(t);
 await assert.rejects(target.store.importArchive(bad),/identity mismatch/);assert.equal((await target.store.evidence([id])).length,0);assert.equal(Number((await target.store.db.get('SELECT count(*) n FROM memory_deletions'))!.n),0);
 const legacy={...archive,version:1,memoryDeletions:undefined};await assert.rejects(target.store.importArchive(legacy));assert.equal((await target.store.evidence([id])).length,0);
});


test('portable merge applies owner deletion to an existing active card and its consolidation',async t=>{
 const f=await fixture(t),id=await f.add('Generated merge evidence'),[old]=await save(f,await output(f,[id])),baseline=await f.store.exportArchive(2_000_000),target=await fixture(t);
 await target.store.importArchive(baseline);await target.store.db.run('UPDATE memories SET json=$1 WHERE id=$2', [JSON.stringify(old),old.id]);
 const draft=await output(target,[id],'Generated synthesis',{relatedMemoryIds:[old.id]}),check=await reviewed(target,draft),child=(await target.memories.extract(await fixtureMemoryResult(target.memories,check.result),'fixture',{tier:'consolidated',relatedMemoryIds:[old.id],reviewReceipt:check.receipt})).items[0];
 await f.memories.delete(old.id);await target.store.importArchive(await f.store.exportArchive(2_000_000));await assert.rejects(async ()=>await target.memories.get(old.id),{statusCode:404});assert.equal((await target.memories.get(child.id)).staleReason,'memory_deleted');assert.equal((await target.memories.list()).length,0);
});

test('partial original retention keeps the independent owner rule until explicit privacy deletion and drops proof text',async t=>{
 const f=await fixture(t),a=await f.add('Generated source A old proof.'),b=await f.add('Generated source B old proof.','2026-03-01T00:00:00Z'),[old]=await save(f,await output(f,[a,b],'Generated conclusion explicitly deleted by owner'));
 await f.memories.delete(old.id);await f.store.prune('2026-02-01T00:00:00Z');const [intent]=await f.memories.deletions.export();assert.deepEqual(intent.dependencies,[b]);assert.deepEqual(intent.originalTexts,[]);assert.equal(intent.statement,old.statement);
 const checked=await reviewed(f,await output(f,[b],'Same generated conclusion in other wording'));assert.equal(checked.comparisons,0);assert.equal(JSON.parse(checked.result.answer).memories.length,0);
 const restored=await fixture(t);await restored.store.importArchive(await f.store.exportArchive(2_000_000));assert.deepEqual(await restored.memories.deletions.export(),[intent]);
 await eraseOriginal(f,b);assert.deepEqual(await f.memories.deletions.export(),[]);
});

test('forgetting a Coding archive removes private deletion intent even without capture roots',async t=>{
 const f=await fixture(t),materials=new MaterialStore(f.store),runtime=new SourcePipelineRuntime(f.store,materials,[],testScope(t));await runtime.ready;t.after(()=>runtime.close());
 const sources=new SourceStore(f.store,runtime);await sources.register({id:'coding',name:'Generated coding',kind:'coding-agent',deviceId:'fixture',platform:'macos'});await runtime.configure('coding',{settleSeconds:0});
 await sources.upsert('coding',{externalId:'event-1',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'snapshot',text:'Generated owner preference: use written decisions for batch tasks.',document:{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:'fixture-session',projectKey:'fixture-project',eventId:'000001',role:'user',part:0,parts:1}}});await runtime.tick();
 const material=(await materials.list()).items[0],memories=new MemoryStore(f.store,async ids=>[...await f.store.evidence(ids),...await materials.evidence(ids)],async id=>await materials.isCurrentEvidence(id)||await f.store.isCurrentEvidence(id)),ids=await materials.evidenceIds(material.id),records=await memories.readEvidence(ids);
 const draft={answer:JSON.stringify({memories:[{title:'Generated private policy',statement:'Generated private preference '+ids.map(id=>'['+id+']').join(' '),uncertainty:'Generated only',evidenceIds:ids,evidence:records.map(r=>({id:r.id,quote:r.ocrText}))}]}),citations:records.map(r=>({id:r.id,capturedAt:r.capturedAt,appName:'Generated',excerpt:''})),trace:[],runId:randomUUID()};
 const memory=(await memories.extract(await fixtureMemoryResult(memories,draft),'fixture')).items[0];await memories.delete(memory.id);assert.equal((await memories.deletions.export()).length,1);assert.ok((await memories.deletions.export())[0].dependencies.every(id=>ids.includes(id)));
 await runtime.configure('coding',{settleSeconds:0});await runtime.tick();assert.equal((await memories.deletions.export()).length,1,'Rebuilding unchanged archive material must preserve the owner rule');
 const result=await runtime.forget('coding');assert.equal(result.erased,true);assert.equal(Number((await f.store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_evidence'"))!.n),0);assert.deepEqual(await memories.deletions.export(),[]);
});

test('explicit source forgetting erases mixed-source owner rules before removing their dependencies',async t=>{
 const f=await fixture(t),materials=new MaterialStore(f.store),runtime=new SourcePipelineRuntime(f.store,materials,[],testScope(t));await runtime.ready;t.after(()=>runtime.close());
 const sources=new SourceStore(f.store,runtime);
 for(const sourceId of ['coding-a','coding-b']){
  await sources.register({id:sourceId,name:'Generated '+sourceId,kind:'coding-agent',deviceId:'fixture',platform:'macos'});await runtime.configure(sourceId,{settleSeconds:0});
  await sources.upsert(sourceId,{externalId:'event-1',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'snapshot',text:'Generated private preference from '+sourceId,document:{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:sourceId,projectKey:'fixture-project',eventId:'000001',role:'user',part:0,parts:1}}});
 }
 await runtime.tick();
 const memories=new MemoryStore(f.store,async ids=>[...await f.store.evidence(ids),...await materials.evidence(ids)],async id=>await materials.isCurrentEvidence(id)||await f.store.isCurrentEvidence(id)),b=(await materials.list()).items.find(m=>m.origin.sourceId==='coding-b')!,bIds=await materials.evidenceIds(b.id),allIds=(await Promise.all((await materials.list()).items.map(async m=>await materials.evidenceIds(m.id)))).flat();
 const make=async (ids:string[],statement:string):Promise<QueryResult>=>({answer:JSON.stringify({memories:[{title:'Generated owner rule',statement,uncertainty:'Generated only',evidenceIds:ids,evidence:(await memories.readEvidence(ids)).map(r=>({id:r.id,quote:r.ocrText}))}]}),citations:(await memories.readEvidence(ids)).map(r=>({id:r.id,capturedAt:r.capturedAt,appName:'Generated',excerpt:''})),trace:[],runId:randomUUID()});
 const saved=await Promise.all(([[allIds,'Generated A PRIVATE conclusion combined with B'],[bIds,'Generated independent B conclusion']] as const).map(async ([ids,statement])=>(await memories.extract(await fixtureMemoryResult(memories,await make([...ids],statement)),'fixture')).items[0]));for(const memory of saved)await memories.delete(memory.id);
 assert.equal((await memories.deletions.export()).length,2);
 assert.deepEqual(await runtime.forget('coding-a'),{erased:true,sourcePaused:true});
 const [remaining]=await memories.deletions.export();assert.equal((await memories.deletions.export()).length,1);assert.equal(remaining.statement,'Generated independent B conclusion');assert.deepEqual(remaining.dependencies,bIds);assert.equal((await materials.list()).items.length,1);
 const checked=await memories.deletions.review({question:'Generated fixture',evidenceIds:bIds},await make(bIds,'Generated independent new B conclusion'));
 assert.equal(JSON.parse(checked.answer).memories.length,0);
});

test('source lineage survives prune, restart and portable restore before explicit source forgetting',async t=>{
 const f=await fixture(t),sources=new SourceStore(f.store);
 for(const id of ['coding-a','coding-b'])await sources.register({id,name:'Generated '+id,kind:'coding-agent',deviceId:'fixture',platform:'macos'});
 // Retained record-backed originals from before this source adopted its archive
 // pipeline exercise the actual Store.prune path, not a mock dependency delete.
 const a=(await sources.upsert('coding-a',{externalId:'a',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text:'Generated A private source detail.'})).id,b=(await sources.upsert('coding-b',{externalId:'b',revision:'1',observedAt:'2026-03-01T00:00:00Z',kind:'message',layer:'original',text:'Generated B evidence.'})).id;
 const [memory]=await save(f,await output(f,[a,b],'Generated A PRIVATE mixed-source conclusion'));await f.memories.delete(memory.id);await f.store.prune('2026-02-01T00:00:00Z');await f.restart();
 const [intent]=await f.memories.deletions.export();assert.deepEqual(intent.dependencies,[b]);assert.deepEqual(intent.originalTexts,[]);assert.deepEqual(intent.derivationSourceIds,['coding-a','coding-b']);assert.equal(intent.sourceLineageComplete,true);assert.equal((await f.store.evidence([a])).length,0);
 const restored=await fixture(t);await restored.store.importArchive(await f.store.exportArchive(2_000_000));assert.deepEqual(await restored.memories.deletions.export(),[intent]);
 for(const target of [f,restored]){
  const runtime=new SourcePipelineRuntime(target.store,new MaterialStore(target.store),[],testScope(t));await runtime.ready;
  const control=new SourceStore(target.store,runtime);t.after(()=>runtime.close());
  if(target===restored){
   // Portable restore deliberately pauses all sources. Re-enable only the unrelated one.
   assert.equal((await control.getSource('coding-b')).enabled,false);
   assert.equal((await target.store.evidence([b])).length,0);
   await control.update('coding-b',{enabled:true});
  }
  assert.equal((await target.store.evidence([b])).length,1);
  await runtime.configure('coding-a',{pipelineId:'mote.coding',settleSeconds:0});
  assert.equal((await runtime.forget('coding-a')).erased,true);assert.deepEqual(await target.memories.deletions.export(),[]);assert.equal((await target.store.evidence([b])).length,1);
  const allowed=await target.memories.deletions.review({question:'Generated'},await output(target,[b]));
  assert.equal(JSON.parse(allowed.answer).memories.length,1,'forgotten A rule no longer blocks B');
 }
});

test('incomplete lineage archives are refused atomically and current lineage cannot omit its sources',async t=>{
 const f=await fixture(t),id=await f.add('Generated rule evidence'),[memory]=await save(f,await output(f,[id]));await f.memories.delete(memory.id);
 const archive=await f.store.exportArchive(2_000_000),missing=await structuredClone(archive);Reflect.deleteProperty(missing.memoryDeletions[0],'derivationSourceIds');Reflect.deleteProperty(missing.memoryDeletions[0],'sourceLineageComplete');
 const rejected=await fixture(t);await assert.rejects(rejected.store.importArchive(missing));assert.equal((await rejected.store.evidence([id])).length,0);
 const bad=await structuredClone(archive);bad.memoryDeletions[0].derivationSourceIds=[];await assert.rejects(rejected.store.importArchive(bad),/source lineage mismatch/);assert.equal((await rejected.store.evidence([id])).length,0);
});

test('deletion rules and provenance dependencies have exact byte accounting and release it on explicit privacy deletion',async t=>{
 const f=await fixture(t),id=await f.add('Generated quota evidence 中文'),[memory]=await save(f,await output(f,[id])),before=await f.store.logicalBytes(),memoryBytes=Number((await f.store.db.get('SELECT pg_column_size(m) AS n FROM memories m WHERE id=$1',[memory.id]))!.n),memoryLinkBytes=await f.store.tableBytes('evidence_links');
 await f.memories.delete(memory.id);
 // The native quota is the tuple size including JSONB and link metadata.
 const intent=(await f.memories.deletions.export())[0];
 const jsonBytes=(await f.store.db.get('SELECT pg_column_size(d) n FROM memory_deletions d'))!.n as number;
 const dependencyBytes=(await f.store.db.get("SELECT sum(pg_column_size(e))::bigint n FROM evidence_links e WHERE owner_type='memory_deletion'"))!.n as number;
 assert.ok(jsonBytes>0&&dependencyBytes>0);
 const ruleBytes=jsonBytes+dependencyBytes;
 assert.equal(await f.store.logicalBytes(),before-memoryBytes-memoryLinkBytes+ruleBytes);
 assert.equal(await f.store.tableBytes('memory_deletions'),jsonBytes);
 assert.equal(await f.store.tableBytes('evidence_links'),dependencyBytes);
 const persisted=await f.store.logicalBytes(),second={...intent,id:randomUUID()};await f.restart({});
 assert.equal((await f.store.stats()).logicalBytes,persisted);const recover=await rejectPgWrites(f.store,'evidence_links');await f.store.db.transaction(async()=>{await assert.rejects(async ()=>await f.memories.deletions.restore([second]),/Generated PostgreSQL write failure/);assert.equal((await f.memories.deletions.export()).length,1);assert.equal(await f.store.logicalBytes(),persisted);assert.equal(f.store.db.inTransaction,true);});await recover();
 await f.restart({});await f.memories.deletions.restore([second]);assert.equal(await f.store.logicalBytes(),persisted+ruleBytes);await f.memories.deletions.restore([second]);assert.equal(await f.store.logicalBytes(),persisted+ruleBytes,'Idempotent restore counts no extra bytes');
 await eraseOriginal(f,id);assert.deepEqual(await f.memories.deletions.export(),[]);assert.equal(await f.store.tableBytes('memory_deletions')+await f.store.tableBytes('evidence_links'),0);
});

test('current deletion ledgers reopen with exact accounting and dependency identities',async t=>{
 const f=await fixture(t),id=await f.add('Generated accounting evidence'),[memory]=await save(f,await output(f,[id]));await f.memories.delete(memory.id);const expected=await f.store.logicalBytes(),intent=(await f.memories.deletions.export())[0];
 await f.restart();assert.equal(await f.store.logicalBytes(),expected);assert.deepEqual(await f.memories.deletions.export(),[intent]);assert.notEqual((await f.store.db.get("SELECT (metadata_json#>>'{originKeys}') AS origin_keys FROM evidence_links WHERE owner_type='memory_deletion'"))!.origin_keys,'[]');
 await eraseOriginal(f,id);assert.equal(await f.store.tableBytes('memory_deletions')+await f.store.tableBytes('evidence_links'),0);
});

for(const legacy of [false,true])test(`normal hide preserves rejection identity without quotes across restart (legacy=${legacy})`,async t=>{
 const f=await fixture(t),text='Generated evidence only '+randomUUID(),id=await f.add(text),[card]=await save(f,await output(f,[id]));
 const expected=await f.memories.deletions.originalIdentity(id);
 if(legacy)await f.store.db.run('UPDATE items SET deleted_at=$1 WHERE id=$2', [new Date().toISOString(),id]);
 else assert.deepEqual((await f.store.normalDelete(id)).preservedMemoryIds,[card.id]);
 await f.restart();
 assert.equal((await f.memories.delete(card.id)).deleted,1);
 assert.equal((await f.memories.delete(card.id)).deleted,0);
 const [rule]=await f.memories.deletions.export();
 assert.deepEqual(rule.dependencies,[id]);
 assert.deepEqual(rule.originKeys,expected.originKeys);
 assert.deepEqual(rule.lineageKeys,expected.lineageKeys);
 assert.deepEqual(rule.originalTexts,[]);
 assert.ok(!JSON.stringify(rule).includes(text));
 const duplicate=await f.add(text);
 assert.deepEqual(JSON.parse((await reviewed(f,await output(f,[duplicate],'Restated conclusion'))).result.answer).memories,[]);
});
