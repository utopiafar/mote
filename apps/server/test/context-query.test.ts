import {insertMemoryRow} from '../src/memory-storage-schema.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {memorySchema} from '../src/memory-schema.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {CODING_DIALOGUE_SCHEMA_VERSION} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {createContextQuery} from '../src/plugins/query-context.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {MaterialStore,materialId} from '../src/materials.js';

const captured=(minutes:number)=>new Date(Date.parse('2026-09-18T00:00:00.000Z')+minutes*60000).toISOString();
async function fixture(t:any){
  const directory=await mkdtemp(join(tmpdir(),'mote-context-query-')),store=await openTestStore(join(directory,'vault')),sources=new SourceStore(store);
  await sources.register({id:'coding',name:'Generated coding source',kind:'coding-agent',deviceId:'fixture-device',platform:'import'});
  t.after(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});
  const reader=new EvidenceReader(store,sources);
  return {store,sources,reader,query:createContextQuery(store,sources,reader)};
}
test('query pages scan past the former 2000-candidate stop instead of calling the archive exhausted',async t=>{
  const {store,reader}=await fixture(t),base=Date.parse('2026-09-18T00:00:00.000Z');
  for(let offset=0;offset<2001;offset+=500){
    await store.ingestBatch(Array.from({length:Math.min(500,2001-offset)},(_,position)=>{
      const index=offset+position;
      return {id:randomUUID(),deviceId:'generated-screen',deviceName:'Generated device',platform:'macos',source:'screen',capturedAt:new Date(base+index*1000).toISOString(),durationMs:1000,ocrText:`SCAN_ANCHOR hidden screen ${index}`};
    }));
  }
  const noteId=randomUUID();
  await store.ingest({id:noteId,deviceId:'generated-note',deviceName:'Generated device',platform:'import',source:'note',capturedAt:new Date(base-1000).toISOString(),durationMs:0,ocrText:'SCAN_ANCHOR visible note'});
  const page=await reader.queryPage({query:'SCAN_ANCHOR',limit:1},'search');
  assert.equal(page.items.length,1);assert.equal(page.items[0]!.id,noteId);
  assert.ok(page.scanned>2000,'the visible note lies beyond the former fixed scan prefix');
});

async function coding(store:Store,minutes:number,projectKey:string,sessionId:string,text:string,provider:'codex'|'claude'='codex'){
  const id=randomUUID();await store.ingest({id,deviceId:sessionId==='s-a'?'device-a':'device-b',deviceName:'Generated device',platform:'import',capturedAt:captured(minutes),durationMs:0,appId:'generated.agent',appName:'Generated Agent',windowTitle:'Generated coding turn',ocrText:text,source:'message',provenance:{sourceId:'coding',externalId:id,revision:'1',layer:'snapshot',document:{contentRole:'transcript',coding:{version:1,provider,sessionId,projectKey,eventId:id,role:'user',part:0,parts:1}}},privacy:{excluded:false,redacted:false,mode:'none'}});return id;
}


/** Complete generated storage fixture; the reader still enforces its original-evidence policy. */
async function seedMemory(store:Store,id:string,evidenceIds:string[],createdAt:string,details:{title:string;statement:string;uncertainty:string},provided?:Awaited<ReturnType<Store['evidence']>>){ const records=provided??await store.evidence(evidenceIds);
 assert.equal(records.length,evidenceIds.length);
 const value=memorySchema.parse({version:1,id,domain:'personal',tier:'episode',kind:'episodic',...details,
  status:'published',createdAt,evidenceIds,model:'generated-fixture',runId:randomUUID(),skillVersion:'generated-fixture@1',
  admission:{layer:'memory',reason:'Generated model selected evidence for this fixture',scope:'Generated fixture only',attribution:'observed'},
  fingerprint:memoryEvidenceFingerprint(records[0]),
  evidence:records.map(record=>({id:record.id,deviceId:record.deviceId,sourceId:record.provenance?.sourceId,externalId:record.provenance?.externalId,revision:record.provenance?.revision,
   capturedAt:record.capturedAt,receivedAt:record.receivedAt,offset:0,length:record.ocrText.length,quote:record.ocrText,contentHash:memoryEvidenceFingerprint(record)})),
  scopeRefs:records.flatMap(record=>{const c=record.provenance?.document?.coding;return c?[{sourceId:record.provenance?.sourceId,deviceId:record.deviceId,provider:c.provider,projectKey:c.projectKey,sessionId:c.sessionId}]:[]})});
 await insertMemoryRow(store.db,id,createdAt,value);
 for(const evidenceId of evidenceIds)await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [id,evidenceId]);
 return value;
}

