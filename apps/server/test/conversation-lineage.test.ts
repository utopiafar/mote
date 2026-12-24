import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {Conversations} from '../src/conversations.js';
import {WorkingMemory} from '../src/working-memory.js';
import {defaultLifecycleSettings} from '../src/memory-lifecycle.js';
import {MemoryStore} from '../src/memory.js';
import type {EvidenceDependencies,QueryResult} from '@mote/shared';
import {resolveDependencies} from '../src/conversation-lineage.js';
import {MaterialStore,materialId} from '../src/materials.js';

const answer=(ids?:string[]):QueryResult=>({answer:'Generated derived answer',citations:[],trace:[],runId:randomUUID(),...(ids?{evidenceDependencies:{version:1,complete:true,ids} as EvidenceDependencies}:{})});
test('a bare PostgreSQL Store installs dependency edges and terminates recursive file cycles',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-lineage-fallback-')),store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const ids=[randomUUID(),randomUUID(),randomUUID()];
 assert.ok(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='evidence_dependency_edges' AND relkind='v'"));
 const insert=(parent:string,child:string)=>store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role) VALUES('file',$1,'item',$2,'file_evidence')",[parent,child]);
 await insert(ids[1],ids[0]);await insert(ids[2],ids[1]);await insert(ids[0],ids[2]);
 assert.deepEqual(new Set((await resolveDependencies(store,{version:1,complete:true,ids:[ids[0]]}))!.ids),new Set(ids));
});

