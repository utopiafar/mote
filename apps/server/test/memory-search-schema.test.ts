import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MemoryStore} from '../src/memory.js';
import {SourceStore} from '../src/sources.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {forgetFixtureOriginal} from './fixtures/forget-original.js';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';

const schema=(store:Store)=>schemaSnapshot(store.db);
async function fixture(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-memory-schema-')),store=await openTestStore(directory);
 t.after(async()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 return store;
}

// Schema ownership moved from MemoryStore construction to the epoch installer.
// Exercise both top-level rollback and a caller-owned savepoint on the same pool.
for(const nested of [false,true])test(`Memory search installation rolls back and retries${nested?' within a caller transaction':''}`,async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 await checkInstallRetry(db,'memories_search',nested);
});

test('incompatible evidence storage cannot leave a half-installed Memory catalog',async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 await db.exec("CREATE TABLE items(id text PRIMARY KEY); INSERT INTO items VALUES ('generated-retained')");
 const before=await schemaSnapshot(db);
 await assert.rejects(installPgEpoch8Schema(db),{code:'42703'});
 assert.deepEqual(await schemaSnapshot(db),before);
 assert.deepEqual(await db.all('SELECT * FROM items'),[{id:'generated-retained'}]);
 await db.exec('DROP TABLE items');
 await installPgEpoch8Schema(db);
 const installed=new Set((await schemaSnapshot(db)).map(row=>row.name));
 for(const name of ['items','evidence_links','memories','memory_provider_evidence_revocations','memories_status'])assert.ok(installed.has(name),name);
});

test('Memory publication feeds PostgreSQL search, and explicit invalidation/forgetting fence consumers',async t=>{
 const store=await fixture(t),sources=new SourceStore(store),memories=new MemoryStore(store);
 await sources.register({id:'generated',name:'Generated Memory schema source',kind:'custom',deviceId:'generated',platform:'import'});
 const ack=await sources.upsert('generated',{externalId:'one',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text:'Generated transaction preference for schema search'});
 const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated transaction preference',statement:`Generated preference [${ack.id}]`,uncertainty:'Fixture only',evidenceIds:[ack.id]}]}),citations:[{id:ack.id,capturedAt:'2026-01-01T00:00:00Z',appName:'Fixture',excerpt:''}],trace:[],runId:randomUUID()});
 const saved=(await memories.extract(result,'fixture')).items[0],published=await memories.publish(saved.id);
 assert.equal(published.status,'published');assert.deepEqual((await memories.page({query:'transaction',deviceId:'generated',status:'published'})).items.map(m=>m.id),[saved.id]);
 assert.equal((await memories.page({deviceId:'other'})).items.length,0);
 new MemoryStore(store);
 await store.invalidateMemoryEvidence(ack.id);
 assert.equal((await memories.page({query:'transaction'})).items.length,0);assert.equal((await memories.get(saved.id)).status,'stale');
 await forgetFixtureOriginal(store,ack.id);await assert.rejects(async ()=>await memories.get(saved.id),{statusCode:404});
 assert.equal((await store.db.get("SELECT count(*) n FROM memories WHERE id=$1 OR search_text ILIKE '%transaction%'", [saved.id]))!.n,0);
 const before=await schema(store);new MemoryStore(store);assert.deepEqual(await schema(store),before);
});

// The former FTS catalog is the GIN index over the canonical Memory row.
// Deletion tombstones must survive failure, outer rollback and retry.
for(const nested of [false,true])for(const retained of [false,true])
test(`late Memory catalog failure${retained?' preserves existing deletion receipts':' leaves no owner objects'}${nested?' inside a caller transaction':''}`,async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 if(retained)await db.exec(`CREATE TABLE memory_deletions(id text PRIMARY KEY,json jsonb NOT NULL);
   INSERT INTO memory_deletions VALUES ('generated-retained','{"generated":"retained"}')`);
 await checkInstallRetry(db,'memories_fingerprint',nested);
 assert.deepEqual(await db.all('SELECT * FROM memory_deletions'),retained?[{id:'generated-retained',json:{generated:'retained'}}]:[]);
});