test('unified context query keeps candidate projects explainable and reads exact hit ranges',async t=>{
  const {store,sources,query}=await fixture(t);
  const first=await coding(store,1,'github:utopiafar/mote','s-a','ANCHOR_REFACTOR: use the batch read path; the rollback test passed.');
  const second=await coding(store,2,'github:utopiafar/mote','s-b','ANCHOR_REFACTOR follow-up: the same repository continues on another device; the old single-row path is superseded.','claude');
  await coding(store,3,'github:other/mote','s-c','ANCHOR_REFACTOR appears in a different repository and must remain separate.');

  const searched=await query.search({query:'ANCHOR_REFACTOR',projectKey:'github:utopiafar/mote',limit:1});
  assert.equal(searched.items.length,1);assert.equal(searched.items[0].id,second);assert.equal(searched.items[0].origin.projectKey,'github:utopiafar/mote');assert.ok(searched.items[0].locator);assert.ok(searched.nextCursor,'search cursor must be resumable');
  const next=await query.search({query:'ANCHOR_REFACTOR',projectKey:'github:utopiafar/mote',limit:1,cursor:searched.nextCursor!});
  assert.equal(next.items.length,1);assert.equal(next.items[0].id,first);

  const browse=await query.browse({query:'mote',limit:10});
  assert.equal(browse.items.length,3,'candidate views preserve provider/device identities even with a matching project key');
  assert.ok(browse.items.every(item=>item.snippet.includes('not a canonical project identity')),JSON.stringify(browse.items));
  const read=await query.read([`capture:${first}`],searched.items[0].locator!.offset,12);
  assert.equal(read.items[0].text,'ANCHOR_REFAC');assert.equal(read.missingRefs.length,0);

  const context=await query.context({query:'ANCHOR_REFACTOR',projectKey:'github:utopiafar/mote',maxCharacters:5000,includeMemories:false});
  assert.equal(context.recentRecords.length,2);assert.ok(JSON.stringify(context).length<=5000);assert.ok(context.coverage.originalLatestAt);
  const status=await query.status();assert.equal(status.archive.captures,3);assert.equal(status.sources.length,1);
});

test('literal search remains bounded on generated archive data',async t=>{
  const {store,sources,query}=await fixture(t);
  for(let i=0;i<120;i++)await coding(store,i%60,'github:utopiafar/mote',`s-${i%3}`,`generated filler ${i} ${i===119?'EFFICIENCY_ANCHOR':''}`);
  const started=performance.now();const result=await query.search({query:'EFFICIENCY_ANCHOR',limit:5});const durationMs=performance.now()-started;
  assert.equal(result.items.length,1);assert.match(result.items[0].snippet,/EFFICIENCY_ANCHOR/);assert.ok(result.items[0].locator);assert.ok(durationMs<1000,`fixture lexical search was too slow: ${durationMs}ms`);assert.equal((await sources.listSources()).length,1);
});

test('137 same-time records paginate without omissions under item and response budgets',async t=>{
  const {store,query}=await fixture(t);const expected=new Set<string>();
  for(let i=0;i<137;i++)expected.add(await coding(store,0,'github:fixture/mote',`s-${i%5}`,'PAGING_ANCHOR '+i+' '+ '合成数据'.repeat(150)));
  for(const maxCharacters of [16000,3000,1000]){
    const seen:string[]=[];let cursor:string|undefined;
    for(let page=0;page<200;page++){
      const result=await query.search({query:'PAGING_ANCHOR',limit:20,maxCharacters,cursor});
      assert.ok(JSON.stringify(result).length<=maxCharacters,JSON.stringify({maxCharacters,length:JSON.stringify(result).length}));
      assert.equal(result.coverage.recordsReturned,result.items.length);
      seen.push(...result.items.map(r=>r.id));if(!result.nextCursor)break;
      assert.notEqual(result.nextCursor,cursor);cursor=result.nextCursor;
    }
    assert.equal(seen.length,137);assert.equal(new Set(seen).size,137);assert.deepEqual(new Set(seen),expected);
  }
});