test('set traversal preserves cross-graph file, Memory and Material ancestors through a cycle',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-lineage-cross-cycle-')),store=await openTestStore(directory),materials=new MaterialStore(store);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const raw=randomUUID(),at='2026-10-01T00:00:00Z';await store.ingest({id:raw,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:at,durationMs:0,ocrText:'Generated cross-source support.'});
 const material=await materials.publish({id:materialId('generated-cycle','body'),kind:'mote.note',schemaVersion:1,title:'Generated cycle original',origin:{sourceId:'generated-cycle',externalId:'body',deviceId:'generated'},members:[{id:raw,kind:'capture',ref:'capture:'+raw}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated cross-source support.',memberIds:[raw]}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const anchor=(await materials.evidenceIds(material.ref))[0],memories=new MemoryStore(store,async ids=>[...await store.evidence(ids),...await materials.evidence(ids)],async id=>await store.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));
 const memory=(await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated cross-source claim',statement:`Generated support [${anchor}]`,uncertainty:'Generated only',evidenceIds:[anchor],evidence:[{id:anchor,quote:'Generated cross-source support.'}]}]}),citations:[{id:anchor,capturedAt:at,appName:'Generated',excerpt:''}],trace:[],runId:randomUUID()}),'generated')).items[0];
 const graph=randomUUID(),file=randomUUID(),artifact='a'.repeat(64);
 // Real input and parent edges form a cycle through the Material's anchor.
 await store.db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role) VALUES
  ('ctx_artifact',$1,'item',$2,'input'),('ctx_artifact',$1,'ctx_artifact',$3,'parent'),
  ('material_anchor',$4,'item',$1,'evidence')`,[graph,file,artifact,anchor]);
 await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('file',$1,'item',$2,'file_evidence','{}',now())", [memory.id,file]);
 const current=await store.archive.save(artifact,artifact,'generated',{kind:'generated',text:'Generated interpretation',metadata:{}},[],'generated','1','generated',[],[],[{ref:material.ref,offset:0,length:30}]);
 assert.equal(current.id,artifact);
 const resolved=(await resolveDependencies(store,{version:1,complete:true,ids:[graph]}))!;
 assert.deepEqual(new Set(resolved.ids),new Set([graph,file,artifact,memory.id,anchor,raw]));assert.equal(resolved.complete,true);
});
test('resolving selected disclosure lineage does not read unrelated graph branches',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-lineage-selected-')),store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const originals=[randomUUID(),randomUUID()],artifacts=originals.map(()=>randomUUID());
 for(const [index,id] of originals.entries()){
  await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated original '+index});
  await store.archive.save(artifacts[index],artifacts[index],'1',{kind:'generated',text:'Generated interpretation',metadata:{}},[{id,fingerprint:(await store.archive.fingerprint(id))!}],'generated','1','generated');
 }

 // Observe actual graph-row evaluation, with the real artifact inputs and
 // other graph branches intact. A full graph materialization reads both rows
 // even when the selected original has no parents.
 const view=(await store.db.get<{sql:string}>("SELECT pg_get_viewdef('evidence_dependency_edges'::regclass,true) sql"))!.sql;
 const observed=view.replace('evidence_links.target_id AS parent_id','generated_lineage_read(evidence_links.target_id) AS parent_id');
 assert.notEqual(observed,view,view);
 await store.db.exec(`CREATE TABLE lineage_reads(id text);
  CREATE FUNCTION generated_lineage_read(value text) RETURNS text VOLATILE LANGUAGE plpgsql AS $$
   BEGIN INSERT INTO lineage_reads VALUES(value); RETURN value; END $$;
  CREATE OR REPLACE VIEW evidence_dependency_edges AS ${observed}`);
 const read=async()=>(await store.db.all('SELECT id FROM lineage_reads')).map(row=>row.id);
 assert.deepEqual((await resolveDependencies(store,{version:1,complete:true,ids:[originals[0]]}))!.ids,[originals[0]]);
 assert.deepEqual(await read(),[],'a leaf original must not evaluate unrelated artifact inputs');
 const resolved=(await resolveDependencies(store,{version:1,complete:true,ids:[artifacts[0]]}))!;
 assert.deepEqual(new Set(resolved.ids),new Set([artifacts[0],originals[0]]));
 assert.deepEqual(new Set(await read()),new Set([originals[0]]),'derived input retains its exact original without reading the other artifact');
});
test('bounded dependency reads retain every ancestor beyond one page and terminate a shared cycle',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-lineage-pages-')),store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const roots=Array.from({length:257},()=>randomUUID()),parents=roots.map(()=>randomUUID()),shared=randomUUID();
 const insert=(parent:string,child:string)=>store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role) VALUES('file',$1,'item',$2,'file_evidence')",[parent,child]);
 for(const [index,id] of roots.entries()){await insert(parents[index],id);await insert(shared,parents[index]);}
 await insert(roots[0],shared);
 const resolved=(await resolveDependencies(store,{version:1,complete:true,ids:roots}))!;
 assert.equal(resolved.complete,true);assert.equal(resolved.ids.length,515);
 assert.deepEqual(new Set(resolved.ids),new Set([...roots,...parents,shared]));
});
for(const operation of ['delete','prune','revise'] as const)test(`${operation} invalidates uncited reads and summaries in A while independent B survives`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-lineage-')),store=await openTestStore(directory),conversations=new Conversations(store),working=new WorkingMemory(store,conversations);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const ids=[randomUUID(),randomUUID()];
 for(const [index,id] of ids.entries())await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',appId:'fixture',appName:'Fixture',capturedAt:`2026-09-${index?'20':'01'}T10:00:00Z`,durationMs:0,ocrText:'Synthetic original '+index,privacy:{excluded:false,redacted:false,mode:'none'}});
 const a=await conversations.append(undefined,{question:'Question A'},answer([ids[0]])),b=await conversations.append(undefined,{question:'Question B'},answer([ids[1]]));
 const legacy=await conversations.append(undefined,{question:'Legacy question'},answer());
 const a2=await conversations.append(await conversations.get(a.conversationId),{question:'Follow-up A'},answer((await conversations.context(await conversations.get(a.conversationId))).evidenceDependencies!.ids));
 for(const id of [a.conversationId,b.conversationId,legacy.conversationId])await working.compact(id,{...defaultLifecycleSettings,recentTurns:0},async()=>answer());
 const beforeB=await conversations.get(b.conversationId),summaryB=await working.get(beforeB);
 assert.ok(summaryB?.evidenceDependencies?.ids.includes(ids[1]));
 if(operation==='delete')await store.delete(ids[0]);else if(operation==='prune')await store.prune('2026-09-10T00:00:00Z');else await store.invalidateMemoryEvidence(ids[0]);
 const updatedA=await conversations.get(a.conversationId),updatedB=await conversations.get(b.conversationId);
 assert.ok(updatedA.turns.every(turn=>operation!=='prune'?turn.evidenceStale&&!turn.evidenceDeleted&&turn.result?.answer==='Generated derived answer':turn.evidenceDeleted));assert.equal(updatedA.turns[1].id,a2.turnId);
 if(operation==='prune')assert.equal(await working.get(updatedA),undefined);
 else assert.equal((await working.get(updatedA))?.text,'Generated derived answer','non-destructive revise and ordinary delete preserve committed working summaries');
 if(operation==='revise')assert.equal((await conversations.get(legacy.conversationId)).turns[0].evidenceStale,undefined,'non-destructive revision of an unrelated ID must not broadcast to legacy turns');
 else assert.equal((await conversations.get(legacy.conversationId)).turns[0][operation==='prune'?'evidenceDeleted':'evidenceStale'],true);
 assert.deepEqual(updatedB,beforeB);assert.deepEqual(await working.get(updatedB),summaryB);
});

test('a disclosed memory resolves all original ancestors before deletion cascades erase its lineage',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-lineage-derived-')),store=await openTestStore(directory),memories=new MemoryStore(store),conversations=new Conversations(store);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const id=randomUUID();await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',appId:'fixture',appName:'Fixture',capturedAt:'2026-09-01T10:00:00Z',durationMs:0,ocrText:'Synthetic useful decision.',privacy:{excluded:false,redacted:false,mode:'none'}});
 const memory=(await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Decision',statement:`Decision [${id}]`,uncertainty:'Fixture',evidenceIds:[id],evidence:[{id,quote:'Synthetic useful decision.'}]}]}),citations:[{id,capturedAt:'2026-09-01T10:00:00Z',appName:'Fixture',excerpt:''}],trace:[],runId:'fixture'}),'fixture')).items[0];
 const saved=await conversations.append(undefined,{question:'Read memory overview without citing the original'},answer([memory.id]));
 assert.ok((await conversations.get(saved.conversationId)).turns[0].result!.evidenceDependencies!.ids.includes(id));
 await store.delete(id);assert.equal((await conversations.get(saved.conversationId)).turns[0].evidenceUnavailable,true);assert.equal((await conversations.get(saved.conversationId)).turns[0].evidenceDeleted,undefined);
 await store.prune('2026-09-10T00:00:00Z');assert.equal((await conversations.get(saved.conversationId)).turns[0].evidenceDeleted,true,'expiry still clears an ordinarily deleted root');
});
