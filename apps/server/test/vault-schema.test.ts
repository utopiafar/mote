import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {Conversations} from '../src/conversations.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {schemaSnapshot} from './helpers/pg-catalog.js';
import {memorySource,publishMemorySource} from './fixtures/memory-source.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';

const schema=(store:Store)=>schemaSnapshot(store.db);

test('first capture intake has OCR, gallery, search, count and foreign-key constraints before any feature starts',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-vault-schema-intake-')),store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const image=await sharp({create:{width:12,height:8,channels:3,background:'#83a69b'}}).png().toBuffer();
 const input={id:randomUUID(),deviceId:'generated-device',deviceName:'Generated',platform:'macos',capturedAt:'2026-10-01T00:00:00.000Z',durationMs:1000,appId:'generated.schema',appName:'Generated schema intake',ocrText:'',source:'screen',privacy:{excluded:false,redacted:false,mode:'local'},imageBase64:image.toString('base64'),imageMime:'image/png'};
 await store.ingest(input);
 assert.equal((await store.db.get("SELECT content_text AS state FROM pipeline_work_queue WHERE kind='perception_job' AND item_id=$1", [input.id]))?.state,'waiting');
 assert.equal((await store.db.get('SELECT asset_hash IS NOT NULL AS has_image FROM items WHERE id=$1', [input.id]))?.has_image,true);
 assert.equal((await store.search({query:'schema'})).some(item=>item.id===input.id),true);
 assert.equal((await store.stats() as {captures:number;blobs:number}).captures,1);
 assert.equal((await store.stats() as {captures:number;blobs:number}).blobs,1);
 assert.equal((await store.db.get('SELECT context_at FROM items WHERE id=$1', [input.id]))?.context_at.toISOString(),input.capturedAt);
 await assert.rejects(async ()=>await store.db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', ['generated-batch','missing-job',0,'{}']),{code:'23503'});
 assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='file_versions'"),undefined);
 await store.delete(input.id);
 assert.equal((await store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='perception_job'"))?.n,0);
 assert.equal((await store.db.get('SELECT count(*) n FROM items WHERE asset_hash IS NOT NULL AND fingerprint IS NOT NULL AND deleted_at IS NULL'))?.n,0);
 assert.equal((await store.search({query:'schema'})).length,0);
 assert.deepEqual(await store.db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'),[]);
});

test('current vault schema can be installed repeatedly and restarted without changing source, memory, insight or conversation identities',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-vault-schema-restart-'));let store=await openTestStore(directory);
 t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
 const sources=new SourceStore(store),{memories}=memorySource(sources),conversations=new Conversations(store);
 await sources.register({id:'generated-source',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});
 const input={externalId:'generated-item',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated exact owner statement'};
 const capture=await publishMemorySource(sources,'generated-source',input);
 const memory=(await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated owner statement',statement:`Generated exact owner statement [${capture.id}]`,uncertainty:'Generated fixture only',evidenceIds:[capture.id]}]}),citations:[{id:capture.id,capturedAt:input.observedAt,appName:'generated',excerpt:input.text}],trace:[],runId:'generated-schema-memory'}),'fixture-model')).items[0];
 const result={answer:'Generated persisted reply',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids:[]}};
 const conversation=await conversations.append(undefined,{question:'Generated question'},result);
 await store.saveInsight(result,'generated-schema-insight');
 await store.stats();
 const before=await schema(store),savedMemory=await memories.get(memory.id),savedConversation=await conversations.get(conversation.conversationId),savedInsights=await store.insights();
 for(let attempt=0;attempt<2;attempt++){await installPgEpoch8Schema(store.db);assert.deepEqual(await schema(store),before);}
 await store.close();store=await openTestStore(directory);
 const restartedSources=new SourceStore(store),{memories:restartedMemories}=memorySource(restartedSources),restartedConversations=new Conversations(store);
 await store.stats();
 assert.deepEqual(await schema(store),before);
 assert.equal((await restartedSources.getItem('generated-source','generated-item'))?.captureId,capture.originalId);
 assert.deepEqual(await restartedMemories.get(memory.id),savedMemory);
 assert.deepEqual(await restartedConversations.get(conversation.conversationId),savedConversation);
 assert.deepEqual(await store.insights(),savedInsights);assert.equal(savedInsights.items.length,1);
 assert.equal((await store.db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value,'8');
 assert.equal((await store.db.get("SELECT value FROM runtime_state WHERE key='schema_version'"))?.value,'8');
 assert.deepEqual(await store.db.all('SELECT conname FROM pg_constraint WHERE connamespace=current_schema()::regnamespace AND contype=\'f\' AND NOT convalidated'),[]);
});