test('memory references expand and strict device/time/coding scope applies before pagination',async t=>{
  const {store,sources}=await fixture(t),materials=new MaterialStore(store);
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials),query=createContextQuery(store,sources,reader);
  const projectKey='github:fixture/mote',evidence=await coding(store,1,projectKey,'same','Generated Coding event');
  const member={id:'event',kind:'capture' as const,ref:'capture:'+evidence};
  const material=await materials.publish({id:materialId('coding','same'),kind:'mote.coding-session',schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,title:'Generated Coding session',
    origin:{sourceId:'coding',externalId:'same',deviceId:'device-b',provider:'codex',projectKey,sessionId:'same',firstAt:captured(1),lastAt:captured(1)},
    members:[member],blocks:[{id:'body',kind:'text',format:'markdown-fragment',text:'Generated Coding dialogue',memberIds:[member.id],evidenceContext:{observedAt:captured(1),document:{timeBasis:'unknown',contentRole:'transcript'}}}],
    coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  const anchor=(await materials.evidenceIds(material.ref))[0],id=randomUUID();
  await seedMemory(store,id,[anchor],captured(2),{title:'Generated memory',statement:'Supported fixture',uncertainty:'fixture'},await reader.memories.readEvidence([anchor]));
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [id,evidence]);
  assert.equal((await query.read(['memory:'+id])).items[0].id,id);
  assert.equal((await query.read(['memory:'+id],0,4000,{deviceId:'device-a'})).items.length,0);
  assert.equal((await query.read(['memory:'+id],0,4000,{sourceId:'other'})).items.length,0);
  assert.equal((await query.read(['memory:'+id],0,4000,{deviceId:'device-b',sourceId:'coding'})).items[0].id,id);
  assert.equal((await query.read(['memory:'+id],0,4000,{projectKey,provider:'codex',sessionId:'same'})).items[0].id,id);
  assert.equal((await query.read(['memory:'+id],0,4000,{after:captured(5)})).items.length,0);
  assert.equal((await query.context({sourceId:'other'})).stableMemories.length,0);
  assert.equal((await query.context({sourceId:'coding'})).stableMemories.length,1);
  assert.equal((await query.context({deviceId:'device-a'})).stableMemories.length,0);
  assert.equal((await query.context({after:captured(5)})).stableMemories.length,0);
  assert.equal((await query.context({provider:'claude'})).stableMemories.length,0);
  assert.equal((await query.context({provider:'codex',deviceId:'device-b'})).stableMemories.length,1);
});

test('same session labels across providers do not merge; collections carry expansion references',async t=>{
 const {store,query}=await fixture(t);
 await coding(store,1,'github:fixture/mote','same','generated','codex');
 await coding(store,2,'github:fixture/mote','same','generated','claude');
 assert.equal((await query.context({})).recentSessions.length,2);
 const card=(await query.browse({})).items[0];assert.equal(card.expansion?.kind,'search');assert.ok((await query.search(card.expansion!.scope)).items.length>0);assert.equal((await query.read(card.expansion!.refs)).items.length,1);
});

