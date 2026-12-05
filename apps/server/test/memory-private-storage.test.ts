import {fixtureMemoryCapacity} from './fixtures/memory-planning.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {decodeMemoryBatch,decodeMemoryJob,encodeMemoryBatch} from '../src/plugins/memory-private-storage.js';

const marker='GENERATED_PRIVATE_WORK_PROSE';
test('work prose, coverage feedback and drafts round-trip across store reopen',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-memory-private-')),store=new Store(dir),sources=new SourceStore(store),memories=new MemoryStore(store);
 sources.register({id:'generated',name:'Generated fixture',kind:'custom',deviceId:'fixture',platform:'import'});
 const id=(await sources.upsert('generated',{externalId:'one',revision:'1',observedAt:'2026-09-01T00:00:00Z',text:'Synthetic evidence.',kind:'file',layer:'original'})).id;
 const pipeline=new MemoryPipeline({store,memories,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async input=>({runId:'fixture',trace:[],citations:[],answer:JSON.stringify({memories:[],coverage:(input.taskContext!.memoryWork as any).members.map((member:any)=>({key:member.key,state:'needs_context',candidateIndexes:[],reason:marker,contextRefs:[marker]})),...fixtureMemoryCapacity(input)})}),review:async(_input,draft)=>({...draft,runId:'fresh-review'})}});
 t.after(async()=>{await pipeline.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const job=pipeline.create({evidenceIds:[id],workPackage:{id:'private-work',goal:marker,instruction:marker+' instructions'}}),done=await pipeline.run(job.id);
 assert.equal(done.workPackage?.goal,marker);assert.deepEqual(done.batches[0].coverage?.[0].contextRefs,[marker]);
 assert.equal(store.db.prepare("SELECT json_extract(json,'$.workPackage.id') id FROM memory_jobs WHERE id=?").get(job.id)!.id,'private-work');
 assert.deepEqual(decodeMemoryBatch(store,String(store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(done.batches[0].id)!.json)).coverage?.[0].contextRefs,[marker]);
 const reopened=new Store(dir);try{assert.equal(decodeMemoryJob(reopened,String(reopened.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(job.id)!.json)).workPackage?.goal,marker);}finally{reopened.close();}
});

test('deleting an original removes private and legacy work descriptions and cannot restore them through retry',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-memory-private-delete-')),store=new Store(dir),sources=new SourceStore(store),memories=new MemoryStore(store);sources.register({id:'generated',name:'Fixture',kind:'custom',deviceId:'fixture',platform:'import'});
 const id=(await sources.upsert('generated',{externalId:'one',revision:'1',observedAt:'2026-09-01T00:00:00Z',text:'Generated original.',kind:'file',layer:'original'})).id;
 const pipeline=new MemoryPipeline({store,memories,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{throw Error('No model read expected');},review:async(_input,draft)=>draft}});t.after(async()=>{await pipeline.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const job=pipeline.create({evidenceIds:[id],workPackage:{id:'deleted-work',goal:marker,instruction:marker}});
 store.delete(id);
 const saved=String(store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(job.id)!.json);assert.doesNotMatch(saved,/aes:|GENERATED_PRIVATE_WORK_PROSE/);assert.equal(JSON.parse(saved).privateRetired,true);
 const done=await pipeline.retry(job.id);assert.equal(done.status,'failed');assert.ok(done.batches.every(batch=>batch.status==='invalidated'));assert.notEqual(done.workPackage?.goal,marker);assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(job.id)),/GENERATED_PRIVATE_WORK_PROSE|aes:/);
});

