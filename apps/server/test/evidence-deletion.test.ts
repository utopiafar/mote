import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MemoryStore} from '../src/memory.js';
import {Conversations} from '../src/conversations.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {ExecutionEngine,type ExecutionGrant} from '../src/execution-engine.js';

async function fixture(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-deletion-command-'));let store=await openTestStore(directory);const closers:Array<()=>unknown|Promise<unknown>>=[];
 const sources=new SourceStore(store),files=new FileStore(store,sources),materials=new MaterialStore(store),conversations=new Conversations(store);
 t.after(async()=>{try{for(const close of closers)await close();}finally{await store.close();rmSync(directory,{recursive:true,force:true});}});
 await sources.register({id:'generated-files',name:'Generated',kind:'local-files',deviceId:'generated',platform:'android',retention:'archive'});
 async function upload(externalId:string,revision:string,previousRevision:string|null=null){
  const bytes=Buffer.from('Generated original '+externalId+' '+revision),hash=sha256(bytes);
  const begun=await files.begin({sourceId:'generated-files',previousRevision,item:{externalId,revision,observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original',title:externalId+'.txt',text:'',mimeType:'text/plain'},relativePath:externalId+'.txt',sizeBytes:bytes.length,sha256:hash},()=>{});
  await files.part(begun.uploadId,0,bytes,()=>{});const receipt=await files.commit(begun.uploadId,()=>{});return {...receipt,hash};
 }
 const first=await upload('selected','1'),second=await upload('selected','2','1'),other=await upload('unrelated','1');
 const dependents=await Promise.all([first,second,other].map(async (file,index)=>{
  const text='Generated supported conclusion '+index,published=await materials.publish({id:materialId('generated-files','derived-'+index),kind:'mote.note',schemaVersion:1,title:'Generated material '+index,
   origin:{sourceId:'generated-files',externalId:'derived-'+index},members:[{id:file.id,kind:'capture',ref:'capture:'+file.id}],blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[file.id]}],
   coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  const anchor=(await materials.evidenceIds(published.ref))[0]!,record=(await materials.evidence([anchor]))[0]!,memories=new MemoryStore(store,async ids=>await materials.evidence(ids),async id=>await materials.isCurrentEvidence(id));
  const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated memory',statement:text+' ['+anchor+']',uncertainty:'Generated fixture',evidenceIds:[anchor],evidence:[{id:anchor,quote:record.ocrText}]}]}),citations:[{id:anchor,capturedAt:record.capturedAt,appName:'Generated',excerpt:record.ocrText}],trace:[],runId:randomUUID()});
  const extracted=(await memories.extract(result,'fixture')).items[0]!,memory=await memories.publish(extracted.id,extracted.version);
  const conversation=await conversations.append(undefined,{question:'Generated question '+index},{answer:text,citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[file.id,anchor]}});
  return {material:published,anchor,memory,conversationId:conversation.conversationId};
 }));
 // A SQL failure in the last selected revision occurs after earlier invalidation
 // and deletion statements have already executed in the command.
 const order=(await store.db.all("SELECT item_id AS capture_id FROM file_control_state WHERE kind='file_version' AND metadata_json->>'source_id'='generated-files' AND metadata_json->>'external_id'='selected' ORDER BY item_id")).map(row=>String(row.capture_id));
 // Compare the entire unified relations, including all source/file control
 // rows, upload scopes, material heads, block payloads and evidence anchors.
 const relations=['items','connector_sync_state','files','file_control_state','file_uploads','file_parts','materials','material_state','item_outputs','item_chunks','memories','evidence_links','memory_provider_evidence_revocations','conversation_turns','conversation_retired_roots','conversation_retired_turn_roots','changes'];
 const snapshot=async()=>Object.fromEntries(await Promise.all(relations.map(async table=>[table,await store.db.all(`SELECT * FROM ${table} r ORDER BY to_jsonb(r)`)])));
 return {directory,store,sources,files,materials,conversations,first,second,other,dependents,order,snapshot,beforeClose:(close:()=>unknown|Promise<unknown>)=>closers.push(close),async reopen(){await store.close();store=await openTestStore(directory);return store;}};
}

test('forgetting all file revisions rolls back its tombstone, descendants and outbox after a tail SQL failure',async t=>{
 const f=await fixture(t),before=await f.snapshot(),tail=f.order.at(-1)!;
 await f.store.db.exec(`CREATE FUNCTION generated_delete_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.id='${tail}' THEN RAISE EXCEPTION 'Generated deletion tail failure'; END IF; RETURN OLD; END $$; CREATE TRIGGER generated_delete_tail BEFORE DELETE ON items FOR EACH ROW EXECUTE FUNCTION generated_delete_tail();`);
 await assert.rejects(async ()=>await f.files.forget(f.first.id),/Generated deletion tail failure/);
 assert.deepEqual(await f.snapshot(),before);assert.equal(f.store.db.inTransaction,false);
 for(const record of [f.first,f.second,f.other])assert.equal(sha256(Buffer.concat(await Array.fromAsync(f.files.bytes(record.id)))),record.hash,'rollback retains each original object');
 await f.store.db.exec('DROP TRIGGER generated_delete_tail ON items; DROP FUNCTION generated_delete_tail()');
 assert.deepEqual(await f.files.forget(f.first.id),{deleted:2});
 for(const dependent of f.dependents.slice(0,2)){
  assert.equal(await f.materials.get(dependent.material.ref),undefined);assert.equal(await f.materials.isCurrentEvidence(dependent.anchor),false);
  assert.equal(await f.store.db.get('SELECT 1 FROM memories WHERE id=$1', [dependent.memory.id]),undefined);
  assert.equal((await f.conversations.get(dependent.conversationId)).turns[0].evidenceDeleted,true);
 }
 const untouched=f.dependents[2];assert.ok(await f.materials.get(untouched.material.ref));assert.equal(await f.materials.isCurrentEvidence(untouched.anchor),true);
 assert.ok(await f.store.db.get('SELECT 1 FROM memories WHERE id=$1', [untouched.memory.id]));assert.equal((await f.conversations.get(untouched.conversationId)).turns[0].evidenceDeleted,undefined);
 assert.equal(sha256(Buffer.concat(await Array.fromAsync(f.files.bytes(f.other.id)))),f.other.hash,'an unrelated original survives post-commit collection');
 const submitted=await f.store.db.all("SELECT * FROM memory_provider_evidence_revocations WHERE state='submitted' ORDER BY id");assert.ok(submitted.some(row=>row.id===f.dependents[0].anchor));
 await assert.rejects(async ()=>await f.files.forget(f.first.id),{statusCode:404});
 const restarted=await f.reopen();assert.deepEqual(await restarted.db.all("SELECT * FROM memory_provider_evidence_revocations WHERE state='submitted' ORDER BY id"),submitted,'durable external revocations survive without a provider running');
 assert.equal((await restarted.db.get("SELECT count(*) n FROM connector_sync_state WHERE kind='file_forgotten' AND revision='selected'"))!.n,1);
});

test('capture deletion HTTP delegates file chunks and captures without changing repeat or missing-file responses',async t=>{
 const f=await fixture(t),{buildApp}=await import('../src/app.js');
 const config={path:(f.directory)+'/mote.yaml',privateCredential:{token:'generated-deletion-owner-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:f.directory,maxExportBytes:2_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{store:f.store,backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No model in generated fixture');},close:async()=>{}}});f.beforeClose(()=>node.app.close());
 const headers={authorization:'Bearer '+config.privateCredential!.token},artifactId=randomUUID(),chunkId=randomUUID();
 await f.store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact','text','generated',$3,true,$4,$4)",[artifactId,f.first.id,{complete:true},'2026-10-01T00:00:00Z']);
 await f.store.db.run("INSERT INTO item_chunks(id,item_id,seq,content_text,metadata_json) VALUES($1,$2,0,$3,$4)",[chunkId,f.first.id,'Generated unavailable-platform transcript fixture',{artifact_id:artifactId}]);
 assert.equal((await node.app.inject({method:'DELETE',url:'/api/captures/'+chunkId})).statusCode,401);
 const first=await node.app.inject({method:'DELETE',url:'/api/captures/'+chunkId,headers});assert.equal(first.statusCode,200,first.body);assert.deepEqual(first.json(),{deleted:2});
 assert.deepEqual((await node.app.inject({method:'DELETE',url:'/api/captures/'+chunkId,headers})).json(),{deleted:0});
 for(const dependent of f.dependents.slice(0,2)){const turn=(await f.conversations.get(dependent.conversationId)).turns[0];assert.equal(turn.evidenceDeleted,undefined);assert.equal(turn.evidenceUnavailable,true);assert.match(turn.result!.answer,/Generated supported/);}
 const privacy=await node.app.inject({method:'DELETE',url:'/api/files/'+f.first.id,headers});assert.equal(privacy.statusCode,200,privacy.body);
 for(const dependent of f.dependents.slice(0,2))assert.equal((await f.conversations.get(dependent.conversationId)).turns[0].evidenceDeleted,true,'owner file deletion keeps its existing dialogue withdrawal after ordinary physical removal');
 assert.equal((await node.app.inject({method:'DELETE',url:'/api/files/'+f.first.id,headers})).statusCode,404);
 const head='/api/file-sync/v1/head?'+new URLSearchParams({sourceId:'generated-files',externalId:'selected'});
 assert.deepEqual((await node.app.inject({url:head,headers})).json(),{revision:'2',forgotten:false});
 for(let attempt=0;attempt<2;attempt++)assert.deepEqual((await node.app.inject({method:'POST',url:'/api/files/'+f.first.id+'/allow-again',headers,payload:{sourceId:'generated-files',externalId:'selected'}})).json(),{allowed:true});
 assert.deepEqual((await node.app.inject({url:head,headers})).json(),{revision:'2',forgotten:false});
 const rawId=randomUUID();await f.store.ingest({id:rawId,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated independent note'});
 assert.deepEqual((await node.app.inject({method:'DELETE',url:'/api/captures/'+rawId,headers})).json(),{deleted:1});
 assert.deepEqual((await node.app.inject({method:'DELETE',url:'/api/captures/'+rawId,headers})).json(),{deleted:0});
 assert.ok(await f.files.version(f.other.id));assert.ok(await f.materials.get(f.dependents[2].material.ref));
});

test('SQL-only deletion participant rejects calls outside a transaction and cannot reclaim bytes before commit',async t=>{
 const f=await fixture(t);await assert.rejects(async ()=>await f.store.deleteInTransaction(f.first.id),/requires a transaction/);
 const before=await f.snapshot();await assert.rejects(f.store.db.transaction(async()=>{assert.deepEqual(await f.store.deleteInTransaction(f.first.id),{deleted:1});await assert.rejects(async ()=>await f.store.collectDeletedEvidence(),/requires a committed transaction/);
 throw Error('generated outer rollback');}),/generated outer rollback/);assert.deepEqual(await f.snapshot(),before);assert.equal(sha256(Buffer.concat(await Array.fromAsync(f.files.bytes(f.first.id)))),f.first.hash);
});

test('post-commit collection failure preserves committed deletion and reports the original cleanup error',async t=>{
 const f=await fixture(t),failure=Error('Generated committed collection failure'),collect=f.store.collectDeletedEvidence.bind(f.store);
 const mocked=t.mock.method(f.store,'collectDeletedEvidence',()=>{assert.equal(f.store.db.inTransaction,false);throw failure;});
 await assert.rejects(async ()=>await f.files.forget(f.first.id),error=>error instanceof AggregateError&&error.errors.length===1&&error.errors[0]===failure);
 assert.equal(f.store.db.inTransaction,false);assert.equal(await f.files.captureForEvidence(f.first.id),undefined);assert.equal(await f.files.captureForEvidence(f.second.id),undefined);
 assert.equal((await f.files.syncHead('generated-files','selected')).forgotten,true);assert.ok(await f.files.version(f.other.id));
 mocked.mock.restore();await collect();assert.deepEqual(await f.store.delete(f.first.id),{deleted:0});
});


test('an active publication grant survives deletion rollback but cannot publish after the all-version deletion commits',async t=>{
 const f=await fixture(t),engine=new ExecutionEngine(f.store);let grant:ExecutionGrant|undefined,enter!:()=>void,release!:()=>void;
 const entered=new Promise<void>(resolve=>{enter=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});let running:Promise<void>|undefined;
 f.beforeClose(async()=>{release();await engine.close();await running;});
 const output=(id:string)=>materialId('generated-files','late-'+id);
 engine.register({kind:'generated.deletion-publication',pool:'generated.deletion-publication',concurrency:()=>2,
  validate:async step=>await f.files.captureForEvidence(String(step.input.captureId))===step.input.captureId,
  execute:async(step,_signal,currentGrant)=>{if(step.input.captureId===f.first.id){grant=currentGrant;enter();await held;}return 'Generated held publication';},
  commit:async (step,text)=>{const id=String(step.input.captureId);await f.materials.publish({id:output(id),kind:'mote.note',schemaVersion:1,title:'Generated late publication',origin:{sourceId:'generated-files',externalId:'late-'+id},members:[{id,kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text:String(text),memberIds:[id]}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});},
 });
 const id=await engine.enqueue('generated-held-deletion','generated.deletion-publication',{captureId:f.first.id});running=engine.drain([id]);await entered;
 const before=await f.store.db.get('SELECT state,fence,attempts FROM jobs WHERE id=$1', [id]),tail=f.order.at(-1)!;
 assert.equal(before?.state,'running');assert.ok(before?.fence);assert.equal(before?.attempts,1);await grant!.assert();
 await f.store.db.exec(`CREATE FUNCTION generated_grant_delete_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.id='${tail}' THEN RAISE EXCEPTION 'Generated held deletion tail failure'; END IF; RETURN OLD; END $$; CREATE TRIGGER generated_grant_delete_tail BEFORE DELETE ON items FOR EACH ROW EXECUTE FUNCTION generated_grant_delete_tail();`);
 await assert.rejects(async ()=>await f.files.forget(f.first.id),/Generated held deletion tail failure/);
 assert.deepEqual(await f.store.db.get('SELECT state,fence,attempts FROM jobs WHERE id=$1', [id]),before);await grant!.assert();
 assert.ok(await f.materials.get(f.dependents[0].material.ref));assert.ok(await f.materials.get(f.dependents[1].material.ref));
 await f.store.db.exec('DROP TRIGGER generated_grant_delete_tail ON items; DROP FUNCTION generated_grant_delete_tail()');assert.deepEqual(await f.files.forget(f.first.id),{deleted:2});
 await assert.rejects(async ()=>await grant!.commit(()=>{throw Error('Revoked grant reached its write callback');}),/input_changed|grant_revoked/);
 const unaffected=await engine.enqueue('generated-unaffected-deletion','generated.deletion-publication',{captureId:f.other.id});await engine.drain([unaffected]);
 assert.equal((await engine.get(unaffected))?.state,'succeeded');assert.ok(await f.materials.get(output(f.other.id)));assert.ok(await f.materials.get(f.dependents[2].material.ref));
 // The executor records revoked in-flight publication as superseded.
 release();await running;assert.equal((await engine.get(id))?.state,'superseded');assert.equal(await f.materials.get(output(f.first.id)),undefined);
});