test('repository candidates span devices while expansion and memories keep exact source identity',async t=>{
 const {sources,store,query}=await fixture(t),repositoryKey='a'.repeat(64);
 for(let i=0;i<3;i++){
  await sources.register({id:`source-${i}`,name:'Generated example',kind:'coding-agent',deviceId:`device-${i}`,platform:'import'});
  await sources.upsert(`source-${i}`,{externalId:'same',revision:'1',observedAt:captured(i),kind:'message',layer:'snapshot',text:'Generated evidence',document:{coding:{version:1,provider:'codex',sessionId:'same',projectKey:'same-path-hash',projectName:'example',...(i<2?{repositoryKey,branch:i?'main':'fixture'}:{}),eventId:'event',role:'user',part:0,parts:1}}});
 }
 const candidates=await query.browse({query:'example'});assert.equal(candidates.items.length,3);
 for(const card of candidates.items){const expanded=await query.search(card.expansion!.scope);assert.equal(expanded.items.length,1);assert.equal(expanded.items[0].origin.sourceId,card.origin.sourceId);}
 const related=await query.browse({repositoryKey});assert.equal(related.items.length,2);assert.equal(new Set(related.items.map(c=>c.origin.deviceId)).size,2);
 assert.equal((await query.search({repositoryKey,sourceId:'source-2'})).items.length,0);
 assert.equal((await store.list({repositoryKey,limit:1})).items.length,1);
});

test('navigation references survive reader reconstruction and intersect the original view with later scopes',async t=>{
 const {store,sources,query}=await fixture(t);
 const repositoryKey='b'.repeat(64),batches=new Map<string,any[]>([['nav-0',[]],['nav-1',[]]]);
 for(let i=0;i<400;i++){
  const sourceId=`nav-${i%2}`,deviceId=`nav-device-${i%2}`;
  if(i<2)await sources.register({id:sourceId,name:'Generated navigation',kind:'coding-agent',deviceId,platform:'import'});
  const item={externalId:`day-${i}`,revision:'1',observedAt:new Date(Date.UTC(2024,0,1+i)).toISOString(),kind:'message',layer:'snapshot',text:`NAVIGATION_${i}`,document:{coding:{version:1,provider:'codex',sessionId:'same-session',projectKey:'same-project',repositoryKey,eventId:`day-${i}`,role:'user',part:0,parts:1}}};
  if(i<200)await sources.upsert(sourceId,item);else batches.get(sourceId)!.push(item);
 }
 for(const [sourceId,items] of batches)await sources.upsertBatch(sourceId,items);
 const scope={sourceId:'nav-0',after:'2024-06-01T00:00:00.000Z',before:'2024-12-01T00:00:00.000Z'};
 const cards=[...(await query.browse(scope)).items,...(await query.context({...scope,includeMemories:false,maxCharacters:24000,limit:10})).recentSessions];
 assert.ok(cards.some(c=>c.kind==='session'));assert.ok(cards.some(c=>c.kind==='project-candidate'));
 const restoredReader=new EvidenceReader(store,sources),restored=createContextQuery(store,sources,restoredReader);
 for(const card of cards){
  assert.ok(card.ref.length<=4096);
  const item=(await restored.read([card.ref])).items[0];assert.equal(item.text,'');assert.equal(item.evidenceRefs,undefined);
  assert.deepEqual(item.expansion,card.expansion);
  assert.equal((await restored.read([card.ref],0,4000,{sourceId:'nav-1'})).items.length,0);
  assert.equal((await restored.read([card.ref],0,4000,{before:scope.after})).items.length,0);
  const narrower=(await restored.read([card.ref],0,4000,{after:'2024-07-01T00:00:00.000Z',before:'2025-01-01T00:00:00.000Z'})).items[0];
  assert.equal(narrower.expansion!.scope.after,'2024-07-01T00:00:00.000Z');assert.equal(narrower.expansion!.scope.before,scope.before);
  const expanded=await restored.search(narrower.expansion!.scope);assert.ok(expanded.items.length>0);
  assert.ok(expanded.items.every(row=>row.origin.sourceId==='nav-0'&&row.origin.capturedAt>=narrower.expansion!.scope.after!&&row.origin.capturedAt<scope.before));
 }
 while((await store.archive.stats()).pendingGroups)await store.archive.aggregate(100);
 const expected=(await sources.listItems({...scope,limit:200})).items.length,seen=new Set<string>();let cursor:string|undefined;
 for(let page=0;page<60;page++){
  const probe=page===0?t.mock.method(store.db,'all'):undefined;
  const result=await restoredReader.segments({...scope,limit:10,cursor});
  if(probe){
   probe.mock.restore();
   const call=probe.mock.calls.find(c=>c.arguments[0].includes('AS preview,length(a.content_text)'));
   assert.ok(call,'inspect the actual artifact page');
   const [sql,params]=call.arguments;
   type Plan={Plans?:Plan[];Alias?:string;'Relation Name'?:string;'Actual Rows':number;'Actual Loops':number};
   const plan=await store.db.get<{'QUERY PLAN':{Plan:Plan}[]}>('EXPLAIN (ANALYZE, FORMAT JSON) '+sql,params);
   const visits=(node:Plan):number=>(node['Relation Name']==='items'&&node.Alias==='i'?node['Actual Rows']*node['Actual Loops']:0)
     +(node.Plans??[]).reduce((sum,child)=>sum+visits(child),0);
   const origins=visits(plan!['QUERY PLAN'][0].Plan);
   assert.ok(origins>0&&origins<=400*2,`one page visited ${origins} origin rows for a 400-item archive`);
  }
  for(const item of result.items){
   assert.equal(seen.has(item.id),false);seen.add(item.id);
   const expanded=(await restored.read([item.ref],0,4000,scope)).items[0];assert.equal(expanded.kind,'artifact');assert.equal(expanded.evidenceRefs!.length,1);
  }
  if(!result.nextCursor)break;assert.notEqual(result.nextCursor,cursor);cursor=result.nextCursor;
 }
 assert.equal(seen.size,expected,'bounded post-filtered pages enumerate every in-scope generated artifact');
 const anchor=cards[0].expansion!.refs[0].slice('capture:'.length);await store.delete(anchor);
 assert.equal((await restored.read([cards[0].ref])).items.length,0,'deleted anchors do not silently switch to another record');
 for(const ref of [cards[0].ref+'=',cards[0].ref+'/x','collection:v1:'+Buffer.from(JSON.stringify({anchor,scope:{sourceId:'nav-0'},instructions:'untrusted'})).toString('base64url')])assert.equal((await restored.read([ref])).items.length,0);
});