test('invalidation scrubs coverage questions and owner declarations, and retirement prevents restored prose',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-private-question-migration-')),store=new Store(dir),sources=new SourceStore(store),memories=new MemoryStore(store);sources.register({id:'generated',name:'Generated fixture',kind:'custom',deviceId:'fixture',platform:'import'});
 const id=(await sources.upsert('generated',{externalId:'one',revision:'1',observedAt:'2026-09-01T00:00:00Z',text:'Generated original.',kind:'file',layer:'original'})).id;
 const options={store,memories,models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{throw Error('Migration must not call a model');}}};
 const pipeline=new MemoryPipeline(options);t.after(async()=>{await pipeline.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const job=pipeline.create({evidenceIds:[id]}),batch=job.batches[0],row=store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(batch.id)!,legacy=JSON.parse(String(row.json));
 legacy.coverage=[{key:'a'.repeat(64),id,offset:0,length:19,fingerprint:'b'.repeat(64),state:'needs_owner_input',memoryIds:[],reason:marker+' reason',question:{prompt:marker+' question',choices:[{id:'first',label:marker+' label',answer:marker+' answer'}],evidence:[{id,quote:marker+' quote'}]},attributionContext:{version:1,ownerRelation:'unknown',basis:'default',ownerStatements:[{id:'generated',question:marker+' owner question',answer:marker+' owner reply'}]}}];
 store.db.prepare('UPDATE memory_batches SET json=? WHERE id=?').run(JSON.stringify(legacy),batch.id);
 const opened=decodeMemoryBatch(store,String(store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(batch.id)!.json));assert.equal(opened.coverage![0].question!.prompt,marker+' question');assert.equal(opened.coverage![0].attributionContext!.ownerStatements![0].answer,marker+' owner reply');
 store.db.prepare("UPDATE memory_batches SET json=json_set(json,'$.status','invalidated') WHERE id=?").run(batch.id);const retired=String(store.db.prepare('SELECT json FROM memory_batches WHERE id=?').get(batch.id)!.json);assert.doesNotMatch(retired,/aes:|GENERATED_PRIVATE_WORK_PROSE|ownerStatements|\"question\":/);assert.equal(JSON.parse(retired).privateRetired,true);
 const late=encodeMemoryBatch(store,opened,true);assert.doesNotMatch(late,/aes:|GENERATED_PRIVATE_WORK_PROSE|ownerStatements|\"question\":/);assert.equal(decodeMemoryBatch(store,retired).coverage![0].question,undefined);
});

test('upgraded vaults drop and zero legacy external memory tables, triggers, and meters while preserving local original-release revocations',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-legacy-pub-triggers-')),store=new Store(dir),memories=new MemoryStore(store);
 const legacySecret='GENERATED_RETIRED_EXTERNAL_PROVIDER_PROSE_MARKER_9F3A';
 store.db.exec(`CREATE TABLE memory_publications(id TEXT PRIMARY KEY,json TEXT NOT NULL,state TEXT NOT NULL);
CREATE TABLE memory_publication_dependencies(publication_id TEXT NOT NULL REFERENCES memory_publications(id) ON DELETE CASCADE,evidence_id TEXT NOT NULL);
CREATE TABLE memory_publication_outputs(id TEXT PRIMARY KEY,json TEXT NOT NULL);
CREATE TABLE memory_publication_retirements(id TEXT PRIMARY KEY);
CREATE TABLE memory_provider_writes(id TEXT PRIMARY KEY,json TEXT NOT NULL,state TEXT NOT NULL);
CREATE TABLE memory_provider_erases(id TEXT PRIMARY KEY,json TEXT NOT NULL,state TEXT NOT NULL);
CREATE TABLE memory_owner_mutations(id TEXT PRIMARY KEY,json TEXT NOT NULL);
CREATE TABLE memory_plan_binding(id INTEGER PRIMARY KEY,json TEXT NOT NULL);
CREATE TABLE memory_preparation(id INTEGER PRIMARY KEY,json TEXT NOT NULL);
CREATE TABLE memory_provider_configurations(id TEXT PRIMARY KEY,json TEXT NOT NULL);
CREATE TRIGGER memory_publication_memory_retired AFTER DELETE ON memories BEGIN INSERT INTO memory_publication_retirements(id) VALUES(old.id); END;
CREATE TRIGGER memory_publication_original_retired_insert AFTER DELETE ON captures BEGIN DELETE FROM memory_publication_dependencies WHERE evidence_id=old.id; END;`);
 store.db.prepare('INSERT INTO memory_publications VALUES(?,?,?)').run('pub-1',JSON.stringify({body:legacySecret}),'staged');
 store.db.prepare('INSERT INTO memory_provider_writes VALUES(?,?,?)').run('write-1',JSON.stringify({memory:{statement:legacySecret}}),'submitted');
 store.db.prepare('INSERT INTO memory_publication_outputs VALUES(?,?)').run('out-1',JSON.stringify({draft:legacySecret}));
 store.db.prepare('INSERT INTO memory_owner_mutations VALUES(?,?)').run('mut-1',JSON.stringify({statement:legacySecret}));
 store.db.prepare('INSERT INTO memory_provider_evidence_revocations VALUES(?,?,?,?)').run('rev-1',1,JSON.stringify({memoryId:'keep-me'}),'pending');
 store.registerStorage('memory-publication',{memory_publications:'length(json)',memory_provider_writes:'length(json)'});
 store.close();

 const reopened=new Store(dir);
 t.after(()=>{reopened.close();rmSync(dir,{recursive:true,force:true});});
 // Verify all retired tables, triggers, and meters were dropped on vault open.
 assert.equal(reopened.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('memory_publications','memory_publication_dependencies','memory_publication_outputs','memory_publication_retirements','memory_provider_writes','memory_provider_erases','memory_owner_mutations','memory_plan_binding','memory_preparation','memory_provider_configurations','memory_publication_memory_retired','memory_publication_original_retired_insert')").get()!.n,0);
 assert.equal(reopened.db.prepare("SELECT count(*) n FROM storage_ledger_meters WHERE name IN ('memory_publications','memory_provider_writes')").get()!.n,0);
 // Active local original-release table must stay intact.
 assert.equal(reopened.db.prepare("SELECT count(*) n FROM memory_provider_evidence_revocations WHERE id='rev-1'").get()!.n,1);
 // Checkpoint WAL and confirm zeroed pages leave no legacy secret marker in raw SQLite bytes.
 reopened.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
 assert.equal(readFileSync(join(dir,'mote.sqlite')).includes(Buffer.from(legacySecret)),false);
});