test('post-filtered memory pages advance without a false response-budget error',async t=>{
 const {store,query}=await fixture(t),evidence=await coding(store,1,'fixture','same','Scope fixture');
 for(let i=0;i<25;i++){
  const id=randomUUID(),createdAt=captured(i+2);
  await seedMemory(store,id,[evidence],createdAt,{title:'Generated scoped memory',statement:'Fixture',uncertainty:'fixture'});
 }
 let cursor:string|undefined,finished=false;
 for(let page=0;page<4;page++){
  const result=await query.context({appId:'out-of-scope',limit:10,cursor});assert.deepEqual(result.stableMemories,[]);
  if(!result.nextCursor){finished=true;break;}assert.notEqual(result.nextCursor,cursor);cursor=result.nextCursor;
 }
 assert.equal(finished,true);
});

test('budget trimming keeps complete, advancing UTF-16 pages for every original',async t=>{
 const {store,query}=await fixture(t);
 const ids=[randomUUID(),randomUUID(),randomUUID()],text='😀"'.repeat(1600);
 for(const id of ids)await store.ingest({id,deviceId:'fixture',deviceName:'Generated',platform:'import',source:'note',capturedAt:captured(2),durationMs:0,ocrText:text});
 const page=await query.read(ids.map(id=>'capture:'+id),0,4000);
 assert.ok(page.truncated);assert.equal(page.items.length,3);assert.ok(JSON.stringify(page).length<=16000);
 for(const item of page.items){
  const next=item.textRange.nextOffset;
  assert.ok(next&&next===item.text.length);assert.equal(item.text,text.slice(0,next));
  assert.equal(/[\uD800-\uDFFF]/u.test(item.text),false);
  const tail=(await query.read([item.ref],next,4000)).items[0];
  assert.equal(tail.textRange.nextOffset,null);assert.equal(item.text+tail.text,text);
 }
});
